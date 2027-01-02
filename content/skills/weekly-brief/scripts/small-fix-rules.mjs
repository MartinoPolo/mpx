// What the weekly run may build and merge without asking. These rules hold whatever an agent judged: they read the user's
// setting, the finding, the changed files and the measured runs, and anything unread, unknown or unlisted is refused.
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { importMorningBrief } from './morning-brief.mjs';
import { reviewInbox } from './review-inbox.mjs';

const { briefItemId } = await importMorningBrief('brief-id.mjs');
const { readCore, readPeriodStart } = await importMorningBrief('period-brief.mjs');

const KIND = 'weekly';
const SMALL_FIXES = 'small-fixes';
const PERSONAL = 'personal';
export const MAX_FIXES = 3;
// What a fix made alone may change, by the project it is in: the parts of the agents' own tools that only read, count and
// queue. What starts agents, tells them something, sends, spends, guards, writes the user's notes or shows on a page is
// left out on purpose, so a new folder waits for the user until it is listed here. Tests may only gain lines.
const FIXABLE_FILES = {
  mpx: { code: /^(?:src\/(?:heavy-job|heavy-job-gate|bundle-runtime)\.ts|scripts\/prepare-worktree\.mjs)$/, tests: /^test\/[\w-]+\.test\.ts$/ },
  'alfred-control-center': {
    code: /^packages\/core\/src\/(?:(?:collector|core-activity|listen|parser|system)\/[\w-]+|brief\/(?:agreed-points|retro-signal|transcript-window|window-command)[\w-]*)\.ts$/,
    tests: /^packages\/core\/test\/[\w-]+\.test\.ts$/,
  },
};
// As on the page: a finding an agent values lower is not worth a change.
const MINIMUM_VALUE = 30;

export const RUNS = 5;
// Lower is better in each: runs that fail, the seconds a run takes, or the number a run prints on its last line.
export const METRICS = { failures: 'failures', seconds: 'seconds', number: 'number' };

const MAX_FILES = 5;
const MAX_CHANGED_LINES = 150;

/** Why the files changed in `project`, as GitHub lists a pull request's, need the user's yes; null when they do not. */
export function refusalOfFiles(project, files) {
  if (files.length === 0) return 'the pull request changes nothing';
  if (files.length > MAX_FILES) return `it changes ${files.length} files, more than ${MAX_FILES}`;
  const { code, tests } = FIXABLE_FILES[project.toLowerCase()];
  for (const { filename, status, deletions, patch } of files) {
    if (status !== 'modified' && status !== 'added') return `${filename} is ${status}`;
    if (!code.test(filename) && !tests.test(filename)) return `${filename} needs the user's yes`;
    if (typeof patch !== 'string') return `${filename} shows no changed lines`;
    if (tests.test(filename) && deletions > 0) return `${filename} loses test lines`;
  }
  const changedLines = files.reduce((sum, { additions, deletions }) => sum + additions + deletions, 0);
  return changedLines > MAX_CHANGED_LINES ? `it changes ${changedLines} lines, more than ${MAX_CHANGED_LINES}` : null;
}

const median = (values) => [...values].sort((first, second) => first - second)[Math.floor(values.length / 2)];
const spread = (values) => Math.max(...values) - Math.min(...values);

/** Why the state before the change gives nothing to improve; null when it does. */
export function refusalOfBaseline({ metric, values }) {
  if (metric === METRICS.failures) return values.every((value) => value === 1) ? null : 'the command does not fail in every run';
  return median(values) > 0 ? null : 'there is nothing to lower';
}

/** The outcome's measure when the runs after are better than those before by more than they vary; otherwise why not. */
export function measureOf(before, after) {
  if (!before || !after) return { refusal: 'it was not measured both before and after the change' };
  if (before.metric !== after.metric || JSON.stringify(before.command) !== JSON.stringify(after.command)) return { refusal: 'the state after was measured in another way than the state before' };
  const isCount = before.metric === METRICS.failures;
  const valueOf = ({ values }) => (isCount ? values.reduce((sum, value) => sum + value, 0) : median(values));
  const variation = isCount ? 0 : Math.max(spread(before.values), spread(after.values));
  const [valueBefore, valueAfter] = [valueOf(before), valueOf(after)];
  if (isCount && valueAfter > 0) return { refusal: `${valueAfter} of ${RUNS} runs still fail` };
  if (valueBefore - valueAfter <= variation) return { refusal: `${valueBefore} before and ${valueAfter} after is no more than the runs vary` };
  const sample = isCount ? `${RUNS} runs` : `median of ${RUNS} runs`;
  return {
    refusal: null,
    measure: { metric: before.words, unit: isCount ? 'failed runs' : before.metric === METRICS.seconds ? 's' : 'counted', better: 'lower', variation, before: { value: valueBefore, sample }, after: { value: valueAfter, sample } },
  };
}

const isSafe = ({ kind, assessment }) =>
  kind === 'retro' && assessment?.verdict === 'implement' && assessment.effort === 'small' && assessment.asks === null && !assessment.takesBack
  && assessment.value >= MINIMUM_VALUE && reviewInbox.SAFETY_MARKS.every((mark) => assessment[mark] === true);

const isOwnProjectFolder = (folder) => Boolean(process.env.MPX_PROJECTS) && typeof folder === 'string' && resolve(dirname(folder)).toLowerCase() === resolve(process.env.MPX_PROJECTS).toLowerCase();

/**
 * The findings the week's run may build, the most valuable first, each with the project that changes and its folder;
 * `reason` says why none may be. Read again before a merge: the user may have turned it off or decided one meanwhile.
 */
export async function readFixPermission(weekDirectory) {
  const refused = (reason) => ({ reason, period: null, candidates: [] });
  const { period } = await readPeriodStart(weekDirectory, KIND);
  const setting = await readCore(`/api/${KIND}-brief/autonomy`);
  if (setting.status !== 'read') return refused(`the setting was not read (${setting.reason})`);
  if (setting.answer?.autonomy !== SMALL_FIXES) return refused('agents build nothing without asking');
  const decided = await readCore(`/api/${KIND}-brief/${encodeURIComponent(period)}/decisions`);
  if (decided.status !== 'read' || !Array.isArray(decided.answer?.decisions)) return refused(`this week's decisions were not read (${decided.reason ?? 'no list'})`);
  const decidedIds = new Set(decided.answer.decisions.map(({ itemId }) => itemId));

  const pending = (await reviewInbox.findingsOf({ kind: 'retro' })).flatMap(({ project, items }) => items.map((finding) => ({ project, finding, owner: finding.fields?.Owner?.trim() || project })));
  const index = join(weekDirectory, 'sources', 'agreed-points', 'index.json');
  const places = await reviewInbox.projectPlaces(existsSync(index) ? index : undefined, pending.map(({ owner }) => owner));
  const isPersonal = (project) => places.get(project)?.part === PERSONAL;
  const candidates = pending
    .filter(({ project, owner, finding }) =>
      isSafe(finding) && isPersonal(project) && isPersonal(owner) && Object.hasOwn(FIXABLE_FILES, owner.toLowerCase()) && isOwnProjectFolder(places.get(owner).folder)
      && !decidedIds.has(briefItemId('retro', project.toLowerCase(), finding.id)))
    .map((candidate) => ({ ...candidate, folder: places.get(candidate.owner).folder }))
    .sort((first, second) => second.finding.assessment.value - first.finding.assessment.value);
  return { reason: null, period, candidates };
}
