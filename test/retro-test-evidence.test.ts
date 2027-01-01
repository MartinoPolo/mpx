import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const evidenceScript = resolve('content/skills/retro/scripts/test-evidence.mjs');
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;

type Evidence = {
  commits: number;
  churn: { file: string; commits: number; added: number; deleted: number; subjects: string[] }[];
  fixesWithTests: number;
  fixesWithoutTests: { hash: string; date: string; subject: string }[];
};

const day = (daysAgo: number): string => new Date(Date.now() - daysAgo * DAY_MILLISECONDS).toISOString().slice(0, 10);

async function git(directory: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<void> {
  const settings = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
  await exec('git', ['-C', directory, ...settings, ...args], { env: { ...process.env, ...env }, timeout: 20_000 });
}

async function commit(directory: string, subject: string, files: string[], daysAgo: number): Promise<void> {
  for (const file of files) {
    await mkdir(dirname(join(directory, file)), { recursive: true });
    await writeFile(join(directory, file), `${subject}\n`);
  }
  await git(directory, ['add', '-A']);
  /* Noon keeps the commit on its day in any time zone, also when the test runs around midnight. */
  const committedAt = `${day(daysAgo)}T12:00:00`;
  await git(directory, ['commit', '-q', '--no-verify', '-m', subject], { GIT_AUTHOR_DATE: committedAt, GIT_COMMITTER_DATE: committedAt });
}

async function runEvidence(scriptArguments: string[]): Promise<{ exitCode: number; output: string }> {
  try {
    const { stdout } = await exec(process.execPath, [evidenceScript, ...scriptArguments], { timeout: 60_000 });
    return { exitCode: 0, output: stdout };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { exitCode: failure.code ?? -1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

test('test evidence lists the test files changed in several commits and the fixes that touched no test', async () => {
  const repository = await mkdtemp(join(tmpdir(), 'mpx-retro-evidence-'));
  try {
    await git(repository, ['init', '-q']);
    await commit(repository, 'feat: before the window', ['src/old.ts', 'test/old.test.ts'], 30);
    await commit(repository, 'feat: add the list', ['src/list.ts', 'test/list.test.ts'], 5);
    await commit(repository, 'fix: sort the list', ['src/list.ts'], 4);
    await commit(repository, 'refactor: rename the list', ['src/list.ts', 'test/list.test.ts'], 3);
    await commit(repository, 'fix(list): keep the order', ['src/list.ts', 'test/list.test.ts'], 2);
    await commit(repository, 'fix: the page title', ['src/page.svelte', 'src/page.stories.svelte'], 1);
    await commit(repository, 'fix: after the window', ['src/list.ts'], 0);

    const { exitCode, output } = await runEvidence([repository, day(7), day(1)]);
    assert.equal(exitCode, 0, output);
    const evidence: Evidence = JSON.parse(output);
    assert.equal(evidence.commits, 5, 'the commits before and after the window are not read');
    assert.deepEqual(evidence.churn, [
      { file: 'test/list.test.ts', commits: 3, added: 3, deleted: 2, subjects: ['fix(list): keep the order', 'refactor: rename the list', 'feat: add the list'] },
    ]);
    assert.equal(evidence.fixesWithTests, 2, 'a story file counts as a test');
    assert.deepEqual(evidence.fixesWithoutTests.map((fix) => fix.subject), ['fix: sort the list']);
    assert.equal(evidence.fixesWithoutTests[0]?.date, day(4));
  } finally {
    await rm(repository, { recursive: true, force: true });
  }
});

test('test evidence explains its usage and a ref git does not know', async () => {
  const repository = await mkdtemp(join(tmpdir(), 'mpx-retro-evidence-'));
  try {
    const usage = await runEvidence([repository, day(7), 'today']);
    assert.equal(usage.exitCode, 1);
    assert.match(usage.output, /Usage: test-evidence\.mjs <repository folder> <start YYYY-MM-DD> <end YYYY-MM-DD> \[<ref>\]/);

    await git(repository, ['init', '-q']);
    await commit(repository, 'feat: start', ['src/start.ts'], 1);
    const unknownRef = await runEvidence([repository, day(7), day(0), 'origin/missing']);
    assert.equal(unknownRef.exitCode, 1);
    assert.match(unknownRef.output, /git log origin\/missing failed/);
  } finally {
    await rm(repository, { recursive: true, force: true });
  }
});
