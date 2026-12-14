// The weekly and monthly briefs' run, shared by their skills: the period folder under $MPX_AI_RETAINED, the window the
// Alfred control center gives it, the document written whole, and the chapters the app's core serves
// beside the document, which it may serve only once the document exists.
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { runAppScript } from './alfred-app.mjs';
import { extractJson } from './headless.mjs';
import { localDate, localIso } from './local-time.mjs';
import { writeSourceFile } from './source-file.mjs';

const NEXT_WINDOW_TIMEOUT_MILLISECONDS = 60_000;
const CORE_TIMEOUT_MILLISECONDS = 30_000;
const DEFAULT_CORE_PORT = '4777';
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_PATTERN = /^\d{4}-(?:W\d{2}|\d{2})$/;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;
const MINUTE_MILLISECONDS = 60 * 1000;
// A run that never said it finished, after a crash or a closed terminal, stops holding its period after this long.
const RUN_ABANDONED_MINUTES = 120;
const FAILURE_EXIT_CODE = 1;
const RUN_IN_FLIGHT_EXIT_CODE = 3;
// A chapter's narration is an overview: it keeps its first sentences, the rest is cut.
const NARRATION_SENTENCE_LIMIT = 2;
const CUT_SENTENCE_LENGTH = 60;

class RunInFlightError extends Error {}

export const START_FILE = 'start.json';
export const SERVED_FILE = join('sources', 'served.json');

export const documentFileOf = (kind) => `${kind}-brief.json`;
export const judgementFileOf = (kind) => `${kind}-brief.judgement.json`;

const shiftDay = (day, count) => new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MILLISECONDS).toISOString().slice(0, 10);

function daysAfter(day, count) {
  return Array.from({ length: count }, (_, index) => shiftDay(day, index + 1));
}

/** The periods before `period` that have a document of `kind` in `kindDirectory`, oldest first. */
export async function earlierDocumentPeriods(kindDirectory, kind, period) {
  const names = await readdir(kindDirectory).catch(() => []);
  return names.filter((name) => PERIOD_PATTERN.test(name) && name < period && existsSync(join(kindDirectory, name, documentFileOf(kind)))).sort();
}

async function readStart(periodDirectory) {
  try {
    return JSON.parse(await readFile(join(periodDirectory, START_FILE), 'utf8'));
  } catch {
    return null;
  }
}

const isInFlight = (run) => Boolean(run?.startedAt) && !run.finishedAt && Date.now() - Date.parse(run.startedAt) < RUN_ABANDONED_MINUTES * MINUTE_MILLISECONDS;

async function assertNoRunInFlight(periodDirectory, kind, period) {
  const earlier = await readStart(periodDirectory);
  if (!isInFlight(earlier)) return;
  throw new RunInFlightError(
    `A ${kind} brief run for ${period} started at ${earlier.startedAt} and has not finished; nothing started. `
    + `It counts as abandoned ${RUN_ABANDONED_MINUTES} minutes after its start, or once \`start.mjs --done ${periodDirectory}\` ends it.`,
  );
}

/**
 * Why a scheduled run of `kind` should not start on `today`, or null when it should: a run of any period is under way,
 * or a run that ended today already wrote its document. A run started by hand is not asked.
 */
export async function scheduledRunRefusal(kind, today = localDate(new Date())) {
  const retainedRoot = process.env.MPX_AI_RETAINED;
  if (!retainedRoot || !isAbsolute(retainedRoot)) throw new Error('MPX_AI_RETAINED must be set to an absolute path.');
  const kindDirectory = join(retainedRoot, `${kind}-brief`);
  const names = await readdir(kindDirectory).catch(() => []);
  for (const period of names.filter((name) => PERIOD_PATTERN.test(name)).sort().reverse()) {
    const periodDirectory = join(kindDirectory, period);
    const run = await readStart(periodDirectory);
    if (isInFlight(run)) return `the ${kind} brief run for ${period} started at ${run.startedAt} has not finished`;
    if (run?.finishedAt && run.window?.end === today && existsSync(join(periodDirectory, documentFileOf(kind)))) return `the ${kind} brief for ${period} was already generated today`;
  }
  return null;
}

