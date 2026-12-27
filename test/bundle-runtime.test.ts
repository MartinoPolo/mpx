import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { bundleRuntime } from '../src/bundle-runtime.js';

test('the runner uses a current bundle and returns to the source once that is newer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mpx-bundle-'));
  try {
    for (const item of ['src', 'bin/run.mjs', 'package.json', 'pnpm-lock.yaml', 'tsconfig.json']) {
      await cp(resolve(item), join(root, item), { recursive: true, preserveTimestamps: true });
    }
    await symlink(resolve('node_modules'), join(root, 'node_modules'), 'junction');
    const run = (entry: string, argument: string, input = '') => spawnSync(process.execPath, [join(root, 'bin/run.mjs'), entry, argument], { input, encoding: 'utf8', timeout: 30_000 });
    const prompt = () => run('claude-hooks', 'UserPromptSubmit', JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'bundle-test', cwd: root }));

    const fromSource = prompt();
    assert.equal(fromSource.status, 0, fromSource.stderr);
    assert.match(fromSource.stdout, /additionalContext/);
    const helpFromSource = run('cli', 'help');

    await bundleRuntime(root);
    const hookSource = join(root, 'src/claude-hooks.ts');
    await writeFile(hookSource, 'throw new Error("source was loaded");');
    await utimes(hookSource, new Date(0), new Date(0));
    const fromBundle = prompt();
    assert.deepEqual([fromBundle.status, fromBundle.stdout, fromBundle.stderr], [0, fromSource.stdout, '']);
    const helpFromBundle = run('cli', 'help');
    assert.deepEqual([helpFromBundle.status, helpFromBundle.stdout], [helpFromSource.status, helpFromSource.stdout]);

    const later = new Date(Date.now() + 60_000);
    await utimes(hookSource, later, later);
    assert.match(prompt().stderr, /source was loaded/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
