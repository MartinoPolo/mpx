#!/usr/bin/env node
// Writes <week>/weekly-brief.json, the document the Alfred control center serves for the week: next week's calendar
// from the calendar gatherers' sources/personal.json and work.json, and the Agents chapter's change summaries and retro
// findings, the repeated failures and the forgotten points, from weekly-brief.judgement.json, which also assigns the
// calendars and holds the narration. Once the document
// is written, reads the week's agent changes the core counts into sources/served.json, rewrites the document with them
// and checks it with the app's validator. Prints the changes without a summary, the retro findings, the problems, the
// validator's report and a summary line, and keeps the same report in weekly-brief.log. Exit code 2 when the document
// is invalid or could not be validated.
// Usage: weekly-brief.mjs <absolute week directory>
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { importMorningBrief } from './morning-brief.mjs';

const { validateBrief } = await importMorningBrief('alfred-app.mjs');
const { briefItemId } = await importMorningBrief('brief-id.mjs');
const { calendarSchedule } = await importMorningBrief('calendar-schedule.mjs');
const { readNote } = await importMorningBrief('note-lines.mjs');
const {
  judgementFileOf, periodDocumentPath, periodNarration, readPeriodJson, readPeriodStart, readServedChapters, SERVED_FILE, servedSource, writePeriodDocument,
} = await importMorningBrief('period-brief.mjs');

const KIND = 'weekly';
const SERVED_READS = { 'agent-changes': 'agent-changes' };
const RETRO_SIGNALS_FILE = join('sources', 'retro-signals.json');
const AGREED_POINTS_INDEX_FILE = join('sources', 'agreed-points', 'index.json');
const SHORT_LENGTH = 60;
const FIX_ACTION = { kind: 'action', label: 'Run the fix', icon: 'play' };
const BUILD_ACTION = { kind: 'action', label: 'Build it', icon: 'play' };
const SEEN = { kind: 'seen' };
const NARRATED_CHAPTERS = ['calendar', 'agents'];

