import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { codexEnrolled, syncCodex } from '../src/codex-install.js';
import { readUserConfig } from '../src/config.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'mpx-codex-sync-'));
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 3 }));
  const user = join(root, 'user');
  const home = join(user, '.codex');
  const agent = join(home, 'agents/mpx-executor.toml');
  const skill = join(user, '.agents/skills/mpx-hitl');
  const output = join(root, 'dist/codex');
  async function file(name: string, content = '') {
    await mkdir(dirname(name), { recursive: true });
    await writeFile(name, content);
  }
  for (const name of ['src/codex-hooks.ts', 'tsconfig.json', 'node_modules/tsx/dist/esm/api/index.mjs']) {
    await file(join(root, name));
  }
  await file(join(output, 'instructions/shared/AGENTS.md'), 'native');
  await file(join(output, 'skills/mpx-hitl/SKILL.md'), 'native skill');
  await file(join(output, 'agents/mpx-executor.toml'), 'native agent');
  await file(join(home, 'config.toml'), 'model = "user"');
  return { root, user, home, agent, skill, output, file };
}

test('a managed Pi adapter migrates to native Codex once and leaves settings intact', async t => {
  const { root, user, home, agent, skill, output, file } = await fixture(t);
  await file(agent, '# MPX-owned Codex adapter generated from the Pi build.\nmodel = "old"');
  const legacy = join(root, 'dist/pi/instructions/shared/AGENTS.md');
  await file(legacy, 'legacy');
  const legacySkill = join(root, 'dist/packs/development/pi/skills/mpx-hitl');
  await file(join(legacySkill, 'SKILL.md'), 'previous skill');
  await mkdir(dirname(skill), { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(legacySkill, skill, linkType);
  const retired = join(dirname(skill), 'mpx-handoff');
  await symlink(join(dirname(legacySkill), 'mpx-handoff'), retired, linkType);
  await symlink(legacy, join(home, 'AGENTS.md'), 'file');
  assert.ok(await codexEnrolled(root, undefined, user));
  assert.ok((await syncCodex(root, undefined, true, user)).ok);
  assert.match(await readFile(agent, 'utf8'), /old/);
  assert.ok((await syncCodex(root, undefined, false, user)).ok);
  assert.equal(await readlink(skill), join(output, 'skills/mpx-hitl'));
  assert.equal(await readFile(join(legacySkill, 'SKILL.md'), 'utf8'), 'previous skill');
  await assert.rejects(readlink(retired), { code: 'ENOENT' });
  await assert.rejects(readFile(agent), { code: 'ENOENT' });
  await symlink(join(output, 'agents/mpx-executor.toml'), agent);
  assert.ok((await syncCodex(root, undefined, false, user)).ok);
  await assert.rejects(readlink(agent), { code: 'ENOENT' });
  assert.equal(await readFile(join(output, 'agents/mpx-executor.toml'), 'utf8'), 'native agent');
  assert.equal(await readFile(join(home, 'AGENTS.md'), 'utf8'), 'native');
  assert.equal(await readFile(join(home, 'config.toml'), 'utf8'), 'model = "user"');
  assert.ok((await syncCodex(root, undefined, true, user)).entries.every(entry => entry.status === 'unchanged'));
});

test('foreign agents survive retirement and do not block unrelated resources', async t => {
  const { root, user, home, agent, skill, file } = await fixture(t);
  await file(agent, 'custom');
  assert.equal(await codexEnrolled(root, undefined, user), false);
  const result = await syncCodex(root, undefined, false, user);
  assert.equal(result.ok, true);
  assert.equal(await readFile(agent, 'utf8'), 'custom');
  assert.ok(await readlink(skill));
  assert.match(await readFile(join(home, 'hooks.json'), 'utf8'), /mpx-runtime/);
});

test('explicit Codex account roots remain independent', async t => {
  const { root, file } = await fixture(t);
  const path = join(root, 'config.json');
  const accounts = {
    personal: { pi: join(root, 'p'), claude: join(root, 'c'), codex: join(root, 'codex') },
    work: { pi: join(root, 'pw'), claude: join(root, 'cw'), codex: join(root, 'work') },
  };
  const domains = { personal: [], work: [] };
  await file(path, JSON.stringify({ accounts, domains }));
  assert.equal((await readUserConfig(path)).accounts.work.codex, accounts.work.codex);
  accounts.work.codex = accounts.personal.codex;
  await file(path, JSON.stringify({ accounts, domains }));
  await assert.rejects(readUserConfig(path), /codex account roots/);
});