/** A period brief's precheck.mjs, which a schedule runs before it starts the skill: exit code 0 to start, 1 with the reason to skip. */
export async function precheckCommand(kind) {
  let refusal;
  try {
    refusal = await scheduledRunRefusal(kind);
  } catch (error) {
    refusal = error.message;
  }
  if (refusal === null) return;
  console.error(`No scheduled run: ${refusal}.`);
  process.exit(FAILURE_EXIT_CODE);
}

/**
 * Asks the app for the next period of `kind` and its window (`brief:next-window`, asked as on `day` when given), creates
 * `$MPX_AI_RETAINED/<kind>-brief/<period>/sources` and keeps the run in the folder's start.json: `calendarDays` are the
 * `calendarDayCount` days after the window's end. With `firstLookBackDays`, `lookBackWindow` is that many days up to the
 * window's end while no earlier period has a document, and later the window with the day before it, which the earlier
 * run saw only in part. Throws with the reason when the app gives no window, and with `oneRunAtATime` when a run of the
 * period is under way.
 */
export async function startPeriodBrief(kind, { day, calendarDayCount = 0, firstLookBackDays, oneRunAtATime = false } = {}) {
  const retainedRoot = process.env.MPX_AI_RETAINED;
  if (!retainedRoot || !isAbsolute(retainedRoot)) throw new Error('MPX_AI_RETAINED must be set to an absolute path.');
  const answer = runAppScript('brief:next-window', ['--kind', kind, ...(day ? ['--day', day] : [])], NEXT_WINDOW_TIMEOUT_MILLISECONDS);
  if (!answer.ok) throw new Error(`The app gave no ${kind} window: ${answer.report}`);
  let nextWindow;
  try {
    nextWindow = extractJson(answer.stdout);
  } catch (error) {
    throw new Error(`brief:next-window printed no window (${error.message}): ${answer.report}`);
  }
  const { period, window } = nextWindow;
  if (typeof period !== 'string' || !PERIOD_PATTERN.test(period) || !DAY_PATTERN.test(window?.start) || !DAY_PATTERN.test(window?.end)) {
    throw new Error(`brief:next-window printed no period and window: ${answer.report}`);
  }
  const kindDirectory = join(retainedRoot, `${kind}-brief`);
  const periodDirectory = join(kindDirectory, period);
  if (oneRunAtATime) await assertNoRunInFlight(periodDirectory, kind, period);
  await mkdir(join(periodDirectory, 'sources'), { recursive: true });
  const isFirstPeriod = firstLookBackDays !== undefined && (await earlierDocumentPeriods(kindDirectory, kind, period)).length === 0;
  const run = {
    kind,
    period,
    periodDirectory,
    window: { start: window.start, end: window.end },
    calendarDays: daysAfter(window.end, calendarDayCount),
    ...(firstLookBackDays === undefined ? {} : { lookBackWindow: { start: isFirstPeriod ? shiftDay(window.end, 1 - firstLookBackDays) : shiftDay(window.start, -1), end: window.end } }),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    startedAt: localIso(new Date()),
  };
  // Later steps read the run from here: once this period's document exists, the app's next window may move on.
  return writeSourceFile(join(periodDirectory, START_FILE), run);
}

/** Marks the run of `periodDirectory` finished, so the next run of its period may start; throws when there is none of `kind`. */
export async function finishPeriodBrief(periodDirectory, kind) {
  const run = await readPeriodStart(periodDirectory, kind);
  return writeSourceFile(join(periodDirectory, START_FILE), { ...run, finishedAt: localIso(new Date()) });
}

/**
 * A period brief's start.mjs: `[--day YYYY-MM-DD]` starts the run and prints it, `--done <period directory>` marks it
 * finished. Exit code 1 with the reason when it could not, 3 when a run of the period is under way.
 */
