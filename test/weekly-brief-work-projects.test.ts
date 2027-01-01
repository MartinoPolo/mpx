import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const script = resolve('content/skills/weekly-brief/scripts/work-projects.mjs');
const workProjects = await import(pathToFileURL(script).href);

const WORK_ROOT = process.platform === 'win32' ? 'C:\\work' : '/work';
const workFolder = (name: string) => join(WORK_ROOT, name);
const personalFolder = (name: string) => join(process.platform === 'win32' ? 'C:\\projects' : '/projects', name);
const signal = (signature: string) => ({ kind: 'tool-error', at: '2026-12-10T10:00:00', tool: 'Bash', signature, excerpt: ['synthetic'], minutesLost: 1 });

const INDEX = {
  window: { start: '2026-12-07', end: '2026-12-13' },
  projects: [
    { project: 'mpx', folder: personalFolder('mpx'), sessionsActive: 2, sessions: [{ sessionId: 'p1', folder: personalFolder('mpx'), file: 'mpx/p1.md' }] },
    { project: 'billing', folder: workFolder('billing'), sessionsActive: 2, sessions: [{ sessionId: 'w1', folder: workFolder('billing'), file: 'billing/w1.md' }] },
    { project: 'portal', folder: personalFolder('portal'), sessionsActive: 2, sessions: [{ sessionId: 'w2', folder: join(WORK_ROOT, 'worktrees', 'portal', 'fix'), file: 'portal/w2.md' }] },
  ],
  belowMinimum: [{ project: 'notes', folder: personalFolder('notes'), sessionsActive: 1 }, { project: 'shop', folder: workFolder('shop'), sessionsActive: 1 }],
  unassigned: 0,
  cut: {},
};

const RETRO = {
  window: INDEX.window,
  sessionsActive: 4,
  sessionsWithoutSignals: 0,
  repeatedSignatures: [
    { signature: 'shared', sessions: 2, occurrences: 2 },
    { signature: 'work-only', sessions: 2, occurrences: 3 },
    { signature: 'personal-only', sessions: 2, occurrences: 2 },
  ],
  sessions: [
    { sessionId: 'p1', account: 'personal', project: personalFolder('mpx'), signals: [signal('shared'), signal('personal-only')] },
    { sessionId: 'w1', account: 'work', project: workFolder('billing'), signals: [signal('shared'), signal('work-only')] },
    { sessionId: 'w2', account: 'work', project: '', signals: [signal('work-only')] },
    { sessionId: 'p2', account: 'work', project: personalFolder('mpx'), signals: [signal('personal-only')] },
  ],
  cut: {},
};

test('a folder under the work root is work, and the root itself, but not a sibling that shares its prefix', () => {
  assert.equal(workProjects.isWorkFolder(workFolder('billing'), WORK_ROOT), true);
  assert.equal(workProjects.isWorkFolder(WORK_ROOT, `${WORK_ROOT}${process.platform === 'win32' ? '\\' : '/'}`), true);
  assert.equal(workProjects.isWorkFolder(`${WORK_ROOT}-old${process.platform === 'win32' ? '\\' : '/'}billing`, WORK_ROOT), false);
  assert.equal(workProjects.isWorkFolder('', WORK_ROOT), false);
  if (process.platform === 'win32') assert.equal(workProjects.isWorkFolder('c:/WORK/billing', WORK_ROOT), true, 'a Windows folder compares without case or slash style');
});

test('the digest index splits by folder: a project with any work folder is work', () => {
  const { personal, work } = workProjects.splitAgreedPoints(INDEX, WORK_ROOT);
  assert.deepEqual(personal.projects.map((project: { project: string }) => project.project), ['mpx']);
  assert.deepEqual(work.projects.map((project: { project: string }) => project.project), ['billing', 'portal'], 'a project with a session in a work worktree is work');
  assert.deepEqual(personal.belowMinimum.map((project: { project: string }) => project.project), ['notes']);
  assert.deepEqual(work.belowMinimum.map((project: { project: string }) => project.project), ['shop']);
  assert.deepEqual(work.window, INDEX.window);
});

test('the retro signals split by folder, by account without one, and each part keeps only its own repeated signatures', () => {
  const { personal, work } = workProjects.splitRetroSignals(RETRO, WORK_ROOT);
  assert.deepEqual(work.sessions.map((session: { sessionId: string }) => session.sessionId), ['w1', 'w2'], 'a session without a folder goes by its account');
  assert.deepEqual(personal.sessions.map((session: { sessionId: string }) => session.sessionId), ['p1', 'p2'], 'a work-account session in a personal folder stays personal');
  assert.deepEqual(personal.repeatedSignatures.map((repeated: { signature: string }) => repeated.signature), ['shared', 'personal-only']);
  assert.deepEqual(work.repeatedSignatures, RETRO.repeatedSignatures.slice(0, 2), 'with the whole week\'s counts');
});

test('the work session may run only the review inbox, read-only git in the work folders and provider listings', () => {
  const { tools, settings } = workProjects.workSessionPermissions(['C:\\work\\billing']);
  assert.deepEqual(tools, ['Read', 'Grep', 'Glob', 'Write', 'Agent']);
  const allow: string[] = settings.permissions.allow;
  assert.match(allow[0] ?? '', /^Bash\(node \S+\/review-inbox\.mjs:\*\)$/);
  assert.deepEqual(allow.filter((rule) => rule.startsWith('Bash(git ')), ['fetch', 'log', 'grep', 'show'].map((command) => `Bash(git -C C:/work/billing ${command}:*)`));
  assert.ok(allow.every((rule) => !/push|commit|merge|create|delete|edit/.test(rule)), allow.join(', '));
});

