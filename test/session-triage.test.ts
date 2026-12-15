import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const triageScript = resolve('content/skills/session-triage/scripts/session-triage.mjs');
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;
const LONG_MESSAGE = 'x'.repeat(3000);

type FakeSession = {
  sessionId: string;
  title: string;
  projectName: string;
  projectPath: string;
  ageDays: number;
  lifecycle: string;
  liveTerminal: boolean;
  latestText?: string;
  worktreeRemoval?: { folder: string; name: string };
};
type AppCall = { method: string; url: string };
type Fixture = {
  root: string;
  runFolder: string;
  sessions: Map<string, FakeSession>;
  calls: AppCall[];
  digestCalls: () => Promise<string[][]>;
  run: (scriptArguments: string[]) => Promise<ScriptRun>;
  paths: Record<'alpha' | 'beta' | 'gamma' | 'notes' | 'delta' | 'deletedWorktree', string>;
};
// An app from before the Parked list's retirement also lists `parked` sessions.
type AppOptions = { listsParked: boolean };
type ScriptRun = { exitCode: number; stdout: string; stderr: string };
type BatchEntry = { sessionId: string; repository: string; mainRepository: string; detailFile: string; digestFile: string | null; digestBytes: number | null; transcriptPath: string | null; detailBytes: number };
type AppliedEntry = { sessionId: string; action: string; previousLifecycle: string; ok: boolean; lifecycle: string | null; skipped: string | null; restored?: boolean; worktreeRemoval: unknown };

const slashed = (path: string) => path.replaceAll('\\', '/');

async function readJson<Value>(path: string): Promise<Value> {
  return JSON.parse(await readFile(path, 'utf8')) as Value;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2));
}

async function gitRepository(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  await exec('git', ['init', '-q', folder], { timeout: 20_000 });
}

function fakeSession(sessionId: string, projectName: string, projectPath: string, ageDays: number, lifecycle = 'closed-unresolved'): FakeSession {
  return { sessionId, title: `Title of ${sessionId}`, projectName, projectPath, ageDays, lifecycle, liveTerminal: false };
}

function summaryOf(session: FakeSession, now: number) {
  return {
    sessionId: session.sessionId,
    title: session.title,
    harness: 'claude',
    account: 'personal',
    projectPath: session.projectPath,
    projectName: session.projectName,
    lastMessageAt: new Date(now - session.ageDays * DAY_MILLISECONDS - 60_000).toISOString(),
    lifecycle: session.lifecycle,
    liveTerminal: session.liveTerminal,
    resumeCommand: `resume ${session.sessionId}`,
    openCount: 1,
    worktree: { folder: session.projectPath, name: 'main', exists: true, linked: false },
  };
}

