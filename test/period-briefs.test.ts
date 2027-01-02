import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, normalize, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const weeklyScripts = resolve('content/skills/weekly-brief/scripts');
const monthlyScripts = resolve('content/skills/monthly-brief/scripts');
const idScript = resolve('content/skills/morning-brief/scripts/brief-id.mjs');
const headlessScript = resolve('content/skills/morning-brief/scripts/headless.mjs');
const inboxScript = resolve('content/skills/weekly-brief/scripts/review-inbox.mjs');
const REAL_APP_DIRECTORY = process.env.MPX_PROJECTS ? join(process.env.MPX_PROJECTS, 'alfred-control-center') : '';
const appSkip = !existsSync(join(REAL_APP_DIRECTORY, 'package.json')) && 'the alfred-control-center repository is not checked out';

type Fixture = { root: string; retained: string; projects: string; vault: string; validatorCalls: string };
type ScriptRun = { exitCode: number; stdout: string };

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2));
}

// The app's package scripts the skills run: the next window it prints, and a validator that records how it was called.
async function writeFakeApp(fixture: Fixture, nextWindow: unknown): Promise<void> {
  const app = join(fixture.projects, 'alfred-control-center');
  await writeJson(join(app, 'package.json'), { name: 'fake-app', private: true, scripts: { 'brief:next-window': 'node next-window.mjs', 'brief:validate': 'node validate.mjs' } });
  await writeFile(join(app, 'next-window.mjs'), `console.log(${JSON.stringify(JSON.stringify(nextWindow))});\n`);
  await writeFile(join(app, 'validate.mjs'), `import { appendFileSync, readFileSync } from 'node:fs';\nJSON.parse(readFileSync(process.argv[4], 'utf8'));\nappendFileSync(${JSON.stringify(fixture.validatorCalls)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nconsole.log('Valid: every chapter can be shown.');\n`);
}

