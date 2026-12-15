import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { syncCodexHooks } from '../src/codex-registration.js';

const root = fileURLToPath(new URL('../', import.meta.url));

async function fixture(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), 'mpx-codex-registration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = path.join(directory, 'Codex home');
  const registration = path.join(home, 'hooks.json');
  const script = path.join(home, 'hooks/mpx-runtime.mjs');
  return { directory, home, registration, script };
}

test('fresh hook registration previews without writes, then runs the installed transport', async t => {
  const { directory, home, registration, script } = await fixture(t);
  const preview = await syncCodexHooks(root, home, true);
  assert.deepEqual(preview.entries.map(entry => entry.status), ['planned', 'planned']);
  assert.deepEqual(await readdir(directory), []);
  const result = await syncCodexHooks(root, home, false);
  assert.deepEqual(result.entries.map(entry => entry.status), ['installed', 'installed']);
  assert.match(result.entries[1]!.diagnostic!, /\/hooks/);
  const { hooks } = JSON.parse(await readFile(registration, 'utf8'));
  assert.deepEqual(Object.keys(hooks), ['PreToolUse', 'PostToolUse', 'SessionStart', 'UserPromptSubmit', 'Stop']);
  for (const event of Object.keys(hooks)) {
    const handler = hooks[event][0].hooks[0];
    assert.equal(handler.command, 'node "' + script.replaceAll('\\', '/') + '" ' + event);
    if (process.platform === 'win32') assert.match(handler.commandWindows, /node\.exe"? ".*mpx-runtime\.mjs"/i);
  }
  function run(event: string, input: string) {
    const env = { ...process.env, TMPDIR: directory, TEMP: directory, TMP: directory };
    return spawnSync(process.execPath, [script, event], { input, encoding: 'utf8', cwd: directory, env, timeout: 30_000 });
  }
  const startup = run('SessionStart', '{"hook_event_name":"SessionStart"}');
  assert.equal(startup.status, 0, startup.stderr);
  assert.match(JSON.parse(startup.stdout).hookSpecificOutput.additionalContext, /Conversation compaction/);
  const prompt = run('UserPromptSubmit', '{"hook_event_name":"UserPromptSubmit"}');
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.match(JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext, /Response style/);
  const session = { session_id: 'codex-test', transcript_path: path.join(directory, 'native.jsonl') };
  const stop = (last_assistant_message: string) => run('Stop', JSON.stringify({ ...session, hook_event_name: 'Stop', last_assistant_message }));
  const question = '# HITL\n\n## ❓ Questions\n\n6. **Playback** Which speed?';
  assert.equal(stop(question).stdout, '');
  const reminder = run('UserPromptSubmit', JSON.stringify({ ...session, hook_event_name: 'UserPromptSubmit' }));
  assert.match(JSON.parse(reminder.stdout).hookSpecificOutput.additionalContext, /6 "Playback"/);
  assert.equal(JSON.parse(stop('Finished.').stdout).decision, 'block');
  assert.equal(stop('# HITL\n\nClosed: 6 (normal)').stdout, '');
  await assert.rejects(readFile(path.join(directory, 'native/questions.md')), { code: 'ENOENT' });
  const patch = run('PreToolUse', JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'apply_patch',
    tool_input: { command: '*** Begin Patch\n*** Add File: nested/NUL\n+hello\n*** End Patch' },
  }));
  assert.equal(patch.status, 0, patch.stderr);
  assert.equal(JSON.parse(patch.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const malformed = run('PreToolUse', '{"hook_event_name":"SessionStart"}');
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /blocked/);
});