// The Control Center's HITL routes over the fixture's sessions, recording every call.
function answerApp(fixture: Pick<Fixture, 'sessions' | 'calls'> & AppOptions, request: IncomingMessage, response: ServerResponse): void {
  const method = request.method ?? 'GET';
  const url = request.url ?? '';
  fixture.calls.push({ method, url });
  const now = Date.now();
  const send = (status: number, body: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  const all = [...fixture.sessions.values()];
  const listed = (lifecycle: string) => all.filter((session) => session.lifecycle === lifecycle).map((session) => summaryOf(session, now));
  if (method === 'GET' && url === '/api/hitl') {
    const parked = fixture.listsParked ? { parked: listed('parked') } : {};
    send(200, { generatedAt: new Date(now).toISOString(), needsYou: listed('open'), closedUnresolved: listed('closed-unresolved'), ...parked, dismissed: listed('dismissed') });
    return;
  }
  const match = /^\/api\/hitl\/sessions\/([^/]+)(?:\/(dismiss|restore))?$/.exec(url);
  const session = match?.[1] ? fixture.sessions.get(decodeURIComponent(match[1])) : undefined;
  if (!match || !session) {
    send(404, { error: 'Unknown session.' });
    return;
  }
  const action = match[2];
  if (method === 'GET' && !action) {
    const latestMessage = { messageId: 'm1', observedAt: new Date(now).toISOString(), text: session.latestText ?? 'All done.' };
    send(200, { ...summaryOf(session, now), latestMessage, groups: [], fyis: [], links: [] });
    return;
  }
  const lifecycleAfter = { dismiss: 'dismissed', restore: 'closed-unresolved' }[action ?? ''];
  if (method !== 'POST' || !lifecycleAfter) {
    send(404, { error: 'Not found.' });
    return;
  }
  session.lifecycle = lifecycleAfter;
  send(200, { ok: true, lifecycle: lifecycleAfter, worktreeRemoval: action === 'dismiss' ? session.worktreeRemoval ?? null : null });
}

// The app's checkout: its brief:agreed-points writes an index of the digests the fixture names and records its arguments.
async function writeFakeApp(projects: string, digests: { sessionId: string; project: string; bytes: number }[], digestCallsFile: string): Promise<void> {
  const app = join(projects, 'alfred-control-center');
  await writeJson(join(app, 'package.json'), { name: 'fake-app', private: true, scripts: { 'brief:agreed-points': 'node agreed-points.mjs' } });
  await writeJson(join(app, 'digests.json'), digests);
  await writeFile(
    join(app, 'agreed-points.mjs'),
    [
      `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';`,
      `import { join } from 'node:path';`,
      `const commandArguments = process.argv.slice(2);`,
      `appendFileSync(${JSON.stringify(digestCallsFile)}, JSON.stringify(commandArguments) + '\\n');`,
      `const out = commandArguments[commandArguments.indexOf('--out') + 1];`,
      `const digests = JSON.parse(readFileSync(new URL('./digests.json', import.meta.url), 'utf8'));`,
      `const projects = {};`,
      `for (const digest of digests) {`,
      `  const file = digest.project + '/' + digest.sessionId + '.md';`,
      `  mkdirSync(join(out, digest.project), { recursive: true });`,
      `  writeFileSync(join(out, file), '# digest');`,
      `  (projects[digest.project] ??= { project: digest.project, folder: 'C:/folder', sessions: [] }).sessions.push({ sessionId: digest.sessionId, file, bytes: digest.bytes, transcriptPath: 'C:\\\\transcripts\\\\' + digest.sessionId + '.jsonl' });`,
      `}`,
      `writeFileSync(join(out, 'index.json'), JSON.stringify({ projects: Object.values(projects) }));`,
      `console.log('digested');`,
    ].join('\n'),
  );
}

async function freePort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const { port } = server.address() as AddressInfo;
  await new Promise((closed) => server.close(closed));
  return String(port);
}