test('the work session\'s prompt names the work files and no personal part', async () => {
  const weekDirectory = join(tmpdir(), 'week');
  const prompt: string = await workProjects.workSessionPrompt(weekDirectory);
  assert.doesNotMatch(prompt, /%[A-Z_]+%/, 'every placeholder is filled');
  assert.ok(prompt.includes('sources/work-projects/agreed-points-index.json --max-projects 3'), prompt);
  assert.ok(prompt.includes('sources/work-projects/retro-signals.json'));
  assert.doesNotMatch(prompt, /personal-projects/);

  const evaluation: string = await workProjects.workSessionPrompt(weekDirectory, 'work-evaluation.md');
  assert.doesNotMatch(evaluation, /%[A-Z_]+%|personal-projects/);
  assert.ok(evaluation.includes('unassessed --part work --index'), evaluation);
});

async function withWeek<Result>(use: (weekDirectory: string, environment: NodeJS.ProcessEnv) => Promise<Result>): Promise<Result> {
  const root = await mkdtemp(join(tmpdir(), 'mpx-work-projects-'));
  const weekDirectory = join(root, 'weekly-brief', '2026-W50');
  const writeJson = async (path: string, value: unknown) => {
    await mkdir(dirname(join(weekDirectory, path)), { recursive: true });
    await writeFile(join(weekDirectory, path), JSON.stringify(value));
  };
  await writeJson('start.json', { kind: 'weekly', period: '2026-W50', window: INDEX.window });
  await writeJson(join('sources', 'agreed-points', 'index.json'), INDEX);
  await writeJson(join('sources', 'retro-signals.json'), RETRO);
  const environment = { ...process.env, MPX_WORK: WORK_ROOT, MPX_ACTIVE_CONTENT_ROOT: '', MPX_REVIEW_INBOX: join(root, 'review-inbox') };
  try {
    return await use(weekDirectory, environment);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8'));

test('split writes the personal and the work part and prints no work project', async () => {
  await withWeek(async (weekDirectory, environment) => {
    const { stdout } = await exec(process.execPath, [script, 'split', weekDirectory], { env: environment, timeout: 60_000 });
    assert.doesNotMatch(stdout, /billing|portal/);
    assert.match(stdout, /Agreed points: 1 project personal/);
    const personalIndex = await readJson(join(weekDirectory, 'sources', 'personal-projects', 'agreed-points-index.json'));
    const workIndex = await readJson(join(weekDirectory, 'sources', 'work-projects', 'agreed-points-index.json'));
    assert.deepEqual([personalIndex.projects.length, workIndex.projects.length], [1, 2]);
    assert.ok(await readJson(join(weekDirectory, 'sources', 'work-projects', 'retro-signals.json')));
  });
});

test('split refuses to guess without a work root', async () => {
  await withWeek(async (weekDirectory, environment) => {
    await assert.rejects(exec(process.execPath, [script, 'split', weekDirectory], { env: { ...environment, MPX_WORK: '' }, timeout: 60_000 }), /MPX_WORK must be set/);
  });
});

test('judge starts no session when there is no work part, and writes an empty judged answer', async () => {
  await withWeek(async (weekDirectory, environment) => {
    await mkdir(join(weekDirectory, 'sources', 'work-projects'), { recursive: true });
    await writeFile(join(weekDirectory, 'sources', 'work-projects', 'agreed-points-index.json'), JSON.stringify({ ...INDEX, projects: [] }));
    await writeFile(join(weekDirectory, 'sources', 'work-projects', 'retro-signals.json'), JSON.stringify({ ...RETRO, sessions: [] }));
    const { stdout } = await exec(process.execPath, [script, 'judge', weekDirectory], { env: environment, timeout: 60_000 });
    assert.match(stdout, /no session started/);
    const record = await readJson(join(weekDirectory, 'sources', 'work-projects', 'work.json'));
    assert.deepEqual([record.status, record.data.retro], ['ok', []]);
  });
});

test('judge with a work part needs the mpx launchers and starts nothing without them', async () => {
  await withWeek(async (weekDirectory, environment) => {
    await exec(process.execPath, [script, 'split', weekDirectory], { env: environment, timeout: 60_000 });
    await assert.rejects(exec(process.execPath, [script, 'judge', weekDirectory], { env: environment, timeout: 60_000 }), /MPX_ACTIVE_CONTENT_ROOT is not set/);
  });
});

test('evaluate starts a work session only for work findings no agent has assessed', async () => {
  await withWeek(async (weekDirectory, environment) => {
    const evaluate = () => exec(process.execPath, [script, 'evaluate', weekDirectory], { env: environment, timeout: 60_000 });
    const inbox = environment.MPX_REVIEW_INBOX ?? '';
    await mkdir(inbox, { recursive: true });
    const addProject = (project: string, folder: string) => writeFile(join(inbox, `${project}.json`), JSON.stringify({ project, folder, items: [{ id: 'F-000001', kind: 'forgotten', class: 'UNBUILT', title: 'Synthetic', fields: {}, sessionIds: [], status: 'pending', firstSeen: '2026-12-08', reports: [] }] }));

    await addProject('notes', personalFolder('notes'));
    assert.match((await evaluate()).stdout, /no work finding waits for an assessment; no session started/);
    await addProject('billing', workFolder('billing'));
    await assert.rejects(evaluate(), /MPX_ACTIVE_CONTENT_ROOT is not set/);
  });
});