test('legacy Windows Node and file URLs remain byte-identical with custom Stop handlers', async t => {
  const { home, registration, script } = await fixture(t);
  assert.ok((await syncCodexHooks(root, home, false)).ok);
  const transport = (await readFile(script, 'utf8')).replace(/file:\/\/\/(?=[a-z]:\/)/gi, 'file://');
  await writeFile(script, transport);
  const settings = JSON.parse(await readFile(registration, 'utf8'));
  for (const key of Object.keys(settings.hooks)) {
    const handler = settings.hooks[key][0].hooks[0];
    handler.commandWindows = handler.command.replace(/^node /, 'C:/previous/node.exe ');
    handler.timeout = 5;
  }
  settings.hooks.Stop.unshift({ hooks: [{ type: 'command', command: 'my-notification' }] });
  const trusted = JSON.stringify(settings);
  await writeFile(registration, trusted);
  const result = await syncCodexHooks(root, home, false);
  assert.deepEqual(result.entries.map(entry => entry.status), ['unchanged', 'unchanged']);
  assert.equal(await readFile(script, 'utf8'), transport);
  assert.equal(await readFile(registration, 'utf8'), trusted);
});

test('partial registration adds only missing hooks while retaining unrelated settings and order', async t => {
  const { home, registration } = await fixture(t);
  assert.ok((await syncCodexHooks(root, home, false)).ok);
  const settings = JSON.parse(await readFile(registration, 'utf8'));
  const custom = { hooks: [{ type: 'command', command: 'custom-handler' }] };
  settings.description = 'Custom hooks';
  settings.hooks.SessionStart.unshift(custom);
  settings.hooks.PostToolUse = [custom];
  settings.hooks.Stop = [custom];
  await writeFile(registration, JSON.stringify(settings));
  const result = await syncCodexHooks(root, home, false);
  assert.deepEqual(result.entries.map(entry => entry.status), ['unchanged', 'installed']);
  const merged = JSON.parse(await readFile(registration, 'utf8'));
  assert.equal(merged.hooks.PostToolUse.length, 2);
  assert.match(merged.hooks.PostToolUse.pop().hooks[0].command, /mpx-runtime\.mjs" PostToolUse$/);
  assert.match(merged.hooks.Stop.pop().hooks[0].command, /mpx-runtime\.mjs" Stop$/);
  assert.deepEqual(merged, settings);
});

test('invalid, foreign and duplicate entries prevent both installation and overwrite', async t => {
  const { home, registration, script } = await fixture(t);
  await mkdir(home);
  for (const text of ['{', '[]', '{"hooks":null}', '{"hooks":{"PreToolUse":[{}]}}',
    '{"hooks":{"Stop":[{"hooks":[{"command":"node other/mpx-runtime.mjs Stop"}]}]}}']) {
    await writeFile(registration, text);
    assert.equal((await syncCodexHooks(root, home, false)).ok, false);
    assert.equal(await readFile(registration, 'utf8'), text);
    await assert.rejects(readFile(script), { code: 'ENOENT' });
  }
  await writeFile(registration, '{}');
  assert.ok((await syncCodexHooks(root, home, false)).ok);
  const settings = JSON.parse(await readFile(registration, 'utf8'));
  settings.hooks.SessionStart.push(settings.hooks.SessionStart[0]);
  const duplicate = JSON.stringify(settings);
  await writeFile(registration, duplicate);
  assert.equal((await syncCodexHooks(root, home, false)).ok, false);
  assert.equal(await readFile(registration, 'utf8'), duplicate);
  await writeFile(registration, '{}');
  await writeFile(script, 'foreign bootstrap');
  assert.equal((await syncCodexHooks(root, home, false)).ok, false);
  assert.equal(await readFile(script, 'utf8'), 'foreign bootstrap');
  assert.equal(await readFile(registration, 'utf8'), '{}');
});

test('preserves linked registrations and rejects a nonphysical hooks parent', async t => {
  const { directory, home, registration, script } = await fixture(t);
  await mkdir(home);
  const target = path.join(directory, 'foreign.json');
  await writeFile(target, '{}');
  await symlink(target, registration);
  assert.equal((await syncCodexHooks(root, home, false)).ok, false);
  await assert.rejects(readFile(script), { code: 'ENOENT' });
  await rm(registration);
  await symlink(target, path.dirname(script));
  assert.equal((await syncCodexHooks(root, home, false)).ok, false);
  assert.equal(await readFile(target, 'utf8'), '{}');
  await assert.rejects(readFile(registration), { code: 'ENOENT' });
});
