import assert from 'node:assert/strict';
import type { Stats } from 'node:fs';
import { mkdtemp, mkdir, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { UserConfig } from '../src/contracts.js';
import { mirrorOrcaHooks } from '../src/orca.js';

const piNames = ['orca-agent-status.ts', 'orca-prefill.ts', 'orca-titlebar-spinner.ts'] as const;
const marker = '@orca-managed-pi-extension';

async function fixture(): Promise<{ root: string; config: UserConfig }> {
  const root = await mkdtemp(path.join(tmpdir(), 'mpx-orca-'));
  const accounts = {
    personal: { pi: path.join(root, 'personal-pi'), claude: path.join(root, 'personal-claude') },
    work: { pi: path.join(root, 'work-pi'), claude: path.join(root, 'work-claude') },
  };
  for (const roots of Object.values(accounts)) {
    for (const accountRoot of Object.values(roots)) await mkdir(accountRoot);
  }
  return { root, config: { accounts, domains: { personal: [], work: [] } } };
}

async function put(file: string, value: string | Buffer): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, value);
}

async function sourcePi(config: UserConfig, values?: Partial<Record<typeof piNames[number], Buffer>>): Promise<void> {
  for (const name of piNames) {
    await put(path.join(config.accounts.personal.pi, 'extensions', name),
      values?.[name] ?? Buffer.from(`// ${marker}\nexport const name = ${JSON.stringify(name)};\n`));
  }
}

async function absent(file: string): Promise<void> {
  await assert.rejects(readFile(file), { code: 'ENOENT' });
}

