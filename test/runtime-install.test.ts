import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CLAUDE_AUTO_COMPACT_TRIGGER_TOKENS, claudeHookEntries, claudeStatusLineEntries, piRuntimeBootstrap, syncRuntime, syncRuntimeScope, validateRuntimeScope } from '../src/runtime-install.js';
import type { UserConfig } from '../src/contracts.js';
import { autoCompactLimit } from '../src/claude-statusline/scripts/lib/compaction.mts';

test('Pi runtime registration uses the canonical MPX ownership marker', () => {
  const root = resolve('fixture-root');
  assert.equal(
    piRuntimeBootstrap(root),
    `// MPX-owned Pi runtime registration.\nexport { default } from ${JSON.stringify(join(root, 'extensions/pi-runtime.ts').replaceAll('\\', '/'))};\n`,
  );
});

test('runtime scope rejects coercible values rather than widening or guessing selection', () => {
  for (const scope of [null, {}, { account: ['personal'], harness: 'pi' }, { account: 'personal', harness: ['pi'] }, { account: 'personal', harness: 'pi', extra: true }]) {
    assert.throws(() => validateRuntimeScope(scope), /runtime scope/);
  }
});

test('scoped personal Pi runtime installation never accesses other roots and preserves native values', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'mpx-runtime-scope-'));
  const selected = join(scratch, 'pi');
  const config: UserConfig = { accounts: { personal: { pi: selected, claude: join(scratch, 'missing-personal-claude') }, work: { pi: join(scratch, 'missing-work-pi'), claude: join(scratch, 'missing-work-claude') } }, domains: { personal: [], work: [] } };
  try {
    await mkdir(selected);
    await writeFile(join(selected, 'settings.json'), JSON.stringify({ packages: ['keep-pinned'], providers: { local: { key: 'keep' } }, model: 'unchanged' }));
    await writeFile(join(selected, 'subagents.json'), JSON.stringify({ rememberAgents: true, maxSubagentDepth: 2, widgetMode: 'all', fleetView: true }));
    const first = await syncRuntimeScope(resolve('.'), config, { account: 'personal', harness: 'pi' }, false);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.ok(first.entries.every(entry => entry.account === 'personal' && entry.harness === 'pi'));
    const settings = JSON.parse(await readFile(join(selected, 'settings.json'), 'utf8'));
    assert.deepEqual(settings.packages, ['keep-pinned']);
    assert.deepEqual(settings.providers, { local: { key: 'keep' } });
    assert.equal(settings.model, 'unchanged');
    assert.equal(settings.treeFilterMode, 'no-tools');
    assert.deepEqual(JSON.parse(await readFile(join(selected, 'subagents.json'), 'utf8')), {
      rememberAgents: true, maxSubagentDepth: 2, widgetMode: 'off', fleetView: false, showModel: true,
    });
    assert.ok((await syncRuntimeScope(resolve('.'), config, { account: 'personal', harness: 'pi' }, false)).entries.every(entry => entry.status === 'unchanged'));
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('scoped runtime preflights every selected destination before writing any of them', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'mpx-runtime-preflight-'));
  const selected = join(scratch, 'pi');
  const config: UserConfig = { accounts: { personal: { pi: selected, claude: join(scratch, 'unused-1') }, work: { pi: join(scratch, 'unused-2'), claude: join(scratch, 'unused-3') } }, domains: { personal: [], work: [] } };
  try {
    await mkdir(selected);
    await writeFile(join(selected, 'settings.json'), '{"keep":true}\n');
    await writeFile(join(selected, 'keybindings.json'), '{ malformed');
    const result = await syncRuntimeScope(resolve('.'), config, { account: 'personal', harness: 'pi' }, false);
    assert.equal(result.ok, false);
    assert.equal(await readFile(join(selected, 'settings.json'), 'utf8'), '{"keep":true}\n');
    await assert.rejects(readFile(join(selected, 'subagents.json')));
    await assert.rejects(readFile(join(selected, 'extensions/mpx.ts')));
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('Claude scopes preserve native permission modes and initialize only an absent default', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'mpx-runtime-claude-permissions-'));
  const selected = join(scratch, 'claude');
  const config: UserConfig = { accounts: { personal: { pi: join(scratch, 'unused-pi'), claude: selected }, work: { pi: join(scratch, 'unused-work-pi'), claude: join(scratch, 'unused-work-claude') } }, domains: { personal: [], work: [] } };
  try {
    await mkdir(selected);
    for (const defaultMode of ['auto', 'plan', 'acceptEdits']) {
      const before = JSON.stringify({ permissions: { defaultMode, allow: ['Read'], deny: ['Bash(secret-command)'] }, unrelated: true });
      await writeFile(join(selected, 'settings.json'), before);
      assert.equal((await syncRuntimeScope(resolve('.'), config, { account: 'personal', harness: 'claude' }, true)).ok, true);
      assert.equal(await readFile(join(selected, 'settings.json'), 'utf8'), before);
      assert.equal((await syncRuntimeScope(resolve('.'), config, { account: 'personal', harness: 'claude' }, false)).ok, true);
      const after = JSON.parse(await readFile(join(selected, 'settings.json'), 'utf8'));
      assert.deepEqual(after.permissions, { defaultMode, allow: ['Read'], deny: ['Bash(secret-command)'] });
      assert.equal(after.unrelated, true);
      assert.equal(autoCompactLimit(Number.MAX_SAFE_INTEGER, after.autoCompactWindow), CLAUDE_AUTO_COMPACT_TRIGGER_TOKENS);
    }
    await writeFile(join(selected, 'settings.json'), JSON.stringify({ permissions: { allow: ['Read'] } }));
    assert.equal((await syncRuntimeScope(resolve('.'), config, { account: 'personal', harness: 'claude' }, false)).ok, true);
    assert.deepEqual(JSON.parse(await readFile(join(selected, 'settings.json'), 'utf8')).permissions, { defaultMode: 'default', allow: ['Read'] });
    for (const malformed of ['"invalid"', '{"defaultMode":42}']) {
      const contents = `{"permissions":${malformed}}`;
      await writeFile(join(selected, 'settings.json'), contents);
      assert.equal((await syncRuntimeScope(resolve('.'), config, { account: 'personal', harness: 'claude' }, false)).ok, false);
      assert.equal(await readFile(join(selected, 'settings.json'), 'utf8'), contents);
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('Claude scopes teach auto mode the path-based merge policy while preserving authored rules', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'mpx-runtime-claude-auto-mode-'));
  const selected = join(scratch, 'claude');
  const settingsFile = join(selected, 'settings.json');
  const config: UserConfig = { accounts: { personal: { pi: join(scratch, 'unused-pi'), claude: selected }, work: { pi: join(scratch, 'unused-work-pi'), claude: join(scratch, 'unused-work-claude') } }, domains: { personal: [], work: [] } };
  const scope = { account: 'personal', harness: 'claude' } as const;
  const environment = { MPX_PROJECTS: join(scratch, 'personal-projects'), MPX_WORK: join(scratch, 'work-projects') };
  try {
    await mkdir(selected);
    await writeFile(settingsFile, JSON.stringify({ autoMode: { soft_deny: ['$defaults', 'authored deny'], environment: ['authored environment'] } }));
    assert.equal((await syncRuntimeScope(resolve('.'), config, scope, false, environment)).ok, true);
    const { autoMode } = JSON.parse(await readFile(settingsFile, 'utf8'));
    assert.deepEqual(autoMode.environment, ['authored environment']);
    assert.deepEqual(autoMode.allow.slice(0, 1), ['$defaults']);
    assert.equal(autoMode.allow.length, 2);
    assert.ok(autoMode.allow[1].includes(environment.MPX_PROJECTS) && /merg/i.test(autoMode.allow[1]));
    assert.deepEqual(autoMode.soft_deny.slice(0, 2), ['$defaults', 'authored deny']);
    assert.equal(autoMode.soft_deny.length, 3);
    assert.ok(autoMode.soft_deny[2].includes(environment.MPX_WORK) && /never merge/i.test(autoMode.soft_deny[2]));
    assert.ok((await syncRuntimeScope(resolve('.'), config, scope, false, environment)).entries.every(entry => entry.status === 'unchanged'));

    assert.equal((await syncRuntimeScope(resolve('.'), config, scope, false, {})).ok, true);
    const withoutRoots = JSON.parse(await readFile(settingsFile, 'utf8')).autoMode;
    assert.deepEqual(withoutRoots.allow, ['$defaults']);
    assert.deepEqual(withoutRoots.soft_deny, ['$defaults', 'authored deny']);

    const malformed = JSON.stringify({ autoMode: { allow: 'authored' } });
    await writeFile(settingsFile, malformed);
    assert.equal((await syncRuntimeScope(resolve('.'), config, scope, false, environment)).ok, false);
    assert.equal(await readFile(settingsFile, 'utf8'), malformed);
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('Claude scopes import shared instructions natively while preserving authored CLAUDE.md content', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'mpx-runtime-claude-instructions-'));
  const selected = join(scratch, 'claude');
  const config: UserConfig = { accounts: { personal: { pi: join(scratch, 'unused-pi'), claude: selected }, work: { pi: join(scratch, 'unused-work-pi'), claude: join(scratch, 'unused-work-claude') } }, domains: { personal: [], work: [] } };
  try {
    await mkdir(selected);
    await writeFile(join(selected, 'CLAUDE.md'), '# Personal notes');
    assert.equal((await syncRuntimeScope(resolve('.'), config, { account: 'personal', harness: 'claude' }, true)).ok, true);
    assert.equal(await readFile(join(selected, 'CLAUDE.md'), 'utf8'), '# Personal notes');
    assert.equal((await syncRuntimeScope(resolve('.'), config, { account: 'personal', harness: 'claude' }, false)).ok, true);
    assert.equal(await readFile(join(selected, 'CLAUDE.md'), 'utf8'), '# Personal notes\n@AGENTS.md\n');
    assert.equal(await readFile(join(selected, 'AGENTS.md'), 'utf8'), await readFile(resolve('dist/claude/instructions/shared/AGENTS.md'), 'utf8'));
    assert.ok((await syncRuntimeScope(resolve('.'), config, { account: 'personal', harness: 'claude' }, false)).entries.every(entry => entry.status === 'unchanged'));
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('generated Claude hook commands load through native Node and fail closed before handler startup', () => {
  const root = resolve('.');
  const registrations = claudeHookEntries(root) as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  const command = registrations.PreToolUse![0]!.hooks[0]!.command;
  const runner = join(root, 'bin/run.mjs').replaceAll('\\', '/');
  assert.ok(command.includes(runner));
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', cwd: root, tool_name: 'Bash', tool_input: { command: 'echo unsafe >NUL' } });
  const result = spawnSync('bash', ['--noprofile', '--norc', '-c', command], { input, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const unavailable = command.replace(runner, join(root, '.local/nonexistent-acceptance-runner.mjs').replaceAll('\\', '/'));
  const failure = spawnSync('bash', ['--noprofile', '--norc', '-c', unavailable], { input, encoding: 'utf8', timeout: 15000 });
  assert.equal(failure.status, 2, failure.stderr);
});

test('Claude status-line registrations are explicit, quoted native Node commands', () => {
  const entries = claudeStatusLineEntries(resolve('.'));
  assert.match(entries.statusLine.command!, /^'.*node(?:\.exe)?' '.*status-line\.mts'$/i);
  assert.match(entries.subagentStatusLine.command!, /^'.*node(?:\.exe)?' '.*subagent-status-line\.mts'$/i);
  assert.ok(!JSON.stringify(entries).includes('mpx-claude-code'));
});

test('Claude status-line sync replaces exact legacy entries while preserving custom registrations', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'mpx-runtime-statusline-'));
  const customRoot = join(scratch, 'custom');
  const legacyRoot = join(scratch, 'legacy');
  const config = (claude: string): UserConfig => ({ accounts: { personal: { pi: join(scratch, 'unused-pi'), claude }, work: { pi: join(scratch, 'unused-work-pi'), claude: join(scratch, 'unused-work-claude') } }, domains: { personal: [], work: [] } });
  try {
    for (const directory of [customRoot, legacyRoot]) await mkdir(directory);
    const custom = { type: 'command', command: 'node /custom/status.mts', padding: 2 };
    await writeFile(join(customRoot, 'settings.json'), JSON.stringify({ statusLine: custom }));
    await writeFile(join(legacyRoot, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'node "$HOME/.claude/scripts/status-line.mts"' }, subagentStatusLine: { type: 'command', command: 'node "$HOME/.claude/scripts/subagent-status-line.mts"' } }));
    assert.equal((await syncRuntimeScope(resolve('.'), config(customRoot), { account: 'personal', harness: 'claude' }, false)).ok, true);
    assert.deepEqual(JSON.parse(await readFile(join(customRoot, 'settings.json'), 'utf8')).statusLine, custom);
    assert.equal((await syncRuntimeScope(resolve('.'), config(legacyRoot), { account: 'personal', harness: 'claude' }, false)).ok, true);
    const expected = claudeStatusLineEntries(resolve('.'));
    const upgraded = JSON.parse(await readFile(join(legacyRoot, 'settings.json'), 'utf8'));
    assert.deepEqual(upgraded.statusLine, expected.statusLine);
    assert.deepEqual(upgraded.subagentStatusLine, expected.subagentStatusLine);
    assert.ok((await syncRuntimeScope(resolve('.'), config(legacyRoot), { account: 'personal', harness: 'claude' }, false)).entries.every(entry => entry.status === 'unchanged'));
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('Claude registrations converge when an owned command uses an alias to the same Node executable', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'mpx-runtime-node-alias-'));
  const config: UserConfig = { accounts: { personal: { pi: join(scratch, 'unused-pi'), claude: scratch }, work: { pi: join(scratch, 'unused-work-pi'), claude: join(scratch, 'unused-work-claude') } }, domains: { personal: [], work: [] } };
  try {
    const alias = join(scratch, process.platform === 'win32' ? 'node-alias.exe' : 'node-alias');
    await symlink(process.execPath, alias, 'file');
    const root = resolve('.');
    const expected = claudeStatusLineEntries(root);
    const aliased = { ...expected.statusLine, command: expected.statusLine.command!.replace(/^'[^']+'/, `'${alias.replaceAll('\\', '/')}'`) };
    await writeFile(join(scratch, 'settings.json'), JSON.stringify({ statusLine: aliased }));
    assert.equal((await syncRuntimeScope(root, config, { account: 'personal', harness: 'claude' }, false)).ok, true);
    const settings = JSON.parse(await readFile(join(scratch, 'settings.json'), 'utf8'));
    assert.deepEqual(settings.statusLine, expected.statusLine);
    assert.ok((await syncRuntimeScope(root, config, { account: 'personal', harness: 'claude' }, false)).entries.every(entry => entry.status === 'unchanged'));
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('Claude hook registrations installed under another Node version collapse into one current entry', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'mpx-runtime-node-version-'));
  const config: UserConfig = { accounts: { personal: { pi: join(scratch, 'unused-pi'), claude: scratch }, work: { pi: join(scratch, 'unused-work-pi'), claude: join(scratch, 'unused-work-claude') } }, domains: { personal: [], work: [] } };
  try {
    const root = resolve('.');
    const expected = claudeHookEntries(root);
    const otherNodeVersion = JSON.parse(JSON.stringify(expected).replace(/'[^']+node(?:\.exe)?'/gi, "'C:/fnm/node-versions/v1.0.0/installation/node.exe'"));
    const unrelated = { hooks: [{ type: 'command', command: 'preserve-native-owner' }] };
    const hooks = Object.fromEntries(Object.keys(expected).map(event => [event, [...expected[event]!, ...otherNodeVersion[event], unrelated]]));
    await writeFile(join(scratch, 'settings.json'), JSON.stringify({ hooks }));
    assert.equal((await syncRuntimeScope(root, config, { account: 'personal', harness: 'claude' }, false)).ok, true);
    const after = JSON.parse(await readFile(join(scratch, 'settings.json'), 'utf8'));
    for (const event of Object.keys(expected)) assert.deepEqual(after.hooks[event], [...expected[event]!, unrelated]);
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

for (const [era, loaderSpecifier, failClosed] of [
  ['Windows path', join(resolve('.'), 'node_modules/tsx/dist/loader.mjs').replaceAll('\\', '/'), ''],
  ['file URL', pathToFileURL(join(resolve('.'), 'node_modules/tsx/dist/loader.mjs')).href, ' || exit 2'],
] as const) test(`runtime upgrades exact old ${era} loader registrations without retaining duplicate hooks`, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'mpx-runtime-hook-upgrade-'));
  const config: UserConfig = { accounts: { personal: { pi: join(scratch, 'unused-pi'), claude: scratch }, work: { pi: join(scratch, 'unused-work-pi'), claude: join(scratch, 'unused-work-claude') } }, domains: { personal: [], work: [] } };
  try {
    const root = resolve('.');
    const old = JSON.parse(JSON.stringify(claudeHookEntries(root))
      .replaceAll(`'${join(root, 'bin/run.mjs').replaceAll('\\', '/')}' claude-hooks`, `--import '${loaderSpecifier}' '${join(root, 'src/claude-hooks.ts').replaceAll('\\', '/')}'`)
      .replaceAll(' || exit 2', failClosed));
    const unrelated = { hooks: [{ type: 'command', command: 'preserve-native-owner' }] };
    old.SessionStart.push(unrelated);
    await writeFile(join(scratch, 'settings.json'), JSON.stringify({ hooks: old }));
    assert.equal((await syncRuntimeScope(root, config, { account: 'personal', harness: 'claude' }, false)).ok, true);
    const after = JSON.parse(await readFile(join(scratch, 'settings.json'), 'utf8'));
    assert.equal(after.hooks.PreToolUse.length, 1);
    assert.deepEqual(after.hooks.PreToolUse, claudeHookEntries(root).PreToolUse);
    assert.equal(after.hooks.SessionStart.length, 2);
    assert.deepEqual(after.hooks.SessionStart[1], unrelated);
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('broad runtime installation preserves native settings/packages and converges only on owned entries', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'mpx-runtime-'));
  const config: UserConfig = { accounts: { personal: { pi: join(scratch, 'pi'), claude: join(scratch, 'cc') }, work: { pi: join(scratch, 'piw'), claude: join(scratch, 'ccw') } }, domains: { personal: [], work: [] } };
  try {
    for (const account of Object.values(config.accounts)) for (const directory of Object.values(account)) {
      await mkdir(directory); await writeFile(join(directory, 'settings.json'), JSON.stringify({ packages: ['keep-pinned'], model: 'unchanged', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'keep' }] }] } }));
    }
    const before = await readFile(join(config.accounts.personal.pi, 'settings.json'));
    assert.equal((await syncRuntime(resolve('.'), config, true)).ok, true);
    assert.deepEqual(await readFile(join(config.accounts.personal.pi, 'settings.json')), before);
    const written = await syncRuntime(resolve('.'), config, false);
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.ok((await syncRuntime(resolve('.'), config, false)).entries.every(entry => entry.status === 'unchanged'));
    for (const account of Object.values(config.accounts)) {
      const pi = JSON.parse(await readFile(join(account.pi, 'settings.json'), 'utf8'));
      assert.deepEqual(pi.packages, ['keep-pinned']); assert.equal(pi.model, 'unchanged'); assert.equal(pi.treeFilterMode, 'no-tools');
      const claude = JSON.parse(await readFile(join(account.claude, 'settings.json'), 'utf8'));
      assert.equal(claude.hooks.Stop[0].hooks[0].command, 'keep'); assert.equal(claude.hooks.PreToolUse.length, 1);
    }
    await rm(join(config.accounts.work.pi, 'extensions/mpx.ts')); await writeFile(join(config.accounts.work.pi, 'extensions/mpx.ts'), 'unrelated');
    const conflict = await syncRuntime(resolve('.'), config, false);
    assert.equal(conflict.ok, false); assert.equal(await readFile(join(config.accounts.work.pi, 'extensions/mpx.ts'), 'utf8'), 'unrelated');
  } finally { await rm(scratch, { recursive: true, force: true }); }
});