const [weekDirectory, ...extraArguments] = process.argv.slice(2);
if (!weekDirectory || !isAbsolute(weekDirectory) || extraArguments.length > 0) {
  console.error('Usage: weekly-brief.mjs <absolute week directory>');
  process.exit(1);
}
let run;
try {
  run = await readPeriodStart(weekDirectory, KIND);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const problems = [];
const judgement = (await readPeriodJson(join(weekDirectory, judgementFileOf(KIND)), problems)) ?? {};
const personal = gathererResult(await readPeriodJson(join(weekDirectory, 'sources', 'personal.json'), problems), 'Personal calendar');
const work = gathererResult(await readPeriodJson(join(weekDirectory, 'sources', 'work.json'), problems), 'Work calendar');
const retroSignals = await readPeriodJson(join(weekDirectory, RETRO_SIGNALS_FILE), problems);
const agreedPoints = await readPeriodJson(join(weekDirectory, AGREED_POINTS_INDEX_FILE), problems);
const vaultDirectory = process.env.MPX_OBSIDIAN_VAULT;

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const shorten = (value) => (value.length > SHORT_LENGTH ? `${value.slice(0, SHORT_LENGTH - 1)}…` : value);
const texts = (values) => (Array.isArray(values) ? values.map(text).filter(Boolean) : []);

function gathererResult(record, name) {
  if (!record) return { name, data: undefined, status: 'not-read', reason: 'The calendar gatherer left no result.' };
  if (record.status !== 'ok') return { name, data: undefined, status: 'not-read', reason: record.reason ?? 'The calendar gatherer failed.' };
  return { name, data: record.data ?? {}, status: 'read', reason: null };
}

function servedChanges(served) {
  const answer = served?.chapters['agent-changes'];
  return answer?.status === 'read' && answer.answer?.available ? answer.answer.chapter.changes : null;
}

function retroSource() {
  const name = 'Agent transcripts';
  if (!retroSignals) return { name, status: 'not-read', reason: 'brief:retro-signals wrote no sources/retro-signals.json.' };
  return { name, status: 'read', reason: null };
}

function agreedPointsSource() {
  const name = 'Agreed points';
  if (!agreedPoints) return { name, status: 'not-read', reason: 'brief:agreed-points wrote no sources/agreed-points/index.json.' };
  return { name, status: 'read', reason: null };
}

// The retro tab's two kinds of finding. A failure's signature names it across rebuilds; a forgotten point is named by
// its project and point, and its session builds the point in that project.
const FINDING_KINDS = [
  {
    label: 'Retro finding',
    naming: 'title or signature',
    entries: () => judgement.retro,
    signatureOf: (finding) => text(finding?.signature),
    fixProjectOf: (finding) => text(finding.fix?.projectName),
    action: FIX_ACTION,
  },
  {
    label: 'Forgotten point',
    naming: 'title, project or point',
    entries: () => judgement.forgotten,
    signatureOf: (finding) => (text(finding?.project) && text(finding?.point) ? `forgotten ${text(finding.project)}: ${text(finding.point)}` : ''),
    fixProjectOf: (finding) => text(finding.fix?.projectName) || text(finding.project),
    action: BUILD_ACTION,
  },
];

// The judged summary of each change the core counts; without the core's changes, every judged one is kept.
function changesOf(changeRows, chapterProblems) {
  const summaries = judgement.changes ?? {};
  const knownIds = changeRows ? new Set(changeRows.map((change) => change.id)) : null;
  const unknownIds = Object.keys(summaries).filter((id) => knownIds && !knownIds.has(id));
  if (unknownIds.length) chapterProblems.push(`The judgement summarises changes the core does not count this week: ${unknownIds.join(', ')}; left out.`);
  return Object.entries(summaries)
    .filter(([id]) => !knownIds || knownIds.has(id))
    .flatMap(([id, summary]) => {
      const overview = text(summary?.overview);
      if (!overview) {
        chapterProblems.push(`Change ${id} has no overview; left out.`);
        return [];
      }
      return [{ id, overview, summary: texts(summary.summary) }];
    });
}

async function headingsOf(notePath) {
  const noteText = await readFile(join(vaultDirectory, notePath), 'utf8').catch(() => undefined);
  return noteText === undefined ? undefined : readNote(noteText).filter((entry) => entry.kind === 'heading').map((entry) => entry.text);
}

// A finding's task goes under an existing heading of a vault note, as the app appends it there.
async function taskOption(task, label, title, chapterProblems) {
  if (!task) return [];
  const destination = { notePath: text(task.destination?.notePath), heading: text(task.destination?.heading) };
  const priority = [1, 2, 3, 4, 5].includes(task.priority) ? task.priority : null;
  if (!destination.notePath.endsWith('.md') || !destination.heading) {
    chapterProblems.push(`${label} "${title}" has a task without a note and heading; the task is left out.`);
    return [];
  }
  if (vaultDirectory) {
    const headings = await headingsOf(destination.notePath);
    if (!headings?.includes(destination.heading)) {
      chapterProblems.push(`${label} "${title}": ${destination.notePath} has no heading "${destination.heading}"; the task is left out.`);
      return [];
    }
  }
  return [{ kind: 'task', title: text(task.title) || title, destination, priority }];
}

async function retroOf(chapterProblems) {
  const findings = new Map();
  for (const findingKind of FINDING_KINDS) {
    const entries = findingKind.entries();
    for (const finding of Array.isArray(entries) ? entries : []) await addFinding(findings, findingKind, finding, chapterProblems);
  }
  return [...findings.values()];
}

async function addFinding(findings, { label, naming, signatureOf, fixProjectOf, action }, finding, chapterProblems) {
  const title = text(finding?.title);
  const signature = signatureOf(finding);
  if (!title || !signature) {
    chapterProblems.push(`A ${label.toLowerCase()} has no ${naming}; left out: ${JSON.stringify(finding)?.slice(0, SHORT_LENGTH)}.`);
    return;
  }
  const id = briefItemId('retro', signature);
  if (findings.has(id)) {
    chapterProblems.push(`${label} "${title}" repeats the signature of "${findings.get(id).title}"; left out.`);
    return;
  }
  const fixProject = fixProjectOf(finding);
  const fixPrompt = text(finding.fix?.prompt);
  if (finding.fix && (!fixProject || !fixPrompt)) chapterProblems.push(`${label} "${title}" has a fix without a projectName and prompt; the fix is left out.`);
  const options = [
    ...(fixProject && fixPrompt ? [{ ...action, execution: { kind: 'session', projectName: fixProject, prompt: fixPrompt } }] : []),
    ...(await taskOption(finding.task, label, title, chapterProblems)),
    SEEN,
  ];
  const because = text(finding.because) || null;
  findings.set(id, {
    id,
    short: shorten(because ?? title),
    link: null,
    title,
    because,
    minutesLost: Number.isInteger(finding.minutesLost) && finding.minutesLost >= 1 ? finding.minutesLost : null,
    file: text(finding.file) || null,
    logTail: texts(finding.logTail),
    options,
  });
}

function checkNarrationTargets(chapters, chapterProblems) {
  const targets = {
    calendar: new Set(chapters.calendar.days.map((calendarDay) => calendarDay.date)),
    agents: new Set([...chapters.agents.changes.map((change) => change.id), ...chapters.agents.retro.map((finding) => finding.id)]),
  };
  for (const chapterName of NARRATED_CHAPTERS) {
    const unknown = chapters[chapterName].narration.flatMap((sentence) => sentence.targets ?? []).filter((target) => !targets[chapterName].has(target));
    if (unknown.length) chapterProblems.push(`${chapterName} narration targets nothing on the page: ${unknown.join(', ')}.`);
  }
  const unknownChapters = Object.keys(judgement.narration ?? {}).filter((chapterName) => !NARRATED_CHAPTERS.includes(chapterName));
  if (unknownChapters.length) chapterProblems.push(`The judgement narrates chapters the document does not have: ${unknownChapters.join(', ')}.`);
}

async function documentOf(served, chapterProblems) {
  const schedule = calendarSchedule({
    personal: personal.data, work: work.data, dates: run.calendarDays, assignments: judgement.calendars, calendarNames: judgement.calendarNames, problems: chapterProblems,
  });
  const chapters = {
    calendar: { narration: periodNarration(judgement, 'calendar', chapterProblems), ...schedule },
    agents: { narration: periodNarration(judgement, 'agents', chapterProblems), changes: changesOf(servedChanges(served), chapterProblems), retro: await retroOf(chapterProblems) },
  };
  checkNarrationTargets(chapters, chapterProblems);
  return {
    sources: [
      ...[personal, work].map(({ name, status, reason }) => ({ name, status, reason })),
      servedSource('Agent changes', served),
      retroSource(),
      agreedPointsSource(),
    ],
    chapters,
  };
}

// The core may serve the week's changes only once its document exists, so the document is written before the read and
// again after it.
await writePeriodDocument(run, await documentOf(await readPeriodJson(join(weekDirectory, SERVED_FILE), []), []));
const served = await readServedChapters(run, SERVED_READS);
const document = await writePeriodDocument(run, await documentOf(served, problems));
const documentPath = periodDocumentPath(run);
const validation = validateBrief(documentPath, KIND);

const changeRows = servedChanges(served);
const summarisedIds = new Set(document.chapters.agents.changes.map((change) => change.id));
const unsummarised = (changeRows ?? []).filter((change) => !summarisedIds.has(change.id));
const changeLines = changeRows
  ? unsummarised.map((change) => `  ${change.id}  ${change.name}, ${change.state}, +${change.linesAdded} -${change.linesRemoved}`)
  : [`  not read: ${served.chapters['agent-changes'].reason ?? 'the core answered without them'}`];
const retroLines = document.chapters.agents.retro.map((finding) => `  ${finding.id}  ${finding.title}  [${finding.options.map((option) => option.kind).join(', ')}]`);
const report = [
  `Wrote ${documentPath} for ${run.period} (${run.window.start} to ${run.window.end})`,
  `Calendar days: ${run.calendarDays.join(', ')}; ${document.sources.slice(0, 2).map((source) => `${source.name} ${source.status === 'read' ? 'read' : `not read (${source.reason})`}`).join('; ')}`,
  `Retro signals: ${retroSignals ? join(weekDirectory, RETRO_SIGNALS_FILE) : 'none; run brief:retro-signals'}`,
  `Agreed points: ${agreedPoints ? join(weekDirectory, AGREED_POINTS_INDEX_FILE) : 'none; run brief:agreed-points'}`,
  `Changes without a summary (the core's rows are in ${join(weekDirectory, SERVED_FILE)}):\n${changeLines.join('\n') || '  none'}`,
  `Retro findings:\n${retroLines.join('\n') || '  none'}`,
  `Problems:\n${problems.map((problem) => `  ${problem}`).join('\n') || '  none'}`,
  validation.report,
  `Summary: ${unsummarised.length} change${unsummarised.length === 1 ? '' : 's'} without a summary; the document is ${validation.valid ? 'valid' : 'not valid'}.`,
].join('\n');
await writeFile(join(weekDirectory, 'weekly-brief.log'), `${report}\n`);
console.log(report);
process.exit(validation.valid ? 0 : 2);