export async function startCommand(kind, startOptions = {}) {
  let values;
  try {
    ({ values } = parseArgs({ options: { day: { type: 'string' }, done: { type: 'string' } } }));
  } catch {
    values = null;
  }
  if (!values || (values.day && !DAY_PATTERN.test(values.day)) || (values.done !== undefined && (values.day || !isAbsolute(values.done)))) {
    console.error('Usage: start.mjs [--day YYYY-MM-DD]\n       start.mjs --done <absolute period directory>');
    process.exit(FAILURE_EXIT_CODE);
  }
  try {
    const run = values.done === undefined ? await startPeriodBrief(kind, { ...startOptions, day: values.day }) : await finishPeriodBrief(values.done, kind);
    console.log(JSON.stringify(run, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exit(error instanceof RunInFlightError ? RUN_IN_FLIGHT_EXIT_CODE : FAILURE_EXIT_CODE);
  }
}

/** The run start.mjs kept in `periodDirectory`; throws when there is none of `kind`. */
export async function readPeriodStart(periodDirectory, kind) {
  let run;
  try {
    run = JSON.parse(await readFile(join(periodDirectory, START_FILE), 'utf8'));
  } catch {
    run = undefined;
  }
  if (run?.kind !== kind || !run.window) throw new Error(`${periodDirectory} has no ${kind} start.json; run start.mjs first.`);
  return { ...run, periodDirectory };
}

/** A JSON file of the period folder, undefined when it is missing; an unreadable one is a problem. */
export async function readPeriodJson(path, problems) {
  try {
    return JSON.parse((await readFile(path, 'utf8')).replace(/^﻿/, ''));
  } catch (error) {
    if (error.code !== 'ENOENT') problems.push(`${path} is unreadable: ${error.message}`);
    return undefined;
  }
}

/** The judgement's sentences of `chapterName`, the first two kept, each with its text and targets; `problems` names the sentences cut. */
export function periodNarration(judgement, chapterName, problems) {
  const sentences = Array.isArray(judgement.narration?.[chapterName]) ? judgement.narration[chapterName] : [];
  if (sentences.length > NARRATION_SENTENCE_LIMIT) {
    const clip = (sentence) => {
      const sentenceText = typeof sentence?.text === 'string' ? sentence.text.trim() : '';
      return sentenceText.length > CUT_SENTENCE_LENGTH ? `${sentenceText.slice(0, CUT_SENTENCE_LENGTH - 1)}…` : sentenceText;
    };
    const cut = sentences.slice(NARRATION_SENTENCE_LIMIT).map((sentence) => `"${clip(sentence)}"`).join(', ');
    problems.push(`${chapterName} narration has ${sentences.length} sentences; kept the first two, cut ${cut}.`);
  }
  return sentences.slice(0, NARRATION_SENTENCE_LIMIT).map((sentence) => ({ text: sentence?.text, targets: sentence?.targets }));
}

export function periodDocumentPath(run) {
  return join(run.periodDirectory, documentFileOf(run.kind));
}

/** Writes the run's document whole, as the app may read it at any moment. */
export async function writePeriodDocument(run, { sources, chapters }) {
  const document = { schemaVersion: 1, kind: run.kind, period: run.period, builtAt: localIso(new Date()), window: run.window, sources, chapters };
  return writeSourceFile(periodDocumentPath(run), document);
}

/** One answer of the app's core by its path: `read` with the `answer`, or `not-read` with the reason. */
export async function readCore(path) {
  const address = `http://127.0.0.1:${process.env.ALFRED_PORT || DEFAULT_CORE_PORT}${path}`;
  try {
    const response = await fetch(address, { signal: AbortSignal.timeout(CORE_TIMEOUT_MILLISECONDS) });
    if (!response.ok) return { status: 'not-read', reason: `${address} answered ${response.status}` };
    return { status: 'read', answer: await response.json() };
  } catch (error) {
    return { status: 'not-read', reason: `${address} did not answer: ${error.cause?.code ?? error.cause?.message ?? error.message}` };
  }
}

/**
 * Reads the period's answers the core serves, `reads` naming each by the path after the period (`''` for the
 * document's own answer), into sources/served.json: each `read` with its `answer` or `not-read` with its reason.
 */
export async function readServedChapters(run, reads) {
  const periodRoute = `/api/${run.kind}-brief/${encodeURIComponent(run.period)}`;
  const answers = await Promise.all(Object.entries(reads).map(async ([name, path]) => [name, await readCore(path ? `${periodRoute}/${path}` : periodRoute)]));
  return writeSourceFile(join(run.periodDirectory, SERVED_FILE), { readAt: localIso(new Date()), chapters: Object.fromEntries(answers) });
}

/** The document's source line for what the core served: read only when every answer was. */
export function servedSource(name, served) {
  if (!served) return { name, status: 'not-read', reason: 'Not read yet: the core serves it once the document exists.' };
  const unread = Object.values(served.chapters).filter((chapter) => chapter.status !== 'read');
  return unread.length === 0 ? { name, status: 'read', reason: null } : { name, status: 'not-read', reason: unread.map((chapter) => chapter.reason).join('; ') };
}