async function withFixture<Result>(use: (fixture: Fixture) => Promise<Result>, { listsParked }: AppOptions = { listsParked: false }): Promise<Result> {
  const root = await mkdtemp(join(tmpdir(), 'mpx-session-triage-'));
  const projects = join(root, 'projects');
  const work = join(root, 'work');
  const paths = {
    alpha: join(projects, 'alpha'),
    beta: join(projects, 'beta'),
    gamma: join(projects, 'gamma'),
    notes: join(projects, 'notes'),
    delta: join(work, 'delta'),
    deletedWorktree: join(projects, 'worktrees', 'alpha', 'feature-x'),
  };
  const sessions = new Map<string, FakeSession>();
  const add = (session: FakeSession) => sessions.set(session.sessionId, session);
  for (let index = 1; index <= 22; index++) add(fakeSession(`alpha-${String(index).padStart(2, '0')}`, 'Alpha', paths.alpha, index));
  add(fakeSession('alpha-worktree', 'Alpha', paths.deletedWorktree, 3));
  add(fakeSession('alpha-open', 'Alpha', paths.alpha, 0, 'open'));
  add(fakeSession('alpha-old', 'Alpha', paths.alpha, 70));
  add(fakeSession('alpha-dismissed', 'Alpha', paths.alpha, 5, 'dismissed'));
  add(fakeSession('beta-big', 'Beta', paths.beta, 4));
  add(fakeSession('gamma-big', 'Gamma', paths.gamma, 6));
  add(fakeSession('gamma-older', 'Gamma', paths.gamma, 50));
  add(fakeSession('notes-errand', 'Notes', paths.notes, 8));
  add(fakeSession('delta-one', 'Delta Work', paths.delta, 2));
  add(fakeSession('delta-two', 'Delta Work', paths.delta, 9));
  add(fakeSession('delta-three', 'Delta Work', paths.delta, 10));
  sessions.get('alpha-01')!.latestText = LONG_MESSAGE;
  sessions.get('alpha-01')!.worktreeRemoval = { folder: 'C:/worktrees/alpha/feature-a', name: 'feature-a' };

  const calls: AppCall[] = [];
  const server = createServer((request, response) => answerApp({ sessions, calls, listsParked }, request, response));
  try {
    await Promise.all([paths.alpha, paths.beta, paths.gamma, paths.delta].map(gitRepository));
    await mkdir(paths.notes, { recursive: true });
    const digestCallsFile = join(root, 'digest-calls.log');
    await writeFakeApp(projects, [
      { sessionId: 'alpha-02', project: 'Alpha', bytes: 1000 },
      { sessionId: 'beta-big', project: 'Beta', bytes: 200_000 },
      { sessionId: 'gamma-big', project: 'Gamma', bytes: 200_000 },
    ], digestCallsFile);
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
    const port = String((server.address() as AddressInfo).port);
    const run = async (scriptArguments: string[]): Promise<ScriptRun> => {
      const env = { ...process.env, ALFRED_PORT: port, MPX_PROJECTS: projects, MPX_WORK: work };
      try {
        const { stdout, stderr } = await exec(process.execPath, [triageScript, ...scriptArguments], { env, timeout: 120_000 });
        return { exitCode: 0, stdout, stderr };
      } catch (error) {
        const failure = error as { code?: number; stdout?: string; stderr?: string };
        return { exitCode: failure.code ?? -1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
      }
    };
    const digestCalls = async () =>
      (await readFile(digestCallsFile, 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
    return await use({ root, runFolder: join(root, 'run'), sessions, calls, digestCalls, run, paths });
  } finally {
    await new Promise((closed) => server.close(closed));
    await rm(root, { recursive: true, force: true });
  }
}

async function readBatches(runFolder: string): Promise<Record<string, BatchEntry[]>> {
  const names = (await readdir(join(runFolder, 'batches'))).sort();
  const entries = await Promise.all(names.map(async (name) => [name.replace(/\.json$/, ''), await readJson<BatchEntry[]>(join(runFolder, 'batches', name))] as const));
  return Object.fromEntries(entries);
}

function localDay(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

test('collect without a scrap age scraps nothing, reviews every session in bounded batches by repository, and leaves Needs you alone', async () => {
  await withFixture(async ({ runFolder, run, digestCalls, paths }) => {
    const collected = await run(['collect', '--out', runFolder]);
    assert.equal(collected.exitCode, 0, collected.stderr);

    assert.deepEqual(await readJson<unknown[]>(join(runFolder, 'scrap.json')), []);

    const batches = await readBatches(runFolder);
    assert.deepEqual(Object.keys(batches), ['alpha-1', 'alpha-2', 'personal-shared-1', 'personal-shared-2', 'work-shared']);
    const idsOf = (name: string) => (batches[name] ?? []).map((entry) => entry.sessionId);
    const alphaIds = [...idsOf('alpha-1'), ...idsOf('alpha-2')];
    assert.equal(alphaIds.length, 24, 'the deleted worktree joins its repository');
    assert.ok(alphaIds.includes('alpha-worktree'));
    assert.ok(alphaIds.includes('alpha-old'), 'an old session is reviewed, not scrapped');
    assert.ok(idsOf('alpha-1').length <= 20 && idsOf('alpha-2').length <= 20);
    assert.deepEqual(idsOf('alpha-1').slice(0, 4), ['alpha-01', 'alpha-02', 'alpha-03', 'alpha-worktree'], 'newest first');
    assert.deepEqual(idsOf('personal-shared-1'), ['notes-errand', 'beta-big'], 'the byte bound keeps the two large digests apart');
    assert.deepEqual(idsOf('personal-shared-2'), ['gamma-big', 'gamma-older']);
    assert.deepEqual(idsOf('work-shared'), ['delta-one', 'delta-two', 'delta-three']);
    const allIds = Object.values(batches).flat().map((entry) => entry.sessionId);
    for (const untouched of ['alpha-open', 'alpha-dismissed']) assert.ok(!allIds.includes(untouched), `${untouched} is not reviewed`);

    const worktreeEntry = batches['alpha-1']!.find((entry) => entry.sessionId === 'alpha-worktree')!;
    assert.equal(worktreeEntry.repository, `(deleted) ${slashed(dirname(paths.deletedWorktree))}`);
    assert.equal(worktreeEntry.mainRepository, batches['alpha-1']![0]!.repository, 'git runs in the repository the removed worktree belonged to');
    const notesEntry = batches['personal-shared-1']![0]!;
    assert.equal(notesEntry.repository, `(no git) ${slashed(paths.notes)}`);
    const betaEntry = batches['personal-shared-1']![1]!;
    assert.equal(betaEntry.digestFile, `${slashed(runFolder)}/agreed-points/Beta/beta-big.md`);
    assert.equal(betaEntry.digestBytes, 200_000);
    assert.equal(betaEntry.transcriptPath, 'C:/transcripts/beta-big.jsonl');
    assert.equal(notesEntry.digestFile, null);

    const detail = await readJson<{ ageDays: number; lifecycle: string; latestAgentMessage: { text: string } }>(batches['alpha-1']![0]!.detailFile);
    assert.equal(detail.ageDays, 1);
    assert.equal(detail.lifecycle, 'closed-unresolved');
    assert.ok(detail.latestAgentMessage.text.endsWith('[cut 500 characters]'));

    const oldestReviewed = Date.now() - 70 * DAY_MILLISECONDS - 60_000;
    assert.deepEqual(await digestCalls(), [['--start', localDay(oldestReviewed), '--end', localDay(Date.now()), '--out', slashed(join(runFolder, 'agreed-points'))]]);
    assert.match(collected.stdout, /^alpha-1\t12 sessions\t\d+ KB\talpha$/m);
    assert.match(collected.stdout, /^Scrap: none, as no --scrap-days was given \(scrap\.json\)\.$/m);
  });
});

test('collect with a scrap age scraps the older closed sessions', async () => {
  await withFixture(async ({ runFolder, run }) => {
    const collected = await run(['collect', '--out', runFolder, '--scrap-days', '60']);
    assert.equal(collected.exitCode, 0, collected.stderr);

    const scrap = await readJson<{ sessionId: string }[]>(join(runFolder, 'scrap.json'));
    assert.deepEqual(scrap.map((session) => session.sessionId), ['alpha-old']);
    const allIds = Object.values(await readBatches(runFolder)).flat().map((entry) => entry.sessionId);
    assert.ok(!allIds.includes('alpha-old'), 'a scrap session is not reviewed');
    assert.ok(allIds.includes('gamma-older'), 'a session under the scrap age is reviewed');
    assert.equal(allIds.length, 30);
    assert.match(collected.stdout, /^Scrap: 1 sessions older than 60 days/m);
  });
});

test('collect reads the parked sessions of an app that still lists them as closed ones', async () => {
  await withFixture(
    async ({ runFolder, run, sessions }) => {
      const parked = sessions.get('gamma-older')!;
      parked.lifecycle = 'parked';
      const collected = await run(['collect', '--out', runFolder]);
      assert.equal(collected.exitCode, 0, collected.stderr);
      assert.ok(Object.values(await readBatches(runFolder)).flat().some((entry) => entry.sessionId === 'gamma-older'));

      parked.ageDays = 90;
      const scrapped = await run(['collect', '--out', join(runFolder, 'scrap'), '--scrap-days', '60']);
      assert.equal(scrapped.exitCode, 0, scrapped.stderr);
      const scrap = await readJson<{ sessionId: string }[]>(join(runFolder, 'scrap', 'scrap.json'));
      assert.deepEqual(scrap.map((session) => session.sessionId).sort(), ['alpha-old', 'gamma-older']);
    },
    { listsParked: true },
  );
});

test('collect for one project takes its repository\'s sessions and names the project to the digest only when the app does', async () => {
  await withFixture(async ({ runFolder, run, digestCalls }) => {
    const byFolder = await run(['collect', '--out', join(runFolder, 'delta'), '--project', 'DELTA']);
    assert.equal(byFolder.exitCode, 0, byFolder.stderr);
    assert.deepEqual(Object.keys(await readBatches(join(runFolder, 'delta'))), ['work-shared']);

    const byName = await run(['collect', '--out', join(runFolder, 'alpha'), '--project', 'alpha']);
    assert.equal(byName.exitCode, 0, byName.stderr);
    const alphaIds = Object.values(await readBatches(join(runFolder, 'alpha'))).flat().map((entry) => entry.sessionId);
    assert.equal(alphaIds.length, 24);

    const [deltaCall, alphaCall] = await digestCalls();
    assert.ok(!deltaCall!.includes('--project'), 'the app calls the project "Delta Work"');
    assert.deepEqual(alphaCall!.slice(-2), ['--project', 'alpha']);
  });
});

test('apply resolves only complete high-confidence verdicts, skips a live session, is idempotent, and restore takes changes back', async () => {
  await withFixture(async ({ runFolder, run, sessions, calls }) => {
    assert.equal((await run(['collect', '--out', runFolder, '--scrap-days', '60'])).exitCode, 0);
    const scrapped = await run(['apply', '--run', runFolder, '--scrap']);
    assert.equal(scrapped.exitCode, 0, scrapped.stderr);
    assert.equal(sessions.get('alpha-old')!.lifecycle, 'dismissed');

    const verdict = (sessionId: string, verdictName: string, confidence = 'high', harvest: unknown[] = []) => ({ sessionId, title: `Title of ${sessionId}`, repository: 'alpha', ageDays: 1, verdict: verdictName, confidence, reason: `Reason for ${sessionId}.`, harvest });
    const unbuiltPoint = { point: 'Unbuilt point', class: 'UNBUILT', agreedOn: '2026-12-02', quote: 'yes', evidence: 'not on main' };
    await writeJson(join(runFolder, 'verdicts', 'alpha-1.json'), [
      verdict('alpha-01', 'resolve'),
      verdict('alpha-02', 'resolve', 'medium'),
      verdict('alpha-03', 'resolve-and-harvest', 'high', [unbuiltPoint]),
      verdict('alpha-04', 'park'),
      verdict('alpha-05', 'resolve'),
      verdict('alpha-06', 'uncertain', 'low'),
      verdict('alpha-07', 'keep'),
      verdict('alpha-08', 'resolve', 'high', [unbuiltPoint]),
      verdict('alpha-09', 'outstanding', 'high', [unbuiltPoint]),
      verdict('no-such-session', 'resolve'),
    ]);
    await writeJson(join(runFolder, 'verdicts', 'shared.json'), [verdict('gamma-older', 'resolve'), verdict('delta-three', 'park'), verdict('delta-one', 'scrap')]);
    sessions.get('alpha-05')!.liveTerminal = true;

    const changeCalls = () => calls.filter((call) => call.method === 'POST' && !call.url.endsWith('/restore'));
    const callsBefore = changeCalls().length;
    const applied = await run(['apply', '--run', runFolder]);
    assert.equal(applied.exitCode, 0, applied.stderr);
    assert.deepEqual(changeCalls().slice(callsBefore).map((call) => call.url), ['/api/hitl/sessions/alpha-01/dismiss', '/api/hitl/sessions/gamma-older/dismiss']);
    for (const sessionId of ['alpha-02', 'alpha-03', 'alpha-04', 'alpha-07', 'alpha-08', 'alpha-09', 'delta-one', 'delta-three']) assert.equal(sessions.get(sessionId)!.lifecycle, 'closed-unresolved', `${sessionId} stays as it is`);
    assert.match(applied.stdout, /^Resolved: 2, done in an earlier run: 0, left alone: 9\.$/m);
    assert.match(applied.stdout, /Skipped: Title of alpha-05 \(alpha-05\): its terminal is live/);
    assert.match(applied.stdout, /Warning: verdicts\/alpha-1\.json: Title of alpha-08 \(alpha-08\) is resolve but lists harvest points; it counts as outstanding\./);
    assert.doesNotMatch(applied.stdout, /alpha-0[3479]\) is resolve but/, 'legacy and outstanding verdicts raise no warning');
    assert.match(applied.stdout, /Warning: .*delta-one\) has the unknown verdict "scrap"; it was left alone/);
    assert.match(applied.stdout, /Warning: .*no-such-session\) is in no batch/);
    assert.match(applied.stdout, /Warning: Title of alpha-10 \(alpha-10\) has no verdict/);
    assert.match(applied.stdout, /- C:\/worktrees\/alpha\/feature-a/);
    const log = await readJson<AppliedEntry[]>(join(runFolder, 'applied.json'));
    assert.equal(log.find((entry) => entry.sessionId === 'gamma-older')!.previousLifecycle, 'closed-unresolved');
    assert.equal(log.find((entry) => entry.sessionId === 'alpha-05')!.skipped, 'its terminal is live');

    const callsAfterFirst = changeCalls().length;
    const again = await run(['apply', '--run', runFolder]);
    assert.equal(again.exitCode, 0, again.stderr);
    assert.equal(changeCalls().length, callsAfterFirst, 'nothing done before is called again');

    const restoredOne = await run(['restore', '--run', runFolder, '--session', 'gamma-older']);
    assert.equal(restoredOne.exitCode, 0, restoredOne.stderr);
    assert.deepEqual(calls.at(-1), { method: 'POST', url: '/api/hitl/sessions/gamma-older/restore' });
    assert.equal(sessions.get('gamma-older')!.lifecycle, 'closed-unresolved');
    assert.equal(sessions.get('alpha-01')!.lifecycle, 'dismissed');

    const restoredAll = await run(['restore', '--run', runFolder]);
    assert.equal(restoredAll.exitCode, 0, restoredAll.stderr);
    for (const sessionId of ['alpha-old', 'alpha-01']) assert.equal(sessions.get(sessionId)!.lifecycle, 'closed-unresolved');
    const restoredLog = await readJson<AppliedEntry[]>(join(runFolder, 'applied.json'));
    assert.ok(restoredLog.filter((entry) => entry.ok).every((entry) => entry.restored === true));
    assert.equal((await run(['restore', '--run', runFolder])).exitCode, 1, 'nothing is left to restore');

    // An older run logged park actions and sessions that were parked before; restore just restores them.
    sessions.get('alpha-04')!.lifecycle = 'parked';
    const legacyPark = { sessionId: 'alpha-04', title: 'Title of alpha-04', action: 'park', previousLifecycle: 'parked', ok: true, lifecycle: 'parked', worktreeRemoval: null, error: null, skipped: null };
    await writeJson(join(runFolder, 'applied.json'), [...restoredLog, legacyPark]);
    const restoredLegacy = await run(['restore', '--run', runFolder, '--session', 'alpha-04']);
    assert.equal(restoredLegacy.exitCode, 0, restoredLegacy.stderr);
    assert.deepEqual(calls.at(-1), { method: 'POST', url: '/api/hitl/sessions/alpha-04/restore' });
    assert.equal(sessions.get('alpha-04')!.lifecycle, 'closed-unresolved');
  });
});

test('harvest writes each point as a parseable block grouped by target repository, ordered by class and day, and lists uncertain and outstanding sessions', async () => {
  await withFixture(async ({ runFolder, run }) => {
    assert.equal((await run(['collect', '--out', runFolder])).exitCode, 0);
    const verdict = (sessionId: string, verdictName: string, confidence: string, harvest: unknown[] = []) => ({ sessionId, title: `Title of ${sessionId}`, repository: 'C:/projects/alpha', ageDays: 1, verdict: verdictName, confidence, reason: `Reason for ${sessionId}.`, harvest });
    await writeJson(join(runFolder, 'verdicts', 'alpha-1.json'), [
      verdict('alpha-03', 'outstanding', 'high', [
        { point: 'Waiting point', class: 'WAITING', agreedOn: '2026-12-03', quote: 'wait', evidence: 'none', targetRepository: 'C:/projects/beta' },
        { point: 'Older unbuilt point', class: 'UNBUILT', agreedOn: '2026-11-01', quote: 'build it', evidence: 'not on main' },
        { point: 'Partial point', class: 'PARTIAL', agreedOn: '2026-12-05', quote: 'half', evidence: 'half on main' },
        { point: 'Newer unbuilt point', class: 'UNBUILT', agreedOn: '2026-12-02', quote: 'yes', evidence: 'not on main' },
      ]),
      verdict('alpha-02', 'resolve', 'medium'),
      verdict('alpha-06', 'uncertain', 'low'),
      verdict('alpha-07', 'keep', 'high'),
      verdict('alpha-04', 'park', 'high'),
      verdict('alpha-05', 'resolve', 'high', [{ point: 'Late waiting point', class: 'WAITING', agreedOn: '2026-12-04', quote: 'later', evidence: 'no reply yet' }]),
      verdict('no-such-session', 'resolve-and-harvest', 'high', [{ point: 'Orphan point', class: 'UNBUILT', agreedOn: '2026-12-01', quote: 'maybe', evidence: 'absent', targetRepository: 'C:/projects/gamma' }]),
    ]);

    const harvested = await run(['harvest', '--run', runFolder]);
    assert.equal(harvested.exitCode, 0, harvested.stderr);
    assert.deepEqual((await readdir(join(runFolder, 'harvest'))).sort(), ['alpha.md', 'beta.md', 'gamma.md']);
    const alpha = await readFile(join(runFolder, 'harvest', 'alpha.md'), 'utf8');
    assert.match(alpha, /^# Harvest: alpha\n\n### /);
    const headings = alpha.split('\n').filter((line) => line.startsWith('### '));
    assert.deepEqual(headings, ['### UNBUILT: Newer unbuilt point', '### UNBUILT: Older unbuilt point', '### PARTIAL: Partial point', '### WAITING: Late waiting point']);
    assert.ok(
      alpha.includes(
        [
          '### UNBUILT: Older unbuilt point',
          '- Session: Title of alpha-03 (alpha-03, personal), 2026-11-01',
          '- Agreed: "build it"',
          '- Evidence: not on main',
          '- Resume: `resume alpha-03`',
          '',
          '### PARTIAL: Partial point',
        ].join('\n'),
      ),
      alpha,
    );
    assert.match(alpha, /^- Session: Title of alpha-05 \(alpha-05, personal\), 2026-12-04$/m, 'a resolve with points is harvested');
    const beta = await readFile(join(runFolder, 'harvest', 'beta.md'), 'utf8');
    assert.match(beta, /^### WAITING: Waiting point\n- Session: Title of alpha-03 \(alpha-03, personal\), 2026-12-03\n/m);
    const gamma = await readFile(join(runFolder, 'harvest', 'gamma.md'), 'utf8');
    assert.match(gamma, /^- Session: Title of no-such-session \(no-such-session, unknown\), 2026-12-01\n- Agreed: "maybe"\n- Evidence: absent\n- Resume: `unknown`$/m);

    const uncertain = await readFile(join(runFolder, 'uncertain.md'), 'utf8');
    assert.match(uncertain, /alpha-02.*resolve medium: Reason for alpha-02\. Resume with `resume alpha-02`/);
    assert.match(uncertain, /alpha-06.*uncertain low/);
    assert.doesNotMatch(uncertain, /alpha-0[3457]/);
    const kept = await readFile(join(runFolder, 'kept.md'), 'utf8');
    assert.match(kept, /^# Outstanding sessions$/m);
    const outstandingLines = kept.split('\n').filter((line) => line.startsWith('- '));
    assert.deepEqual(outstandingLines.map((line) => /\(`([^`]+)`\)/.exec(line)?.[1]), ['alpha-03', 'alpha-07', 'alpha-04', 'alpha-05', 'no-such-session']);
    assert.match(kept, /- Title of alpha-07 \(`alpha-07`\), outstanding high: Reason for alpha-07\. Resume with `resume alpha-07`\./);
    assert.match(harvested.stdout, /harvest\/alpha\.md: 4 points/);
    assert.match(harvested.stdout, /Warning: .*alpha-05\) is resolve but lists harvest points/);
    assert.match(harvested.stdout, /Uncertain: 2 sessions \(uncertain\.md\); outstanding: 5 \(kept\.md\)\./);
  });
});

test('collect names the address when the Control Center does not answer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mpx-session-triage-'));
  try {
    const port = await freePort();
    const env = { ...process.env, ALFRED_PORT: port };
    const failure = await exec(process.execPath, [triageScript, 'collect', '--out', join(root, 'run')], { env, timeout: 60_000 }).then(
      () => assert.fail('collect succeeded without the app'),
      (error: { code?: number; stderr?: string }) => error,
    );
    assert.equal(failure.code, 1);
    assert.match(failure.stderr ?? '', new RegExp(`did not answer at http://127\\.0\\.0\\.1:${port}`));
    const usage = await exec(process.execPath, [triageScript, 'apply'], { env, timeout: 60_000 }).then(
      () => assert.fail('apply ran without --run'),
      (error: { code?: number }) => error,
    );
    assert.equal(usage.code, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
