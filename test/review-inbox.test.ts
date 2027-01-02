import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const inboxScript = resolve('content/skills/forgotten-work/scripts/review-inbox.mjs');
const retroShim = resolve('content/skills/retro/scripts/review-inbox.mjs');

const FORGOTTEN_REPORT = `# Forgotten work: demo

### UNBUILT: A count on the rail
- Session: Rail work (11111111-2222-3333-4444-555555555555, personal), 2026-12-01 10:00
- Agreed: "show the count"
- Why it looks unbuilt: no count in the rail component

#### WAITING: Which colour the count has
- Session: Rail work (11111111-2222-3333-4444-555555555555, personal), 2026-12-01 11:00
- Agreed: "1. Colour" (A. red; B. grey). No answer.

### PARTIAL: The count hides at zero
- Session: Zero state (aaaaaaaa), 2026-12-02
- Agreed: "hide it at zero"
- Missing part: the phone layout
  still shows it

### IN FLIGHT: A badge on the phone
- Session: Phone (bbbbbbbb), 2026-12-02

### Counts
- Sessions read: 2
`;

const RETRO_REPORT = `# Retro: demo

### Fix the tool: the guard blocks cleanup, in 3 sessions
- Evidence:
  - Rail work (11111111), 12-01 10:00: blocked
- Owner: mpx
- Recommended: yes
- Change: allow it

### Pointer: agents hunt for the port, in 2 sessions
- Evidence: Zero state (aaaaaaaa), 12-02
- Owner: demo
- Recommended: no, the cost is seconds
`;

type Item = { id: string; kind: string; class: string; title: string; status: string; sessionIds: string[]; recommended: boolean | null; fields: Record<string, string>; decision?: { action?: string }; reports: string[] };