async function withFixture<Result>(use: (fixture: Fixture) => Promise<Result>): Promise<Result> {
  const root = await mkdtemp(join(tmpdir(), 'mpx-period-brief-'));
  const fixture = { root, retained: join(root, 'work'), projects: join(root, 'projects'), vault: join(root, 'vault'), validatorCalls: join(root, 'validator-calls.log') };
  try {
    return await use(fixture);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// A port nothing listens on, so the core is unreachable.
async function closedPort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const { port } = server.address() as AddressInfo;
  await new Promise((closed) => server.close(closed));
  return String(port);
}

async function runScript(fixture: Fixture, script: string, scriptArguments: string[] = [], environment: Record<string, string> = {}): Promise<ScriptRun> {
  const env = { ...process.env, MPX_AI_RETAINED: fixture.retained, MPX_PROJECTS: fixture.projects, MPX_OBSIDIAN_VAULT: fixture.vault, ALFRED_PORT: await closedPort(), ...environment };
  try {
    const { stdout } = await exec(process.execPath, [script, ...scriptArguments], { env, timeout: 150_000 });
    return { exitCode: 0, stdout };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { exitCode: failure.code ?? -1, stdout: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

async function withCore<Result>(answers: Record<string, unknown>, use: (port: string) => Promise<Result>): Promise<Result> {
  const server: Server = createServer((request, response) => {
    const answer = answers[request.url ?? ''];
    response.writeHead(answer === undefined ? 404 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answer ?? { error: 'Not found.' }));
  });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  try {
    return await use(String((server.address() as AddressInfo).port));
  } finally {
    await new Promise((closed) => server.close(closed));
  }
}

async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function validatorCalls(fixture: Fixture): Promise<string[][]> {
  return (await readFile(fixture.validatorCalls, 'utf8')).trim().split('\n').map((line) => {
    const callArguments: string[] = JSON.parse(line);
    // pnpm can repeat Windows path separators; the validator must still read the same document.
    return callArguments.map((argument, index) => index === 2 ? normalize(argument) : argument);
  });
}

test('the monthly start keeps the month and window the app names in the month folder', async () => {
  await withFixture(async (fixture) => {
    await writeFakeApp(fixture, { period: '2026-11', window: { start: '2026-11-01', end: '2026-11-30' } });
    const { exitCode, stdout } = await runScript(fixture, join(monthlyScripts, 'start.mjs'));
    assert.equal(exitCode, 0, stdout);
    const run = JSON.parse(stdout);
    const monthDirectory = join(fixture.retained, 'monthly-brief', '2026-11');
    assert.equal(run.periodDirectory, monthDirectory);
    assert.deepEqual(run.window, { start: '2026-11-01', end: '2026-11-30' });
    assert.deepEqual(run.calendarDays, []);
    assert.deepEqual(await readJson(join(monthDirectory, 'start.json')), run);
  });
});

test('a start without a window from the app fails with the reason', async () => {
  await withFixture(async (fixture) => {
    await writeFakeApp(fixture, { error: 'no brief yet' });
    const { exitCode, stdout } = await runScript(fixture, join(weeklyScripts, 'start.mjs'));
    assert.equal(exitCode, 1);
    assert.match(stdout, /brief:next-window printed no period and window/);
    assert.equal((await runScript(fixture, join(weeklyScripts, 'start.mjs'), ['--day', 'friday'])).exitCode, 1, 'a day is YYYY-MM-DD');
  });
});

test('the monthly document is valid without narration while the core is unreachable, and says so', async () => {
  await withFixture(async (fixture) => {
    await writeFakeApp(fixture, { period: '2026-11', window: { start: '2026-11-01', end: '2026-11-30' } });
    const monthDirectory = JSON.parse((await runScript(fixture, join(monthlyScripts, 'start.mjs'))).stdout).periodDirectory;
    const { exitCode, stdout } = await runScript(fixture, join(monthlyScripts, 'monthly-brief.mjs'), [monthDirectory]);
    assert.equal(exitCode, 0, stdout);
    const documentPath = join(monthDirectory, 'monthly-brief.json');
    const document = await readJson(documentPath);
    assert.equal(document.kind, 'monthly');
    assert.equal(document.period, '2026-11');
    assert.deepEqual(document.window, { start: '2026-11-01', end: '2026-11-30' });
    assert.deepEqual(document.chapters, { health: { narration: [] }, media: { narration: [] }, projects: { narration: [] } });
    assert.equal(document.sources[0].status, 'not-read');
    assert.match(document.sources[0].reason, /did not answer: ECONNREFUSED/);
    assert.match(stdout, /month: not read/);
    assert.match(stdout, /Summary: the document is valid\.\n?$/);
    assert.deepEqual((await validatorCalls(fixture)).at(-1), ['--kind', 'monthly', documentPath]);
  });
});

test('the monthly document reads what the core serves for the month and keeps two sentences of narration a chapter', async () => {
  await withFixture(async (fixture) => {
    await writeFakeApp(fixture, { period: '2026-11', window: { start: '2026-11-01', end: '2026-11-30' } });
    const monthDirectory = JSON.parse((await runScript(fixture, join(monthlyScripts, 'start.mjs'))).stdout).periodDirectory;
    await writeJson(join(monthDirectory, 'monthly-brief.judgement.json'), {
      narration: {
        media: [{ text: 'Six films this month.', targets: [] }],
        projects: [
          { text: 'The briefs led the month.', targets: ['alfred-control-center'] },
          { text: 'Prejemesi was quiet.', targets: [] },
          { text: 'Nothing else moved.', targets: [] },
        ],
      },
    });
    const answers = { '/api/monthly-brief/2026-11': { available: true, media: [{ title: 'Film' }], health: [] }, '/api/monthly-brief/2026-11/projects': { available: true, chapter: { projects: [] } } };
    const { exitCode, stdout } = await withCore(answers, (port) => runScript(fixture, join(monthlyScripts, 'monthly-brief.mjs'), [monthDirectory], { ALFRED_PORT: port }));
    assert.equal(exitCode, 0, stdout);
    const served = await readJson(join(monthDirectory, 'sources', 'served.json'));
    assert.deepEqual(served.chapters.month, { status: 'read', answer: answers['/api/monthly-brief/2026-11'] });
    assert.equal(served.chapters.projects.status, 'read');
    const document = await readJson(join(monthDirectory, 'monthly-brief.json'));
    assert.deepEqual(document.sources, [{ name: 'Alfred control center', status: 'read', reason: null }]);
    assert.deepEqual(document.chapters.media.narration, [{ text: 'Six films this month.', targets: [] }]);
    assert.equal(document.chapters.projects.narration.length, 2);
    assert.match(stdout, /projects narration has 3 sentences; kept the first two, cut "Nothing else moved\."/);
    assert.match(stdout, /Summary: the document is valid\.\n?$/);
  });
});

test('monthly-brief.mjs explains its usage', async () => {
  await withFixture(async (fixture) => {
    const { exitCode, stdout } = await runScript(fixture, join(monthlyScripts, 'monthly-brief.mjs'), ['relative']);
    assert.equal(exitCode, 1);
    assert.match(stdout, /Usage: monthly-brief\.mjs <absolute month directory>/);
  });
});

async function startWeek(fixture: Fixture): Promise<string> {
  await writeFakeApp(fixture, { period: '2026-W48', window: { start: '2026-11-21', end: '2026-11-27' } });
  const { exitCode, stdout } = await runScript(fixture, join(weeklyScripts, 'start.mjs'), ['--day', '2026-11-27']);
  assert.equal(exitCode, 0, stdout);
  return JSON.parse(stdout).periodDirectory;
}

const shiftDay = (day: string, count: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + count * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

function calendarSource(calendars: unknown[], events: unknown[]) {
  return { status: 'ok', data: { account: 'me@example.com', calendars, events } };
}

async function idOf(kind: string, ...referenceParts: string[]): Promise<string> {
  return (await exec(process.execPath, [idScript, kind, ...referenceParts], { timeout: 20_000 })).stdout.trim();
}

test('the weekly start names next week: the seven days after the window', async () => {
  await withFixture(async (fixture) => {
    const weekDirectory = await startWeek(fixture);
    assert.equal(weekDirectory, join(fixture.retained, 'weekly-brief', '2026-W48'));
    const run = await readJson(join(weekDirectory, 'start.json'));
    assert.deepEqual(run.calendarDays, ['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']);
  });
});

test('the weekly look-back window is one week until an earlier weekly brief exists, then the window', async () => {
  await withFixture(async (fixture) => {
    const firstRun = await readJson(join(await startWeek(fixture), 'start.json'));
    assert.deepEqual(firstRun.lookBackWindow, { start: shiftDay(firstRun.window.end, -6), end: firstRun.window.end });

    await writeJson(join(fixture.retained, 'weekly-brief', '2026-W47', 'weekly-brief.json'), { kind: 'weekly' });
    assert.equal((await runScript(fixture, join(weeklyScripts, 'start.mjs'), ['--done', firstRun.periodDirectory])).exitCode, 0);
    const laterRun = await readJson(join(await startWeek(fixture), 'start.json'));
    assert.deepEqual(laterRun.lookBackWindow, laterRun.window, 'the window starts on the earlier brief\'s last day, so no day before it is needed');
  });
});

test('one weekly run at a time: a second start is refused until the first is done or abandoned', async () => {
  await withFixture(async (fixture) => {
    const start = join(weeklyScripts, 'start.mjs');
    const weekDirectory = await startWeek(fixture);
    const firstRun = await readJson(join(weekDirectory, 'start.json'));

    const second = await runScript(fixture, start, ['--day', '2026-11-27']);
    assert.equal(second.exitCode, 3);
    assert.match(second.stdout, /A weekly brief run for 2026-W48 started at \S+ and has not finished; nothing started\./);
    assert.deepEqual(await readJson(join(weekDirectory, 'start.json')), firstRun, 'the refused start leaves the run as it was');

    const done = await runScript(fixture, start, ['--done', weekDirectory]);
    assert.equal(done.exitCode, 0, done.stdout);
    assert.deepEqual({ ...JSON.parse(done.stdout), finishedAt: undefined }, { ...firstRun, finishedAt: undefined });
    assert.ok(JSON.parse(done.stdout).finishedAt);
    const afterDone = await readJson(join(await startWeek(fixture), 'start.json'));
    assert.equal(afterDone.finishedAt, undefined, 'a new run is under way again');

    await writeJson(join(weekDirectory, 'start.json'), { ...afterDone, startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString() });
    await startWeek(fixture);

    assert.equal((await runScript(fixture, start, ['--done', 'relative'])).exitCode, 1, 'the week directory is absolute');
    assert.equal((await runScript(fixture, join(monthlyScripts, 'start.mjs'))).exitCode, 0);
    assert.equal((await runScript(fixture, join(monthlyScripts, 'start.mjs'))).exitCode, 0, 'the monthly brief has no such guard');
  });
});

test('the weekly schedule is skipped while a run is under way and on the day a run wrote its document', async () => {
  await withFixture(async (fixture) => {
    const precheck = join(weeklyScripts, 'precheck.mjs');
    const start = join(weeklyScripts, 'start.mjs');
    assert.equal((await runScript(fixture, precheck)).exitCode, 0, 'no run yet');

    const weekDirectory = await startWeek(fixture);
    const underWay = await runScript(fixture, precheck);
    assert.equal(underWay.exitCode, 1);
    assert.match(underWay.stdout, /No scheduled run: the weekly brief run for 2026-W48 started at \S+ has not finished\./);

    assert.equal((await runScript(fixture, start, ['--done', weekDirectory])).exitCode, 0);
    await writeJson(join(weekDirectory, 'weekly-brief.json'), { kind: 'weekly' });
    assert.equal((await runScript(fixture, precheck)).exitCode, 0, 'a document of an earlier day does not hold the schedule');

    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const finished = await readJson(join(weekDirectory, 'start.json'));
    await writeJson(join(weekDirectory, 'start.json'), { ...finished, window: { start: shiftDay(today, -6), end: today } });
    const generatedToday = await runScript(fixture, precheck);
    assert.equal(generatedToday.exitCode, 1);
    assert.match(generatedToday.stdout, /No scheduled run: the weekly brief for 2026-W48 was already generated today\./);

    await rm(join(weekDirectory, 'weekly-brief.json'));
    assert.equal((await runScript(fixture, precheck)).exitCode, 0, 'a run that wrote no document is tried again');
  });
});

test('a headless session reports to no Orca pane and carries no paid API credential', async () => {
  const { headlessEnvironment } = await import(pathToFileURL(headlessScript).href);
  assert.deepEqual(
    headlessEnvironment({ PATH: '/bin', MPX_AI_RETAINED: '/retained', ORCA_PANE_KEY: 'pane', ANTHROPIC_API_KEY: 'key', ANTHROPIC_AUTH_TOKEN: 'token' }),
    { PATH: '/bin', MPX_AI_RETAINED: '/retained' },
  );
});

test('the weekly document writes next week\'s calendar, the judged changes the core counts and the judged retro findings', async () => {
  await withFixture(async (fixture) => {
    const weekDirectory = await startWeek(fixture);
    await writeJson(join(weekDirectory, 'sources', 'personal.json'), calendarSource(
      [{ id: 'me@example.com', access: 'owner', primary: true }, { id: 'partner@example.com', access: 'reader' }],
      [
        { id: 'park', calendarId: 'me@example.com', day: '2026-11-28', start: '09:00', end: '10:00', title: 'Park run', place: 'Stromovka' },
        { id: 'brunch', calendarId: 'partner@example.com', day: '2026-11-29', start: '10:00', end: '11:30', title: 'Family brunch' },
        { id: 'past', calendarId: 'me@example.com', day: '2026-11-27', start: '09:00', end: '10:00', title: 'In the window' },
      ],
    ));
    await writeJson(join(weekDirectory, 'sources', 'work.json'), { status: 'unavailable', reason: 'work gatherer: timed out after 8 minutes' });
    await writeJson(join(weekDirectory, 'sources', 'retro-signals.json'), { sessions: [] });
    await writeJson(join(weekDirectory, 'sources', 'agreed-points', 'index.json'), { projects: [] });
    await mkdir(join(fixture.vault, '_Projekty', 'mpx'), { recursive: true });
    await writeFile(join(fixture.vault, '_Projekty', 'mpx', 'mpx.md'), '# mpx\n\n## Tasks\n- [ ] an existing task\n');
    const guardSignature = 'bash-guard-blocked:arithmetic';
    await writeJson(join(weekDirectory, 'weekly-brief.judgement.json'), {
      calendars: { 'partner@example.com': 'wife' },
      calendarNames: { wife: 'Lucie' },
      changes: {
        'skill:commit': { overview: 'stages by path, never everything', summary: ['Never runs git add -A'] },
        'skill:gone': { overview: 'not this week', summary: [] },
      },
      retro: [
        {
          signature: guardSignature, title: 'A hook blocked shell arithmetic in four sessions', because: 'Allow arithmetic in the Bash guard', minutesLost: 40,
          file: 'content/hooks/bash-guard.md', logTail: ['blocked count=$((count + 1))'],
          fix: { projectName: 'mpx', prompt: 'Let the Bash guard allow shell arithmetic.' },
          task: { title: 'Allow arithmetic in the Bash guard', destination: { notePath: '_Projekty/mpx/mpx.md', heading: 'Tasks' }, priority: 3 },
        },
        {
          signature: 'playwright-timeout', title: 'Playwright waits hit the default', minutesLost: 0,
          task: { title: 'Wait for the grid', destination: { notePath: '_Projekty/mpx/mpx.md', heading: 'Backlog' } },
        },
        { signature: guardSignature, title: 'The same failure again' },
      ],
      narration: { agents: [{ text: 'A blocked shell pattern cost the most time.', targets: ['unknown-target'] }] },
    });
    const changeRows = [
      { id: 'skill:commit', kind: 'skill', name: 'commit', state: 'changed', linesAdded: 3, linesRemoved: 1, files: [], overview: null, summary: [] },
      { id: 'default-context', kind: 'default-context', name: 'Default context', state: 'changed', linesAdded: 2, linesRemoved: 0, files: [], overview: null, summary: [] },
    ];
    const answers = { '/api/weekly-brief/2026-W48/agent-changes': { available: true, chapter: { changes: changeRows } } };
    const { exitCode, stdout } = await withCore(answers, (port) => runScript(fixture, join(weeklyScripts, 'weekly-brief.mjs'), [weekDirectory], { ALFRED_PORT: port }));
    assert.equal(exitCode, 0, stdout);
    const documentPath = join(weekDirectory, 'weekly-brief.json');
    const document = await readJson(documentPath);
    assert.equal(document.kind, 'weekly');
    assert.equal(document.period, '2026-W48');
    assert.deepEqual(document.sources.map((source: { name: string; status: string }) => [source.name, source.status]), [
      ['Personal calendar', 'read'], ['Work calendar', 'not-read'], ['Agent changes', 'read'], ['Agent transcripts', 'read'], ['Agreed points', 'read'], ['Work projects', 'not-read'], ['Review inbox', 'read'],
    ]);

    const calendar = document.chapters.calendar;
    assert.deepEqual(calendar.calendars, [{ id: 'personal', name: 'Personal' }, { id: 'wife', name: 'Lucie' }]);
    assert.equal(calendar.days.length, 7);
    assert.deepEqual(calendar.days[0], { date: '2026-11-28', allDay: [], events: [{ start: '09:00', end: '10:00', title: 'Park run', calendar: 'personal', place: 'Stromovka', link: null }] });
    assert.equal(calendar.days[1].events[0].calendar, 'wife');

    const agents = document.chapters.agents;
    assert.deepEqual(agents.changes, [{ id: 'skill:commit', overview: 'stages by path, never everything', summary: ['Never runs git add -A'] }]);
    assert.match(stdout, /summarises changes the core does not count this week: skill:gone; left out/);
    assert.match(stdout, /Changes without a summary[^\n]*\n {2}default-context {2}Default context, changed, \+2 -0/);

    const [guard, playwright] = agents.retro;
    assert.equal(agents.retro.length, 2);
    assert.deepEqual([agents.unfinished, agents.forgotten], [[], []], 'an empty inbox leaves its lists empty');
    assert.equal(guard.id, await idOf('retro', guardSignature), 'a finding is named by its signature, so a rebuild keeps its decisions');
    assert.deepEqual(guard.options, [
      { kind: 'action', label: 'Run the fix', icon: 'play', execution: { kind: 'session', projectName: 'mpx', prompt: 'Let the Bash guard allow shell arithmetic.' } },
      { kind: 'task', title: 'Allow arithmetic in the Bash guard', destination: { notePath: '_Projekty/mpx/mpx.md', heading: 'Tasks' }, priority: 3 },
      { kind: 'seen' },
    ]);
    assert.equal(guard.short, 'Allow arithmetic in the Bash guard');
    assert.equal(guard.minutesLost, 40);
    assert.deepEqual(playwright.options, [{ kind: 'seen' }]);
    assert.equal(playwright.minutesLost, null);
    assert.match(stdout, /_Projekty\/mpx\/mpx\.md has no heading "Backlog"; the task is left out/);
    assert.match(stdout, /"The same failure again" repeats the signature/);
    assert.match(stdout, /agents narration targets nothing on the page: unknown-target/);
    assert.match(stdout, /Summary: 1 change without a summary; the document is valid\.\n?$/);
    assert.deepEqual((await validatorCalls(fixture)).at(-1), ['--kind', 'weekly', documentPath]);
  });
});

const INBOX_RETRO_REPORT = `# Retro: shop

### Fix the tool: the guard blocks cleanup, in 3 sessions
- Evidence: Cart polish (11111111), 11-24: blocked
- Cost: ten minutes each
- Owner: mpx
- Change: allow cleanup under the scratch folder
- Recommended: yes
- Verify: the cleanup runs

### Pointer: agents hunt for the port, in 2 sessions
- Evidence: Cart polish (11111111), 11-25
- Owner: shop
- Change: name the port in the instructions
- Recommended: no, the cost is seconds
`;

const INBOX_FORGOTTEN_REPORT = `# Forgotten work: shop

### UNBUILT: Undo in the cart
- Session: Cart polish (11111111, personal), 2026-11-24
- Agreed: "add undo to the cart too"
- Why it looks unbuilt: no undo handler on the default branch

### WAITING: Which colour the badge has
- Session: Cart polish (11111111, personal), 2026-11-25
- Agreed: "1. Colour" (A. red; B. grey). No answer.

### PARTIAL: The badge hides at zero
- Session: Zero state (aaaaaaaa, personal), 2026-11-26
- Agreed: "hide it at zero"
- Missing part: the phone layout
`;

const INBOX_UNFINISHED_REPORT = `# Unfinished work: shop

### UNBUILT: Ship the coupon field
- Session: Coupons (bbbbbbbb, work), 2026-11-20
- Agreed: "ship it this week"
- Evidence: the branch has no pull request
- Resume: \`ccw --resume bbbbbbbb\`
`;

async function addToInbox(fixture: Fixture, kind: string, report: string): Promise<void> {
  const reportFile = join(fixture.root, `${kind}.md`);
  await writeFile(reportFile, report);
  const added = await runScript(fixture, inboxScript, ['add', '--kind', kind, '--project', 'shop', '--report', reportFile]);
  assert.equal(added.exitCode, 0, added.stdout);
}

type InboxFinding = { id: string; title: string };

async function pendingFindings(fixture: Fixture): Promise<InboxFinding[]> {
  return JSON.parse((await runScript(fixture, inboxScript, ['list', '--json'])).stdout)[0].items;
}

async function assess(fixture: Fixture, entries: unknown[]): Promise<void> {
  const file = join(fixture.root, 'assessments.json');
  await writeJson(file, entries);
  const assessed = await runScript(fixture, inboxScript, ['assess', '--project', 'shop', '--from', file]);
  assert.equal(assessed.exitCode, 0, assessed.stdout);
}

const implement = (id: string, value: number, more: Record<string, unknown> = {}) => ({ id, verdict: 'implement', effort: 'small', value, why: 'It was asked for twice.', evidence: ['"add undo to the cart too"'], ...more });

test('the weekly document lists the assessed findings by kind and records what an earlier brief decided', async () => {
  await withFixture(async (fixture) => {
    const weekDirectory = await startWeek(fixture);
    await addToInbox(fixture, 'retro', INBOX_RETRO_REPORT);
    await addToInbox(fixture, 'forgotten', INBOX_FORGOTTEN_REPORT);
    await addToInbox(fixture, 'unfinished', INBOX_UNFINISHED_REPORT);
    const pending = await pendingFindings(fixture);
    await assess(fixture, pending.map(({ id, title }) => implement(id, title === 'Undo in the cart' ? 40 : 60)));
    const inboxId = (title: string) => pending.find((finding) => finding.title === title)?.id ?? '';
    const itemId = (kind: string, title: string) => idOf(kind, 'shop', inboxId(title));
    const settled = { processedState: 'done' };

    await writeJson(join(fixture.retained, 'weekly-brief', '2026-W47', 'weekly-brief.json'), { kind: 'weekly' });
    await writeJson(join(weekDirectory, 'weekly-brief.judgement.json'), {});
    const answers = {
      '/api/weekly-brief/2026-W47/decisions': {
        decisions: [
          { itemId: await itemId('forgotten', 'The badge hides at zero'), choice: { kind: 'seen' }, ...settled },
          { itemId: await itemId('forgotten', 'Undo in the cart'), choice: { kind: 'action' }, processedState: 'not-processed' },
          { itemId: await itemId('retro', 'agents hunt for the port, in 2 sessions'), choice: { kind: 'task' }, ...settled },
          { itemId: 'mail-0123456789ab', choice: { kind: 'seen' }, ...settled },
        ],
      },
    };
    const { exitCode, stdout } = await withCore(answers, (port) => runScript(fixture, join(weeklyScripts, 'weekly-brief.mjs'), [weekDirectory], { ALFRED_PORT: port }));
    assert.equal(exitCode, 0, stdout);
    const agents = (await readJson(join(weekDirectory, 'weekly-brief.json'))).chapters.agents;

    assert.deepEqual(agents.forgotten.map((finding: { title: string }) => finding.title), ['Which colour the badge has', 'Undo in the cart'], 'the most valuable first; a decision not yet processed leaves its finding');
    const undo = agents.forgotten[1];
    assert.equal(undo.id, await itemId('forgotten', 'Undo in the cart'), 'a finding keeps its id across rebuilds');
    assert.equal(undo.because, 'It was asked for twice.');
    assert.deepEqual(undo.logTail, ['"add undo to the cart too"']);
    assert.deepEqual([undo.project, undo.inboxId, undo.assessment], ['shop', inboxId('Undo in the cart'), { verdict: 'implement', effort: 'small', expected: null, asks: null }]);
    assert.deepEqual(undo.options.map((option: { kind: string }) => option.kind), ['action', 'seen']);
    assert.equal(undo.options[0].execution.projectName, 'shop');
    assert.ok(undo.options[0].execution.prompt.startsWith(`Build what was agreed and never delivered (review inbox ${inboxId('Undo in the cart')}): Undo in the cart.\nSession: Cart polish`), undo.options[0].execution.prompt);

    assert.ok(agents.unfinished[0].options[0].execution.prompt.startsWith('Finish what was agreed and left unfinished (review inbox U-'));

    assert.equal(agents.retro.length, 1);
    assert.equal(agents.retro[0].options[0].execution.projectName, 'mpx', 'the owner repairs a retro finding');
    assert.equal('recommended' in agents.retro[0], false);

    assert.match(stdout, /Review inbox: 1 retro shown, 0 later, 0 not assessed, 0 settled; 1 unfinished shown, 0 later, 0 not assessed, 0 settled; 2 forgotten shown, 0 later, 0 not assessed, 0 settled; 2 decided in earlier briefs recorded/);
    const decided = (await runScript(fixture, inboxScript, ['list', '--status', 'all'])).stdout;
    assert.match(decided, /The badge hides at zero \(first seen [^)]*, dismissed: seen in the weekly brief 2026-W47\)/);
    assert.match(decided, /agents hunt for the port, in 2 sessions \(first seen [^)]*, approved: task in the weekly brief 2026-W47\)/);
  });
});

test('a finding handed to one session with others leaves the list as approved', async () => {
  await withFixture(async (fixture) => {
    const weekDirectory = await startWeek(fixture);
    await addToInbox(fixture, 'unfinished', INBOX_UNFINISHED_REPORT);
    const [finding] = await pendingFindings(fixture);
    await assess(fixture, [implement(finding?.id ?? '', 60)]);
    await writeJson(join(fixture.retained, 'weekly-brief', '2026-W47', 'weekly-brief.json'), { kind: 'weekly' });
    await writeJson(join(weekDirectory, 'weekly-brief.judgement.json'), {});
    const decision = { itemId: await idOf('unfinished', 'shop', finding?.id ?? ''), choice: { kind: 'implement', launcher: 'cc', model: null }, processedState: 'handed-over' };
    const { exitCode, stdout } = await withCore({ '/api/weekly-brief/2026-W47/decisions': { decisions: [decision] } }, (port) =>
      runScript(fixture, join(weeklyScripts, 'weekly-brief.mjs'), [weekDirectory], { ALFRED_PORT: port }));
    assert.equal(exitCode, 0, stdout);
    assert.deepEqual((await readJson(join(weekDirectory, 'weekly-brief.json'))).chapters.agents.unfinished, []);
    assert.match((await runScript(fixture, inboxScript, ['list', '--status', 'all'])).stdout, /approved: implement in the weekly brief 2026-W47/);
  });
});

test('accept all is kept from a retro finding that asks for the user\'s yes or whose verdict is not to implement', async () => {
  await withFixture(async (fixture) => {
    const weekDirectory = await startWeek(fixture);
    await addToInbox(fixture, 'retro', INBOX_RETRO_REPORT);
    await writeJson(join(weekDirectory, 'weekly-brief.judgement.json'), { retro: [{ signature: 'judged', title: 'judged failed', verdict: 'drop', effort: 'small', value: 90 }, { signature: 'plain', title: 'plain failed' }] });
    const [first, second] = await pendingFindings(fixture);
    await assess(fixture, [implement(first?.id ?? '', 80), implement(second?.id ?? '', 70, { asks: 'It loosens a guard.' })]);
    const { exitCode, stdout } = await runScript(fixture, join(weeklyScripts, 'weekly-brief.mjs'), [weekDirectory]);
    assert.equal(exitCode, 0, stdout);
    const { retro } = (await readJson(join(weekDirectory, 'weekly-brief.json'))).chapters.agents;
    assert.deepEqual(retro.map((finding: { recommended?: boolean }) => finding.recommended), [false, undefined, false, undefined]);
  });
});

test('at most twenty findings are shown, the most valuable of all lists, and the rest are counted and kept', async () => {
  await withFixture(async (fixture) => {
    const weekDirectory = await startWeek(fixture);
    const report = (word: string, count: number) => Array.from({ length: count }, (_, index) => `### UNBUILT: ${word} ${index}\n- Agreed: "${word} ${index}"\n`).join('\n');
    await addToInbox(fixture, 'forgotten', report('Forgotten', 16));
    await addToInbox(fixture, 'unfinished', report('Unfinished', 9));
    await writeJson(join(weekDirectory, 'weekly-brief.judgement.json'), { retro: [{ signature: 'repeated', title: 'repeated failed' }] });
    const pending = await pendingFindings(fixture);
    const numberOf = ({ title }: InboxFinding) => Number(title.split(' ')[1]);
    await assess(fixture, pending.filter((finding) => finding.title !== 'Forgotten 15').map((finding) => {
      if (finding.title === 'Forgotten 14') return { id: finding.id, settle: 'built', why: 'It is on main.', evidence: ['merged on 20 Nov'] };
      if (finding.title === 'Unfinished 8') return implement(finding.id, 10);
      return implement(finding.id, finding.title.startsWith('Forgotten') ? 90 - numberOf(finding) : 60 - numberOf(finding));
    }));

    const { exitCode, stdout } = await runScript(fixture, join(weeklyScripts, 'weekly-brief.mjs'), [weekDirectory]);
    assert.equal(exitCode, 0, stdout);
    const { retro, unfinished, forgotten, evaluation } = (await readJson(join(weekDirectory, 'weekly-brief.json'))).chapters.agents;
    assert.deepEqual([retro.length, unfinished.length, forgotten.length], [0, 6, 14], 'twenty together, the judged failure of middle value among those left');
    assert.equal(forgotten[0].title, 'Forgotten 0');
    assert.deepEqual(evaluation, {
      retro: { waiting: 0, settled: [], later: 1 },
      unfinished: { waiting: 0, settled: [], later: 3 },
      forgotten: { waiting: 1, settled: [{ reason: 'built', count: 1 }], later: 0 },
    });
    assert.equal((await pendingFindings(fixture)).length, 24, 'nothing left out is lost');
  });
});

// An app whose signature count answers from `counts`, by the signature the script asks for, before and after 15 November.
async function writeCountingApp(fixture: Fixture, counts: Record<string, unknown>): Promise<void> {
  const app = join(fixture.projects, 'alfred-control-center');
  const manifest = await readJson(join(app, 'package.json'));
  await writeJson(join(app, 'package.json'), { ...manifest, scripts: { ...manifest.scripts, 'brief:retro-signals': 'node count.mjs' } });
  await writeFile(join(app, 'count.mjs'), `import { readFileSync, writeFileSync } from 'node:fs';
const option = (name) => process.argv[process.argv.indexOf(name) + 1];
const windows = ${JSON.stringify(counts)}[readFileSync(option('--signature-file'), 'utf8')];
const count = option('--end') < '2026-11-15' ? windows?.before : windows?.after;
if (count === 'no session') console.error('Unknown project "shop". Projects with sessions in the window: none.');
if (!count || count === 'no session') process.exit(2);
writeFileSync(option('--out'), JSON.stringify({ window: { start: option('--start'), end: option('--end') }, ...count }));
`);
}

const builtFinding = (id: string, signature: string, judgedAt: string) => ({
  id, kind: 'retro', class: 'Fix the tool', title: `${signature} failed`, fields: { Owner: 'mpx' }, sessionIds: [], recommended: true, firstSeen: '2026-11-01', lastSeen: '2026-11-01', reports: [],
  status: 'done', decision: { decision: 'done', at: judgedAt, by: 'agent' },
  outcome: {
    did: `Fixed ${signature}`, checked: 'A second agent ran it', change: 'https://github.com/example/mpx/pull/7', changedAt: '2026-11-15', expected: null, recordedAt: judgedAt, judgedAt,
    measure: { metric: 'sessions where it fails', signature, project: null, minimumSample: 10, before: { sessionsActive: 40, sessionsWithSignature: 20 }, after: null },
    judged: { state: 'early', figure: null, metric: '0 of 10 sessions so far', before: '20 of 40 sessions', after: null },
  },
});

test('what agents built is counted again: an ended failure is kept, one that goes on returns to be taken back', async () => {
  await withFixture(async (fixture) => {
    const weekDirectory = await startWeek(fixture);
    const baseline = { sessionsActive: 40, sessionsWithSignature: 20 };
    await writeCountingApp(fixture, {
      ended: { before: baseline, after: { sessionsActive: 20, sessionsWithSignature: 0 } }, lasting: { before: baseline, after: { sessionsActive: 20, sessionsWithSignature: 12 } },
      idle: { before: baseline, after: 'no session' }, mistyped: { before: { sessionsActive: 40, sessionsWithSignature: 0 }, after: { sessionsActive: 20, sessionsWithSignature: 0 } },
    });
    const before = '2026-11-16T08:00:00.000Z';
    const old = builtFinding('R-00000d', 'old', before);
    await writeJson(join(fixture.retained, 'review-inbox', 'shop.json'), {
      project: 'shop', folder: join(fixture.projects, 'shop'),
      items: [builtFinding('R-00000a', 'ended', before), builtFinding('R-00000b', 'lasting', before), builtFinding('R-00000c', 'uncounted', before), builtFinding('R-00000e', 'idle', before), builtFinding('R-00000f', 'mistyped', before), { ...old, outcome: { ...old.outcome, judged: { ...old.outcome.judged, state: 'kept' } } }],
    });
    await writeJson(join(weekDirectory, 'weekly-brief.judgement.json'), {});
    // The decision that built the failing change must not approve taking it back.
    await writeJson(join(fixture.retained, 'weekly-brief', '2026-W47', 'weekly-brief.json'), { kind: 'weekly' });
    const decision = { itemId: await idOf('retro', 'shop', 'R-00000b'), choice: { kind: 'implement' }, processedState: 'handed-over', updatedAt: before };
    const environment = { MPX_WORK: join(fixture.root, 'work-projects') };
    const { exitCode, stdout } = await withCore({ '/api/weekly-brief/2026-W47/decisions': { decisions: [decision] } }, (port) =>
      runScript(fixture, join(weeklyScripts, 'weekly-brief.mjs'), [weekDirectory], { ...environment, ALFRED_PORT: port }));
    assert.equal(exitCode, 0, stdout);

    const { results, retro } = (await readJson(join(weekDirectory, 'weekly-brief.json'))).chapters.agents;
    assert.deepEqual(results.map(({ title, state, figure, after }: Record<string, unknown>) => [title, state, figure, after]), [
      ['ended failed', 'kept', '50 → 0', '0 of 20 sessions'],
      ['mistyped failed', 'delivered', null, null],
      ['uncounted failed', 'early', null, null],
      ['idle failed', 'early', null, null],
    ], 'a result of an earlier week is not repeated, and a signature that matches nothing proves nothing');
    assert.match(stdout, /Result R-00000c could not be counted again/);
    assert.doesNotMatch(stdout, /Result R-00000e/, 'no session of the project ran, which is no problem');
    assert.match(stdout, /Built by agents: 1 kept, 0 reverted, 1 delivered, 2 early/);
    assert.equal(retro.length, 1);
    assert.equal(retro[0].title, 'Take back: lasting failed');
    assert.equal(retro[0].because, 'The change did not help: 20 of 40 sessions before, 12 of 20 sessions after.');
    assert.match(retro[0].options[0].execution.prompt, /Undo only this change.*"reverted": true/);
    assert.equal('workEvidence' in retro[0], false, 'a personal project');
  });
});

test('a finding reopened after a brief decided it stays on the list', async () => {
  await withFixture(async (fixture) => {
    const weekDirectory = await startWeek(fixture);
    await addToInbox(fixture, 'unfinished', INBOX_UNFINISHED_REPORT);
    const [finding] = await pendingFindings(fixture);
    const outcomes = join(fixture.root, 'outcomes.json');
    await writeJson(outcomes, [{ id: finding?.id, left: 'The branch is gone.' }]);
    assert.equal((await runScript(fixture, inboxScript, ['outcome', '--project', 'shop', '--from', outcomes])).exitCode, 0);
    await assess(fixture, [implement(finding?.id ?? '', 60)]);
    await writeJson(join(fixture.retained, 'weekly-brief', '2026-W47', 'weekly-brief.json'), { kind: 'weekly' });
    await writeJson(join(weekDirectory, 'weekly-brief.judgement.json'), {});
    const decision = { itemId: await idOf('unfinished', 'shop', finding?.id ?? ''), choice: { kind: 'implement' }, processedState: 'handed-over', updatedAt: '2026-11-21T08:00:00.000Z' };
    const { exitCode, stdout } = await withCore({ '/api/weekly-brief/2026-W47/decisions': { decisions: [decision] } }, (port) =>
      runScript(fixture, join(weeklyScripts, 'weekly-brief.mjs'), [weekDirectory], { ALFRED_PORT: port }));
    assert.equal(exitCode, 0, stdout);
    const { unfinished } = (await readJson(join(weekDirectory, 'weekly-brief.json'))).chapters.agents;
    assert.equal(unfinished.length, 1);
    assert.equal(unfinished[0].workEvidence, true, 'a project in no known place may be work');
  });
});

test('agents build alone only small, reversible, measurable retro fixes of personal projects, three a week, once the user allows it', async () => {
  await withFixture(async (fixture) => {
    const weekDirectory = await startWeek(fixture);
    const workRoot = join(fixture.root, 'work-projects');
    for (const folder of [join(fixture.projects, 'shop'), join(fixture.projects, 'mpx'), join(workRoot, 'client')]) await mkdir(folder, { recursive: true });
    const finding = (id: string, changes: Record<string, unknown> = {}, assessment: Record<string, unknown> = {}) => ({
      id, kind: 'retro', class: 'Fix the tool', title: `Point ${id}`, fields: { Owner: 'mpx', Change: 'allow it' }, sessionIds: [], recommended: true, status: 'pending', firstSeen: '2026-11-01', lastSeen: '2026-11-01', reports: [],
      assessment: { verdict: 'implement', value: 60, effort: 'small', why: 'It repeats.', evidence: ['x'], expected: null, asks: null, reversible: true, measurable: true, technical: true, ...assessment }, ...changes,
    });
    await writeJson(join(fixture.retained, 'review-inbox', 'shop.json'), { project: 'shop', items: [
      finding('R-000001', {}, { value: 90 }), finding('R-000002', {}, { asks: 'It loosens a guard.' }), finding('R-000003', {}, { effort: 'medium' }), finding('R-000004', {}, { reversible: undefined }),
      finding('R-000005', { kind: 'forgotten' }), finding('R-000006', { fields: { Owner: 'client' } }), finding('R-000007', {}, { value: 10 }), finding('R-000008', {}, { value: 80 }), finding('R-000009'),
      finding('R-00000a', {}, { value: 70 }), finding('R-00000b', {}, { value: 95 }),
      finding('R-00000c', {}, { value: 96, technical: undefined }), finding('R-00000d', { fields: {} }, { value: 97 }),
    ] });
    await writeJson(join(fixture.retained, 'review-inbox', 'client.json'), { project: 'client', items: [finding('R-0000ff', {}, { value: 99 })] });
    const decisions = { [`/api/weekly-brief/${basename(weekDirectory)}/decisions`]: { decisions: [{ itemId: await idOf('retro', 'shop', 'R-00000b'), choice: { kind: 'seen' } }] } };
    const fixable = async (answers: Record<string, unknown>) =>
      JSON.parse((await withCore(answers, (port) => runScript(fixture, join(weeklyScripts, 'fixable.mjs'), [weekDirectory], { ALFRED_PORT: port, MPX_WORK: workRoot }))).stdout);

    for (const answers of [{}, { '/api/weekly-brief/autonomy': { autonomy: 'ask' }, ...decisions }, { '/api/weekly-brief/autonomy': { autonomy: 'everything' }, ...decisions }, { '/api/weekly-brief/autonomy': { autonomy: 'small-fixes' } }]) {
      const refused = await fixable(answers);
      assert.deepEqual([refused.allowed, refused.findings], [false, []], refused.reason);
    }

    const allowed = { '/api/weekly-brief/autonomy': { autonomy: 'small-fixes' }, ...decisions };
    const first = await fixable(allowed);
    assert.deepEqual(first.findings.map(({ id }: { id: string }) => id), ['R-000001', 'R-000008', 'R-00000a'], 'the most valuable three');
    assert.deepEqual([first.findings[0].project, first.findings[0].folder], ['mpx', join(fixture.projects, 'mpx')]);

    const outcomes = join(fixture.root, 'outcomes.json');
    await writeJson(outcomes, [{ id: 'R-000001', did: 'Allowed it', checked: 'A second agent ran it', measure: null }]);
    assert.equal((await runScript(fixture, inboxScript, ['outcome', '--project', 'mpx', '--from', outcomes])).exitCode, 0);
    assert.deepEqual((await fixable(allowed)).findings.map(({ id }: { id: string }) => id), ['R-000008', 'R-00000a'], 'a rerun of the week takes up what it began and nothing more');

    const inbox = join(fixture.retained, 'review-inbox', 'shop.json');
    const stored = await readJson(inbox);
    for (const item of stored.items) if (item.claimedBy) item.claimedBy = '2026-W47';
    await writeJson(inbox, stored);
    assert.deepEqual((await fixable(allowed)).findings, [], 'another run within the week finds no free place');
    for (const item of stored.items) if (item.claimedBy) item.claimedAt = '2026-11-20T06:00:00.000Z';
    await writeJson(inbox, stored);
    assert.deepEqual((await fixable(allowed)).findings.map(({ id }: { id: string }) => id), ['R-000009'], 'the next week has its own places, and takes nothing a run began before');
  });
});

test('the weekly document without the core keeps the judged changes and says the core\'s were not read', async () => {
  await withFixture(async (fixture) => {
    const weekDirectory = await startWeek(fixture);
    await writeJson(join(weekDirectory, 'weekly-brief.judgement.json'), { changes: { 'skill:commit': { overview: 'stages by path', summary: [] } } });
    const { exitCode, stdout } = await runScript(fixture, join(weeklyScripts, 'weekly-brief.mjs'), [weekDirectory]);
    assert.equal(exitCode, 0, stdout);
    const document = await readJson(join(weekDirectory, 'weekly-brief.json'));
    assert.deepEqual(document.chapters.agents.changes, [{ id: 'skill:commit', overview: 'stages by path', summary: [] }]);
    assert.deepEqual(document.sources.map((source: { status: string }) => source.status), ['not-read', 'not-read', 'not-read', 'not-read', 'not-read', 'not-read', 'read']);
    assert.match(stdout, /Changes without a summary[^\n]*\n {2}not read: [^\n]*did not answer/);
  });
});

test('the weekly document merges the work session\'s judged failures and keeps the five costliest', async () => {
  await withFixture(async (fixture) => {
    const weekDirectory = await startWeek(fixture);
    const finding = (signature: string, minutesLost: number) => ({ signature, title: `${signature} failed`, minutesLost });
    await writeJson(join(weekDirectory, 'weekly-brief.judgement.json'), { retro: [finding('personal-a', 30), finding('personal-b', 5), finding('shared', 20)] });
    await writeJson(join(weekDirectory, 'sources', 'work-projects', 'work.json'), {
      status: 'ok',
      data: { retro: [finding('work-a', 60), finding('work-b', 15), finding('shared', 25), finding('work-c', 10)], audited: ['billing'], leftOut: ['portal'], gaps: ['billing: 2026-11-10 to 2026-11-12'], problems: [] },
    });
    const { exitCode, stdout } = await runScript(fixture, join(weeklyScripts, 'weekly-brief.mjs'), [weekDirectory]);
    assert.equal(exitCode, 0, stdout);
    const document = await readJson(join(weekDirectory, 'weekly-brief.json'));
    assert.deepEqual(document.chapters.agents.retro.map((item: { title: string }) => item.title), ['work-a failed', 'personal-a failed', 'shared failed', 'work-b failed', 'work-c failed']);
    assert.deepEqual(document.sources.find((source: { name: string }) => source.name === 'Work projects'), { name: 'Work projects', status: 'read', reason: null });
    assert.match(stdout, /"shared failed" repeats the signature/);
    assert.match(stdout, /More than 5 retro findings; left out the least costly: "personal-b failed"/);
    assert.match(stdout, /Work projects: audited billing; left out portal; gaps: billing: 2026-11-10 to 2026-11-12; problems: none/);
  });
});

test('a failed work session leaves the weekly document written with the work projects as a gap', async () => {
  await withFixture(async (fixture) => {
    const weekDirectory = await startWeek(fixture);
    await writeJson(join(weekDirectory, 'weekly-brief.judgement.json'), {});
    await writeJson(join(weekDirectory, 'sources', 'work-projects', 'work.json'), { status: 'unavailable', reason: 'work gatherer: timed out after 30 minutes' });
    const { exitCode, stdout } = await runScript(fixture, join(weeklyScripts, 'weekly-brief.mjs'), [weekDirectory]);
    assert.equal(exitCode, 0, stdout);
    const document = await readJson(join(weekDirectory, 'weekly-brief.json'));
    assert.deepEqual(document.sources.find((source: { name: string }) => source.name === 'Work projects'), { name: 'Work projects', status: 'not-read', reason: 'work gatherer: timed out after 30 minutes' });
    assert.match(stdout, /Work projects: not read \(work gatherer: timed out after 30 minutes\)/);
  });
});

test('a monthly document without narration passes the app validator', { skip: appSkip }, async () => {
  await withFixture(async (fixture) => {
    await writeFakeApp(fixture, { period: '2026-11', window: { start: '2026-11-01', end: '2026-11-30' } });
    const monthDirectory = JSON.parse((await runScript(fixture, join(monthlyScripts, 'start.mjs'))).stdout).periodDirectory;
    const { exitCode, stdout } = await runScript(fixture, join(monthlyScripts, 'monthly-brief.mjs'), [monthDirectory], { MPX_PROJECTS: dirname(REAL_APP_DIRECTORY) });
    assert.equal(exitCode, 0, stdout);
    assert.match(stdout, /Valid: every chapter can be shown\./);
  });
});
