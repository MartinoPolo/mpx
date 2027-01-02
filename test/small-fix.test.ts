import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const scripts = resolve('content/skills/weekly-brief/scripts');
const rules = await import(pathToFileURL(join(scripts, 'small-fix-rules.mjs')).href);
const { measureFix, mergeFix } = await import(pathToFileURL(join(scripts, 'small-fix.mjs')).href);

const file = (filename: string, changes: Record<string, unknown> = {}) => ({ filename, status: 'modified', additions: 3, deletions: 1, patch: '@@', ...changes });

test('a fix made alone changes only a little code of the listed parts', () => {
  const refusal = (project: string, ...files: unknown[]) => rules.refusalOfFiles(project, files);
  for (const [project, allowed] of [['mpx', 'src/heavy-job.ts'], ['Mpx', 'scripts/prepare-worktree.mjs'], ['alfred-control-center', 'packages/core/src/collector/tail.ts'], ['alfred-control-center', 'packages/core/src/brief/retro-signal-detector.ts']] as const) {
    assert.equal(refusal(project, file(allowed)), null, allowed);
  }
  assert.equal(refusal('mpx', file('src/heavy-job.ts'), file('test/heavy-job.test.ts', { deletions: 0 })), null, 'a test gains lines');
  for (const refused of ['AGENTS.md', 'src/claude-hooks.ts', 'src/safeguards/process.ts', 'src/compiler.ts', 'content/skills/commit/scripts/commit.mjs', 'content/instructions/shared/ORCA.md', '.github/workflows/check.yml', 'package.json', 'pnpm-lock.yaml', 'other/src/heavy-job.ts', 'packages/core/src/collector/tail.ts']) {
    assert.match(refusal('mpx', file('src/heavy-job.ts'), file(refused)), /user's yes/, refused);
  }
  for (const refused of [
    'AGENTS.md', 'packages/core/src/server.ts', 'packages/core/src/settings.ts', 'packages/core/src/desk-request.ts', 'packages/core/src/brief/brief-executors.ts', 'packages/core/src/brief/findings-autonomy.ts', 'packages/core/src/send/send-message.ts',
    'packages/core/src/read-aloud/read-aloud-service.ts', 'packages/core/src/films/film-library.ts', 'packages/core/src/store/brief-records.ts', 'packages/ui/src/lib/brief-words.ts', 'packages/core/src/collector/../server.ts', 'src/heavy-job.ts',
  ]) assert.match(refusal('alfred-control-center', file(refused)), /user's yes/, refused);
  for (const [changes, reason] of [[{ status: 'removed' }, /removed/], [{ status: 'renamed' }, /renamed/], [{ additions: 200 }, /lines/], [{ patch: undefined }, /no changed lines/]] as const) {
    assert.match(refusal('mpx', file('src/heavy-job.ts', changes)), reason);
  }
  assert.match(refusal('mpx', file('test/heavy-job.test.ts')), /loses test lines/);
  assert.match(refusal('mpx', ...Array.from({ length: 6 }, () => file('src/heavy-job.ts'))), /6 files/);
  assert.match(refusal('mpx'), /changes nothing/);
});

test('only an improvement larger than the runs vary counts', () => {
  const runs = (metric: string, values: number[], command = ['node', 'check.mjs']) => ({ metric, words: 'the check', command, values });
  assert.match(rules.measureOf(undefined, runs('seconds', [1, 1, 1, 1, 1])).refusal, /before and after/);
  assert.match(rules.measureOf(runs('seconds', [9, 9, 9, 9, 9]), runs('seconds', [1, 1, 1, 1, 1], ['node', 'other.mjs'])).refusal, /another way/);
  assert.match(rules.measureOf(runs('seconds', [9, 10, 12, 10, 9]), runs('seconds', [8, 8, 8, 8, 8])).refusal, /runs vary/);
  assert.match(rules.measureOf(runs('failures', [1, 1, 1, 1, 1]), runs('failures', [0, 0, 1, 0, 0])).refusal, /still fail/);
  assert.deepEqual(rules.measureOf(runs('number', [40, 40, 40, 40, 40]), runs('number', [30, 30, 30, 30, 30])).measure, {
    metric: 'the check', unit: 'counted', better: 'lower', variation: 0, before: { value: 40, sample: 'median of 5 runs' }, after: { value: 30, sample: 'median of 5 runs' },
  });
  assert.notEqual(rules.refusalOfBaseline(runs('failures', [1, 1, 0, 1, 1])), null, 'a failure that comes and goes proves nothing in so few runs');
});

test('a fix is measured and merged only through the rules, and a switch turned off stops it', { timeout: 300_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mpx-small-fix-'));
  const answers: Record<string, unknown> = { '/api/weekly-brief/autonomy': { autonomy: 'small-fixes' }, '/api/weekly-brief/2026-W48/decisions': { decisions: [] } };
  const server = createServer((request, response) => {
    const answer = answers[request.url ?? ''];
    response.writeHead(answer === undefined ? 404 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(answer ?? {}));
  });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const earlier = { ...process.env };
  const [projects, remote, weekDirectory] = [join(root, 'projects'), join(root, 'remote.git'), join(root, 'week')];
  const folder = join(projects, 'mpx');
  const worktree = join(root, 'worktree');
  const git = async (cwd: string, ...given: string[]) => (await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=none', ...given], { cwd })).stdout.trim();
  try {
    Object.assign(process.env, { MPX_PROJECTS: projects, MPX_WORK: join(root, 'work-projects'), MPX_REVIEW_INBOX: join(root, 'inbox'), ALFRED_PORT: String((server.address() as AddressInfo).port), TEST_API_KEY: 'x' });
    await Promise.all([folder, weekDirectory, join(root, 'inbox'), join(root, 'work-projects')].map((path) => mkdir(path, { recursive: true })));
    await writeFile(join(weekDirectory, 'start.json'), JSON.stringify({ kind: 'weekly', period: '2026-W48', periodDirectory: weekDirectory, window: { start: '2026-11-21', end: '2026-11-27' } }));
    const inbox = join(root, 'inbox', 'mpx.json');
    const readItem = async () => JSON.parse(await readFile(inbox, 'utf8')).items[0];
    await writeFile(inbox, JSON.stringify({ project: 'mpx', items: [{
      id: 'R-000001', kind: 'retro', class: 'Fix the tool', title: 'The report fails', fields: {}, sessionIds: [], recommended: true, status: 'pending', firstSeen: '2026-11-01', lastSeen: '2026-11-01', reports: [], claimedBy: '2026-W48',
      assessment: { verdict: 'implement', value: 60, effort: 'small', why: 'It repeats.', evidence: ['x'], expected: null, asks: null, reversible: true, measurable: true, technical: true },
    }] }));
    await exec('git', ['init', '--quiet', '--bare', '--initial-branch=main', remote]);
    await git(folder, 'init', '--quiet', '--initial-branch=main');
    await git(folder, 'config', `url.${pathToFileURL(remote).href}.insteadOf`, 'git@github.com:example/mpx.git');
    await git(folder, 'remote', 'add', 'origin', 'git@github.com:example/mpx.git');
    await writeFile(join(folder, 'report.mjs'), 'process.exit(1);\n');
    await git(folder, 'add', '.');
    await git(folder, 'commit', '--quiet', '-m', 'start');
    await git(folder, 'push', '--quiet', 'origin', 'main');
    await git(folder, 'worktree', 'add', '--quiet', '-b', 'fix', worktree);

    const measure = (moment: string) => measureFix({ weekDirectory, id: 'R-000001', worktree, moment, metric: 'failures', words: 'the report', command: ['node', 'report.mjs'] });
    await assert.rejects(measure('after'), /before was not measured/);
    await writeFile(join(worktree, 'report.mjs'), 'process.exit(process.env.TEST_API_KEY ? 1 : 0);\n');
    await assert.rejects(measure('before'), /uncommitted/);
    await git(worktree, 'commit', '--quiet', '-am', 'fix');
    await assert.rejects(measure('before'), /without the change/);
    await git(worktree, 'checkout', '--quiet', '--detach', 'main');
    assert.match(await measure('before'), /1, 1, 1, 1, 1/);
    await assert.rejects(measure('before'), /already measured/);
    await git(worktree, 'checkout', '--quiet', 'fix');

    const head = await git(worktree, 'rev-parse', 'HEAD');
    await git(worktree, 'push', '--quiet', 'origin', 'HEAD:refs/pull/7/head');
    const request = { state: 'OPEN', isCrossRepository: false, baseRefName: 'main', mergeable: 'MERGEABLE', headRefOid: head, statusCheckRollup: [] as unknown[] };
    let files = [file('src/heavy-job.ts')];
    const merges: string[][] = [];
    const github = async (given: string[]) => {
      if (given[1] === 'merge') merges.push(given);
      return JSON.stringify(given[0] === 'api' ? files : request);
    };
    const merge = (changes: Record<string, unknown> = {}) => mergeFix({ weekDirectory, id: 'R-000001', pr: 'https://github.com/example/mpx/pull/7', did: 'Fixed the report', checked: 'A second agent ran it', ...changes }, github);
    await assert.rejects(merge(), /not measured both/);
    assert.match(await measure('after'), /0, 0, 0, 0, 0/, 'the command sees no key');

    await assert.rejects(merge({ pr: 'https://github.com/example/other/pull/7' }), /not in the repository/);
    await assert.rejects(merge({ id: 'R-000002' }), /does not name/);
    request.headRefOid = 'another';
    await assert.rejects(merge(), /another commit/);
    request.headRefOid = head;
    request.statusCheckRollup = [{ name: 'check', conclusion: 'FAILURE' }];
    await assert.rejects(merge(), /did not pass/);
    request.statusCheckRollup = [];
    files = [file('AGENTS.md')];
    await assert.rejects(merge(), /user's yes/);
    files = [file('src/heavy-job.ts')];
    answers['/api/weekly-brief/autonomy'] = { autonomy: 'ask' };
    await assert.rejects(merge(), /without asking/);
    answers['/api/weekly-brief/autonomy'] = { autonomy: 'small-fixes' };
    await git(folder, 'commit', '--quiet', '--allow-empty', '-m', 'later');
    await git(folder, 'push', '--quiet', 'origin', 'main');
    await assert.rejects(merge(), /latest main/);
    await git(folder, 'push', '--quiet', '--force', 'origin', 'HEAD~1:main');
    assert.deepEqual(merges, [], 'nothing refused was merged');

    assert.match(await merge(), /5 → 0 failed runs/);
    assert.deepEqual(merges, [['pr', 'merge', 'https://github.com/example/mpx/pull/7', '--merge', '--match-head-commit', head]]);
    const { status, outcome } = await readItem();
    assert.deepEqual([status, outcome.judged.state, outcome.change], ['done', 'kept', 'https://github.com/example/mpx/pull/7']);
    await assert.rejects(merge(), /does not name/, 'a merged fix is not merged again');
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in earlier)) delete process.env[name];
    Object.assign(process.env, earlier);
    await new Promise((closed) => server.close(closed));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