async function withInbox(run: (inbox: { folder: string; command: (script: string, ...commandArguments: string[]) => Promise<{ exitCode: number; output: string }> }) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), 'mpx-review-inbox-'));
  const command = async (script: string, ...commandArguments: string[]) => {
    try {
      const { stdout } = await exec(process.execPath, [script, ...commandArguments], { env: { ...process.env, MPX_REVIEW_INBOX: join(folder, 'inbox') }, timeout: 30_000 });
      return { exitCode: 0, output: stdout };
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      return { exitCode: failure.code ?? -1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
    }
  };
  try {
    await run({ folder, command });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function listed(command: (script: string, ...commandArguments: string[]) => Promise<{ output: string }>, ...filters: string[]): Promise<Item[]> {
  const { output } = await command(inboxScript, 'list', '--json', ...filters);
  return (JSON.parse(output) as { items: Item[] }[]).flatMap((project) => project.items);
}

test('the review inbox takes the findings that need a decision and keeps a decision across a second scan', async () => {
  await withInbox(async ({ folder, command }) => {
    const report = join(folder, 'forgotten-work.md');
    await writeFile(report, FORGOTTEN_REPORT);

    const added = await command(inboxScript, 'add', '--kind', 'forgotten', '--project', 'Demo', '--report', report);
    assert.equal(added.exitCode, 0, added.output);
    assert.match(added.output, /Demo: 3 added, 0 already known \(0 decided\); 3 pending\./);

    const pending = await listed(command);
    assert.deepEqual(pending.map((item) => item.class), ['WAITING', 'UNBUILT', 'PARTIAL'], 'what blocks work comes first; work under way needs no decision');
    assert.deepEqual(pending[1]?.sessionIds, ['11111111-2222-3333-4444-555555555555']);
    assert.equal(pending[2]?.fields['Missing part'], 'the phone layout\n  still shows it', 'a continuation line stays with its field');
    const keptReport = pending[0]?.reports[0] ?? '';
    assert.notEqual(keptReport, report, 'the inbox links its own copy, since a run folder is disposable');
    assert.equal(await readFile(keptReport, 'utf8'), FORGOTTEN_REPORT);

    const unbuilt = pending[1]?.id ?? '';
    const decided = await command(inboxScript, 'decide', '--project', 'demo', '--ids', unbuilt, '--decision', 'approve', '--action', 'issue');
    assert.match(decided.output, /Demo: 1 approved; 2 pending\./);

    const again = await command(inboxScript, 'add', '--kind', 'forgotten', '--project', 'demo', '--report', report);
    assert.match(again.output, /Demo: 0 added, 3 already known \(1 decided\); 2 pending\./);
    const approved = await listed(command, '--status', 'approved');
    assert.deepEqual(approved.map((item) => [item.id, item.decision?.action, item.reports.length]), [[unbuilt, 'issue', 1]]);

    const unknown = await command(inboxScript, 'decide', '--project', 'demo', '--ids', 'F-000000', '--decision', 'dismiss');
    assert.equal(unknown.exitCode, 1);
    assert.match(unknown.output, /Demo has no finding F-000000\./);
  });
});

test('a retro report keeps its own kinds of change and what it recommends, also through another skill', async () => {
  await withInbox(async ({ folder, command }) => {
    const report = join(folder, 'retro.md');
    await writeFile(report, RETRO_REPORT);

    const added = await command(retroShim, 'add', '--kind', 'retro', '--project', 'demo', '--report', report);
    assert.equal(added.exitCode, 0, added.output);
    const findings = await listed(command, '--kind', 'retro');
    assert.deepEqual(findings.map((item) => [item.class, item.recommended, item.fields.Owner]), [['Fix the tool', true, 'mpx'], ['Pointer', false, 'demo']]);

    const usage = await command(inboxScript, 'add', '--kind', 'other', '--project', 'demo', '--report', report);
    assert.equal(usage.exitCode, 2);
    assert.match(usage.output, /--kind is retro, unfinished or forgotten, not "other"\./);
  });
});

test('audit checkpoints name the sessions still to read, the days no audit covered and the clean sessions', async () => {
  await withInbox(async ({ folder, command }) => {
    const session = (sessionId: string, endedAt: string, characters = 0) => ({ sessionId, title: `Session ${sessionId.slice(0, 4)}`, endedAt, bytes: 1000, file: `demo/${sessionId}.md`, cut: { replies: 0, characters } });
    const writeIndex = async (name: string, start: string, end: string, sessions: unknown[]) => {
      const file = join(folder, name);
      await writeFile(file, JSON.stringify({ window: { start, end }, projects: [{ project: 'Demo', folder: folder, sessions }] }));
      return file;
    };
    const first = await writeIndex('first.json', '2026-11-01', '2026-11-14', [session('11111111-2222-3333-4444-555555555555', '2026-11-10T10:00:00Z'), session('aaaaaaaa-0000-0000-0000-000000000000', '2026-11-12T10:00:00Z', 900)]);

    const before = await command(inboxScript, 'unaudited', '--project', 'demo', '--index', first);
    assert.match(before.output, /2 of 2 sessions wait for an audit\./);

    const report = join(folder, 'forgotten-work.md');
    await writeFile(report, FORGOTTEN_REPORT);
    await command(inboxScript, 'add', '--kind', 'forgotten', '--project', 'Demo', '--report', report);
    const checkpoint = await command(inboxScript, 'checkpoint', '--project', 'demo', '--index', first);
    assert.match(checkpoint.output, /Demo: 2 sessions of 2026-11-01\.\.2026-11-14 recorded as audited; 2 in all\./);

    const later = await writeIndex('later.json', '2026-11-29', '2026-12-12', [session('11111111-2222-3333-4444-555555555555', '2026-12-01T12:00:00Z'), session('aaaaaaaa-0000-0000-0000-000000000000', '2026-11-12T10:00:00Z'), session('cccccccc-0000-0000-0000-000000000000', '2026-12-03T10:00:00Z')]);
    const waiting = await command(inboxScript, 'unaudited', '--project', 'demo', '--index', later);
    assert.match(waiting.output, /2 of 3 sessions wait for an audit\./, 'a session active since its audit is read again; an unchanged one is not');
    assert.doesNotMatch(waiting.output, /aaaaaaaa/);

    await command(inboxScript, 'checkpoint', '--project', 'demo', '--index', later);
    const coverage = await command(inboxScript, 'coverage', '--project', 'demo');
    assert.match(coverage.output, /Demo: 3 sessions audited, 1 clean; 3 pending, 0 approved, 0 dismissed, 0 done, 0 settled\./, 'a session a pending finding names is not clean');
    assert.match(coverage.output, /Audited: 2026-11-01\.\.2026-11-14, 2026-11-29\.\.2026-12-12\./);
    assert.match(coverage.output, /Not audited between them: 2026-11-15\.\.2026-11-28\./);
    assert.match(coverage.output, /Read only in part \(0\): none\./, 'a later full read replaces the partial one');
  });
});

test('a session whose finding was done after its audit is audited again, and is clean only after that', async () => {
  await withInbox(async ({ folder, command }) => {
    const index = join(folder, 'index.json');
    const sessionId = 'aaaaaaaa-0000-0000-0000-000000000000';
    await writeFile(index, JSON.stringify({ window: { start: '2026-11-29', end: '2026-12-05' }, projects: [{ project: 'Demo', folder, sessions: [{ sessionId, title: 'Zero state', endedAt: '2026-12-02T10:00:00Z', bytes: 1000, file: 'demo/aaaaaaaa.md' }] }] }));
    const report = join(folder, 'forgotten-work.md');
    await writeFile(report, FORGOTTEN_REPORT);
    await command(inboxScript, 'add', '--kind', 'forgotten', '--project', 'Demo', '--report', report);
    await command(inboxScript, 'checkpoint', '--project', 'Demo', '--index', index);
    assert.match((await command(inboxScript, 'coverage', '--project', 'Demo')).output, /1 sessions audited, 0 clean/, 'a pending finding names it');

    const listed = JSON.parse((await command(inboxScript, 'list', '--project', 'Demo', '--json')).output);
    const finding = listed[0].items.find((item: { class: string }) => item.class === 'PARTIAL');
    await command(inboxScript, 'decide', '--project', 'Demo', '--ids', finding.id, '--decision', 'done');
    assert.match((await command(inboxScript, 'unaudited', '--project', 'Demo', '--index', index)).output, /1 of 1 sessions wait for an audit\./);
    assert.match((await command(inboxScript, 'coverage', '--project', 'Demo')).output, /1 sessions audited, 0 clean/, 'the audit never saw the repair');

    await command(inboxScript, 'checkpoint', '--project', 'Demo', '--index', index);
    assert.match((await command(inboxScript, 'unaudited', '--project', 'Demo', '--index', index)).output, /0 of 1 sessions wait for an audit\./);
    assert.match((await command(inboxScript, 'coverage', '--project', 'Demo')).output, /1 sessions audited, 1 clean/);
  });
});

test('the audit plan names the projects one run audits, most waiting sessions first, and the ones it leaves out', async () => {
  await withInbox(async ({ folder, command }) => {
    const sessions = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => ({ sessionId: `${prefix}${index}`, title: `Session ${index}`, endedAt: '2026-12-01T10:00:00Z', bytes: 1000, file: `${prefix}/${index}.md` }));
    const projects = [['Small', 1], ['Large', 3], ['Middle', 2], ['Audited', 2]].map(([project, count]) => ({ project, folder, sessions: sessions(String(project).toLowerCase(), Number(count)) }));
    const index = join(folder, 'index.json');
    await writeFile(index, JSON.stringify({ window: { start: '2026-11-29', end: '2026-12-05' }, projects }));
    await command(inboxScript, 'checkpoint', '--project', 'Audited', '--index', index);

    const plan = await command(inboxScript, 'unaudited', '--index', index, '--max-projects', '2');
    assert.equal(plan.exitCode, 0, plan.output);
    assert.deepEqual(plan.output.trim().split('\n'), [
      '3 of 4 projects have sessions that wait for an audit; this run audits 2.',
      'audit\tLarge\t3 of 3 sessions',
      'audit\tMiddle\t2 of 2 sessions',
      'left out\tSmall\t1 of 1 sessions',
    ]);

    const whole = await command(inboxScript, 'unaudited', '--index', index, '--json');
    const answer = JSON.parse(whole.output);
    assert.deepEqual(answer.audit.map((entry: { project: string }) => entry.project), ['Large', 'Middle', 'Small']);
    assert.deepEqual(answer.leftOut, []);
    assert.equal(answer.audited, 1);

    assert.equal((await command(inboxScript, 'unaudited', '--index', index, '--max-projects', '0')).exitCode, 2);
    assert.equal((await command(inboxScript, 'unaudited', '--index', index, '--project', 'Large', '--max-projects', '1')).exitCode, 2);
  });
});

test('an agent assesses pending findings with evidence, and a settled one returns with new evidence or on reopen', async () => {
  await withInbox(async ({ folder, command }) => {
    const report = join(folder, 'forgotten-work.md');
    await writeFile(report, FORGOTTEN_REPORT);
    await command(inboxScript, 'add', '--kind', 'forgotten', '--project', 'Demo', '--report', report);
    const [waiting, unbuilt, partial] = await listed(command);
    const assess = async (entries: unknown) => {
      const file = join(folder, 'assessments.json');
      await writeFile(file, JSON.stringify(entries));
      return command(inboxScript, 'assess', '--project', 'demo', '--from', file);
    };
    const settledEntry = { id: partial?.id, settle: 'built', why: 'The phone hides it too.', evidence: ['PhoneRail.svelte on main since 3 Dec'] };

    const claimed = await assess([settledEntry, { id: unbuilt?.id, settle: 'built', why: 'The reply says done.', evidence: [] }]);
    assert.equal(claimed.exitCode, 1);
    assert.match(claimed.output, /Entry 2, F-[0-9a-f]{6}: "evidence" holds no line\./);
    assert.equal((await listed(command)).length, 3, 'one refused entry records none');
    assert.match((await assess([{ id: unbuilt?.id, verdict: 'implement', effort: 'small', value: 0, why: 'w', evidence: ['e'] }])).output, /"value" is a whole number from 1 to 100/);

    await command(inboxScript, 'decide', '--project', 'demo', '--ids', waiting?.id ?? '', '--decision', 'approve');
    const assessed = await assess([
      settledEntry,
      { id: unbuilt?.id, verdict: 'implement', effort: 'small', value: 70, why: 'Asked twice.', evidence: ['"show the count"'], expected: { figure: '3 clicks', words: 'less', basis: 'estimate' } },
      { id: waiting?.id, settle: 'replaced', why: 'Gone.', evidence: ['removed'] },
    ]);
    assert.match(assessed.output, /Demo: 1 assessed, 1 settled; 1 already decided and left alone\./);
    assert.deepEqual((await listed(command, '--status', 'approved')).map((item) => item.id), [waiting?.id], 'the user\'s decision stands');
    assert.deepEqual((await listed(command)).map((item) => item.id), [unbuilt?.id]);

    await command(inboxScript, 'add', '--kind', 'forgotten', '--project', 'Demo', '--report', report);
    assert.deepEqual((await listed(command, '--status', 'settled')).map((item) => item.id), [partial?.id], 'the same evidence changes nothing');
    await writeFile(report, FORGOTTEN_REPORT.replace('still shows it', 'shows it again'));
    await command(inboxScript, 'add', '--kind', 'forgotten', '--project', 'Demo', '--report', report);
    assert.deepEqual((await listed(command)).map((item) => item.id), [unbuilt?.id, partial?.id], 'new evidence brings a settled finding back');

    await assess([settledEntry]);
    await command(inboxScript, 'decide', '--project', 'demo', '--ids', partial?.id ?? '', '--decision', 'reopen');
    const reopened = (await listed(command)).find((item) => item.id === partial?.id);
    assert.equal(reopened !== undefined && 'assessment' in reopened, false, 'a reopened finding is assessed anew');
  });
});

test('the findings to assess are listed for one part only, and a project in no known place for neither', async () => {
  await withInbox(async ({ folder, command }) => {
    const report = join(folder, 'retro.md');
    await writeFile(report, RETRO_REPORT);
    for (const name of ['personal/shop', 'work/billing']) await mkdir(join(folder, name), { recursive: true });
    for (const project of ['Shop', 'Billing', 'Nowhere', 'Portal']) await command(inboxScript, 'add', '--kind', 'retro', '--project', project, '--report', report);
    const index = join(folder, 'index.json');
    await writeFile(index, JSON.stringify({ window: { start: '2026-11-01', end: '2026-11-14' }, projects: [{ project: 'Portal', folder: join(folder, 'personal', 'portal'), sessions: [{ folder: join(folder, 'work', 'worktrees', 'portal') }] }] }));
    const places = { MPX_WORK: join(folder, 'work'), MPX_PROJECTS: join(folder, 'personal'), MPX_CLONED: join(folder, 'cloned') };
    const unassessed = async (...options: string[]) => JSON.parse((await exec(process.execPath, [inboxScript, 'unassessed', '--json', '--index', index, ...options], { env: { ...process.env, ...places, MPX_REVIEW_INBOX: join(folder, 'inbox') }, timeout: 30_000 })).stdout);

    const personal = await unassessed('--part', 'personal', '--max', '1');
    assert.deepEqual([personal.shown, personal.left, personal.otherPart, personal.unknownProjects], [1, 1, 4, ['Nowhere']]);
    assert.deepEqual(personal.projects.map((project: { project: string; folder: string }) => [project.project, project.folder]), [['Shop', join(folder, 'personal', 'shop')]]);
    assert.doesNotMatch(JSON.stringify(personal), /Billing|Portal/, 'a work project is only counted');

    const work = await unassessed('--part', 'work');
    assert.deepEqual(work.projects.map((project: { project: string }) => project.project).sort(), ['Billing', 'Portal'], 'a project with a session in a work worktree is work');
    assert.equal((await command(inboxScript, 'unassessed')).exitCode, 2, 'the part is always named');
  });
});

type Outcome = { judged: { state: string; figure: string | null; metric: string | null; before: string | null; after: string | null }; expected: unknown };

const RENDER_MEASURE = { metric: 'render time', unit: 's', better: 'lower', variation: 8, before: { value: 412, sample: 'median of 5 runs' }, after: { value: 369, sample: 'median of 5 runs' } };

test('an outcome shows a number only for what was measured before, and a change that did not help returns to be taken back', async () => {
  await withInbox(async ({ folder, command }) => {
    const reportFile = join(folder, 'retro.md');
    await writeFile(reportFile, RETRO_REPORT);
    await command(inboxScript, 'add', '--kind', 'retro', '--project', 'demo', '--report', reportFile);
    const list = async (): Promise<(Item & { outcome?: Outcome; assessment?: { why: string; verdict: string } })[]> => JSON.parse((await command(inboxScript, 'list', '--status', 'all', '--json')).output)[0].items;
    const [guard, port] = await list();
    const record = async (entry: Record<string, unknown>, project = 'demo') => {
      const file = join(folder, 'outcomes.json');
      await writeFile(file, JSON.stringify([{ did: 'Allowed it', checked: 'A second agent ran it', change: 'https://github.com/example/demo/pull/1', ...entry }]));
      return command(inboxScript, 'outcome', '--project', project, '--from', file);
    };
    const stored = async (id: string) => (await list()).find((item) => item.id === id);

    assert.match((await command(inboxScript, 'outcome', '--help')).output, /"sessionsWithSignature"/);
    assert.match((await record({ id: guard!.id, checked: '' })).output, /"checked" is missing/);
    assert.match((await record({ id: 'R-000000' })).output, /add its "title"/);

    assert.equal((await record({ id: guard!.id, measure: RENDER_MEASURE }, 'mpx')).exitCode, 0, 'a finding is found under its own project');
    const kept = await stored(guard!.id);
    assert.equal(kept?.status, 'done');
    assert.deepEqual(kept?.outcome?.judged, { state: 'kept', figure: '−10%', metric: 'render time', before: '412 s, median of 5 runs', after: '369 s, median of 5 runs' });

    await record({ id: port!.id, measure: { ...RENDER_MEASURE, before: null } });
    assert.deepEqual((await stored(port!.id))?.outcome?.judged, { state: 'delivered', figure: null, metric: null, before: null, after: null }, 'no state before, no number');

    await record({ id: port!.id, measure: { ...RENDER_MEASURE, after: { value: 406, sample: 'median of 5 runs' } } });
    const unhelpful = await stored(port!.id);
    assert.equal(unhelpful?.status, 'pending', 'a gain within the usual variation is no effect');
    assert.match(unhelpful?.assessment?.why ?? '', /did not help: 412 s, median of 5 runs before, 406 s/);
    await record({ id: port!.id, reverted: true, did: 'Took the hint out' });
    const reverted = await stored(port!.id);
    assert.equal(reverted?.status, 'done');
    assert.equal(reverted?.outcome?.judged.state, 'reverted');
    assert.equal(reverted?.outcome?.judged.figure, 'No effect');

    await record({ id: 'retro-abc', title: 'A failure only the brief named', measure: null });
    assert.equal((await stored('retro-abc'))?.status, 'done');
    await record({ id: 'retro-abc', left: 'It no longer happens' });
    assert.equal((await stored('retro-abc'))?.status, 'pending');
  });
});

test('a failure counts as ended only once enough sessions ran without it', async () => {
  const { chanceOfAtMost, judgeOutcome, recountWindows } = await import(pathToFileURL(resolve('content/skills/forgotten-work/scripts/outcome.mjs')).href);
  const outcome = (after: unknown, withSignature = 14) => ({
    changedAt: '2026-12-01', measure: { metric: 'sessions where the hook fails', signature: 'x', project: null, minimumSample: 10, before: { sessionsActive: 45, sessionsWithSignature: withSignature }, after },
  });
  const state = (after: unknown, today = '2026-12-12', withSignature?: number) => judgeOutcome(outcome(after, withSignature), today);

  assert.ok(Math.abs(chanceOfAtMost(2, 10, 0.5) - 56 / 1024) < 1e-12);
  assert.equal(chanceOfAtMost(10, 10, 1), 1);
  assert.deepEqual(state(null), { state: 'early', figure: null, metric: '0 of 10 sessions so far', before: '14 of 45 sessions', after: null });
  assert.equal(state({ sessionsActive: 9, sessionsWithSignature: 0 }).state, 'early');
  assert.equal(state({ sessionsActive: 12, sessionsWithSignature: 0 }, undefined, 2).state, 'early', 'a rare failure needs more sessions');
  assert.deepEqual(state({ sessionsActive: 12, sessionsWithSignature: 0 }), { state: 'kept', figure: '31 → 0', metric: 'sessions where the hook fails, per 100', before: '14 of 45 sessions', after: '0 of 12 sessions' });
  assert.equal(state({ sessionsActive: 20, sessionsWithSignature: 4 }).state, 'early', 'a little better may be chance');
  assert.equal(state({ sessionsActive: 20, sessionsWithSignature: 7 }).state, 'no-effect');
  assert.equal(state({ sessionsActive: 20, sessionsWithSignature: 4 }, '2026-12-29').figure, 'Not clear', 'four weeks without an answer close it');

  const early = { ...outcome(null), judged: { state: 'early' } };
  assert.deepEqual(recountWindows(early, '2026-12-10'), { before: { start: '2026-11-17', end: '2026-11-30' }, after: { start: '2026-12-02', end: '2026-12-10' } });
  assert.equal(recountWindows(early, '2026-12-01'), null);
  assert.equal(recountWindows({ ...early, countedThrough: '2026-12-10' }, '2026-12-10'), null);
  assert.deepEqual(recountWindows({ ...early, countedThrough: '2026-12-10' }, '2026-12-17'), { before: null, after: { start: '2026-12-02', end: '2026-12-17' } }, 'the baseline is counted once');
});