test('preview is the default, preserves exact Pi bytes, never touches Claude settings, and writes are idempotent', async () => {
  const { root, config } = await fixture();
  try {
    const bytes = Object.fromEntries(piNames.map((name, index) => [name,
      Buffer.concat([Buffer.from(`// ${marker}\n${name}\n`), Buffer.from([0, 255, index])])])) as Record<typeof piNames[number], Buffer>;
    await sourcePi(config, bytes);
    await put(path.join(config.accounts.personal.claude, 'settings.json'), '{"hooks":{}}');

    const preview = await mirrorOrcaHooks(config);
    assert.equal(preview.preview, true);
    assert.equal(preview.ok, true);
    assert.deepEqual(preview.results.map(item => item.status), ['would-create', 'would-create', 'would-create']);
    assert.deepEqual(await readdir(config.accounts.work.pi), []);
    assert.deepEqual(await readdir(config.accounts.work.claude), []);

    const first = await mirrorOrcaHooks(config, { preview: false });
    assert.equal(first.ok, true);
    assert.deepEqual(first.results.map(item => item.status), ['created', 'created', 'created']);
    for (const name of piNames) {
      assert.deepEqual(await readFile(path.join(config.accounts.work.pi, 'extensions', name)), bytes[name]);
    }
    assert.deepEqual(await readdir(config.accounts.work.claude), []);

    const second = await mirrorOrcaHooks(config, { preview: false });
    assert.equal(second.ok, true);
    assert.ok(second.results.every(item => item.status === 'unchanged'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('marked Pi files update, identical files stay put, and user-owned targets conflict', async () => {
  const { root, config } = await fixture();
  try {
    await sourcePi(config);
    const extensions = path.join(config.accounts.work.pi, 'extensions');
    await put(path.join(extensions, piNames[0]), 'user extension');
    await put(path.join(extensions, piNames[1]), `// ${marker}\nstale`);
    await put(path.join(extensions, piNames[2]), await readFile(path.join(config.accounts.personal.pi, 'extensions', piNames[2])));
    const userBefore = await readFile(path.join(extensions, piNames[0]));

    const result = await mirrorOrcaHooks(config, { preview: false });
    assert.equal(result.ok, false);
    assert.deepEqual(result.results.slice(0, 3).map(item => item.status), ['conflict', 'updated', 'unchanged']);
    assert.deepEqual(await readFile(path.join(extensions, piNames[0])), userBefore);
    assert.deepEqual(await readFile(path.join(extensions, piNames[1])),
      await readFile(path.join(config.accounts.personal.pi, 'extensions', piNames[1])));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a linked extensions ancestor is rejected without escaping the configured root', async () => {
  const { root, config } = await fixture();
  try {
    await sourcePi(config);
    const outside = path.join(root, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'sentinel'), 'outside bytes');
    await symlink(outside, path.join(config.accounts.work.pi, 'extensions'), 'junction');

    const result = await mirrorOrcaHooks(config, { preview: false });
    assert.ok(result.results.every(item => item.status === 'failed'));
    assert.deepEqual(await readdir(outside), ['sentinel']);
    assert.equal(await readFile(path.join(outside, 'sentinel'), 'utf8'), 'outside bytes');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a missing account root is reported and not created', async () => {
  const { root, config } = await fixture();
  try {
    await sourcePi(config);
    const missingRoot = config.accounts.work.pi;
    await rm(missingRoot, { recursive: true });

    const result = await mirrorOrcaHooks(config, { preview: false });
    assert.equal(result.ok, false);
    assert.ok(result.results.every(item => item.status === 'failed'));
    await absent(missingRoot);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('status-only SSH sources skip absent optional extensions and preserve existing destinations', async () => {
  const { root, config } = await fixture();
  try {
    await put(path.join(config.accounts.personal.pi, 'extensions', piNames[0]), `// ${marker}\nstatus`);
    const preserved = path.join(config.accounts.work.pi, 'extensions', piNames[1]);
    await put(preserved, '// user-owned destination');
    const preview = await mirrorOrcaHooks(config);
    assert.equal(preview.ok, true);
    assert.deepEqual(preview.results.map(entry => entry.status), ['would-create', 'skipped', 'skipped']);
    await absent(path.join(config.accounts.work.pi, 'extensions', piNames[0]));
    const applied = await mirrorOrcaHooks(config, { preview: false });
    assert.equal(applied.ok, true);
    assert.deepEqual(applied.results.map(entry => entry.status), ['created', 'skipped', 'skipped']);
    assert.equal(await readFile(preserved, 'utf8'), '// user-owned destination');
    await absent(path.join(config.accounts.work.pi, 'extensions', piNames[2]));
    const repeated = await mirrorOrcaHooks(config, { preview: false });
    assert.equal(repeated.ok, true);
    assert.deepEqual(repeated.results.map(entry => entry.status), ['unchanged', 'skipped', 'skipped']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('missing and unmarked Pi sources fail independently of a healthy file', async () => {
  const { root, config } = await fixture();
  try {
    await put(path.join(config.accounts.personal.pi, 'extensions', piNames[1]), '// user source');
    await put(path.join(config.accounts.personal.pi, 'extensions', piNames[2]), `// ${marker}\nhealthy`);

    const result = await mirrorOrcaHooks(config, { preview: false });
    assert.deepEqual(result.results.map(item => item.status), ['failed', 'failed', 'created']);
    await absent(path.join(config.accounts.work.pi, 'extensions', piNames[0]));
    await absent(path.join(config.accounts.work.pi, 'extensions', piNames[1]));
    assert.equal(await readFile(path.join(config.accounts.work.pi, 'extensions', piNames[2]), 'utf8'), `// ${marker}\nhealthy`);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a failed temporary write is closed and removed', async t => {
  const { root, config } = await fixture();
  try {
    const failingBytes = Buffer.from(`// ${marker}\nonly-this-buffer-fails\n`);
    await sourcePi(config, { [piNames[0]]: failingBytes });
    for (const name of piNames.slice(1)) {
      await put(path.join(config.accounts.work.pi, 'extensions', name),
        await readFile(path.join(config.accounts.personal.pi, 'extensions', name)));
    }
    const probe = await open(path.join(root, 'file-handle-probe'), 'w');
    const methods = Object.getPrototypeOf(probe) as { writeFile: FileHandle['writeFile'] };
    await probe.close();
    const original = methods.writeFile;
    t.mock.method(methods, 'writeFile', async function(
      this: FileHandle,
      data: Parameters<FileHandle['writeFile']>[0],
      options?: Parameters<FileHandle['writeFile']>[1],
    ) {
      if (Buffer.isBuffer(data) && data.equals(failingBytes)) throw new Error('injected write failure');
      await original.call(this, data, options);
    });

    const result = await mirrorOrcaHooks(config, { preview: false });
    assert.equal(result.results[0]!.status, 'failed');
    const entries = await readdir(path.join(config.accounts.work.pi, 'extensions'));
    assert.equal(entries.some(name => name.startsWith('.orca-mirror-')), false);
    await absent(path.join(config.accounts.work.pi, 'extensions', piNames[0]));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('file observation changes on source and target boundaries are rejected', async t => {
  const sourceChanging = Buffer.from(`// ${marker}\nsource-observation-${'s'.repeat(137)}\n`);
  const targetChanging = Buffer.from(`// ${marker}\ntarget-observation-${'t'.repeat(251)}\n`);
  const changedSizes = new Set([sourceChanging.length, targetChanging.length]);
  const counts = new WeakMap<FileHandle, number>();
  const setup = await fixture();
  const probe = await open(path.join(setup.root, 'file-handle-probe'), 'w');
  const methods = Object.getPrototypeOf(probe) as { stat: () => Promise<Stats> };
  await probe.close();
  const original = methods.stat;
  t.mock.method(methods, 'stat', async function(this: FileHandle) {
    const observed = await original.call(this);
    if (!changedSizes.has(observed.size)) return observed;
    const count = (counts.get(this) ?? 0) + 1;
    counts.set(this, count);
    return count === 2 ? new Proxy(observed, {
      get(target, property, receiver) {
        return property === 'mtimeMs' ? target.mtimeMs + 1 : Reflect.get(target, property, receiver);
      },
    }) : observed;
  });

  try {
    await sourcePi(setup.config, { [piNames[0]]: sourceChanging });
    const sourceResult = await mirrorOrcaHooks(setup.config, { preview: false });
    assert.equal(sourceResult.results[0]!.status, 'failed');
    await absent(path.join(setup.config.accounts.work.pi, 'extensions', piNames[0]));
  } finally { await rm(setup.root, { recursive: true, force: true }); }

  const second = await fixture();
  try {
    await sourcePi(second.config);
    const targetFile = path.join(second.config.accounts.work.pi, 'extensions', piNames[0]);
    await put(targetFile, targetChanging);
    const targetResult = await mirrorOrcaHooks(second.config, { preview: false });
    assert.equal(targetResult.results[0]!.status, 'failed');
    assert.deepEqual(await readFile(targetFile), targetChanging);
  } finally { await rm(second.root, { recursive: true, force: true }); }
});
