#!/usr/bin/env node
// Writes <week>/weekly-brief.json, the document the Alfred control center serves for the week: next week's calendar
// from the calendar gatherers' sources/personal.json and work.json, and the Agents chapter: the change summaries and the
// week's repeated failures from weekly-brief.judgement.json, which also assigns the calendars and holds the narration,
// merged with the work session's judged failures (sources/work-projects/work.json), and the review inbox's pending
// findings in the chapter's three lists (retro, unfinished, forgotten). A finding decided in an earlier week's brief is
// first recorded in the inbox, so it does not return. Once the document is written, reads
// the week's agent changes the core counts into sources/served.json, rewrites the document with them and checks it with
// the app's validator. Prints the changes without a summary, the findings, the problems, the validator's report and a
// summary line, and keeps the same report in weekly-brief.log. Exit code 2 when the document is invalid or could not be
// validated.
// Usage: weekly-brief.mjs <absolute week directory>
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { importMorningBrief } from './morning-brief.mjs';
import { reviewInbox } from './review-inbox.mjs';
import { WORK_RESULT_FILE } from './work-projects.mjs';

const { validateBrief } = await importMorningBrief('alfred-app.mjs');
const { briefItemId } = await importMorningBrief('brief-id.mjs');
const { calendarSchedule } = await importMorningBrief('calendar-schedule.mjs');
const { readNote } = await importMorningBrief('note-lines.mjs');
const {
  earlierDocumentPeriods, judgementFileOf, periodDocumentPath, periodNarration, readCore, readPeriodJson, readPeriodStart, readServedChapters, SERVED_FILE, servedSource,
  writePeriodDocument,
} = await importMorningBrief('period-brief.mjs');

const KIND = 'weekly';
const SERVED_READS = { 'agent-changes': 'agent-changes' };
const RETRO_SIGNALS_FILE = join('sources', 'retro-signals.json');
const AGREED_POINTS_INDEX_FILE = join('sources', 'agreed-points', 'index.json');
const SHORT_LENGTH = 60;
const MAX_RETRO_FINDINGS = 5;
const FIX_ACTION = { kind: 'action', label: 'Run the fix', icon: 'play' };
const BUILD_ACTION = { kind: 'action', label: 'Build it', icon: 'play' };
const SEEN = { kind: 'seen' };
const NARRATED_CHAPTERS = ['calendar', 'agents'];
const LOG_TAIL_LINES = 6;
// A finding decided in a brief is recorded in the inbox at the next build; a missed week is caught up this far back.
const DECISION_WEEKS = 4;
// A decision the core carried out or handed to its session can no longer be undone in the brief.
const SETTLED_STATES = ['done', 'handed-over'];
const INBOX_DECISION_OF = { seen: 'dismiss', action: 'approve', task: 'approve' };
// The Agents chapter's lists of the review inbox's pending findings. An unfinished point offers no session here: it is
// resumed in its own session, account and harness, which the unfinished-work skill does on an approved batch.
const INBOX_LISTS = [
  { kind: 'retro', becauseFields: ['Change'], logFields: ['Evidence', 'Cost'], sessionOf: retroSession, titleOf: (project, finding) => finding.title },
  { kind: 'unfinished', becauseFields: ['Evidence'], logFields: ['Session', 'Agreed'], sessionOf: () => null, titleOf: projectTitle },
  {
    kind: 'forgotten', becauseFields: ['Why it looks unbuilt', 'Why it looks partial', 'Why it looks unclear', 'Missing part'], logFields: ['Session', 'Agreed'],
    sessionOf: forgottenSession, titleOf: projectTitle,
  },
];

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
const workProjects = await readPeriodJson(join(weekDirectory, WORK_RESULT_FILE), problems);
const workData = workProjects?.status === 'ok' ? (workProjects.data ?? {}) : null;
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

function workProjectsSource() {
  const name = 'Work projects';
  if (!workProjects) return { name, status: 'not-read', reason: 'The work session left no sources/work-projects/work.json.' };
  if (!workData) return { name, status: 'not-read', reason: workProjects.reason ?? 'The work session failed.' };
  return { name, status: 'read', reason: null };
}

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

// The week's repeated failures as judged, the work session's merged in, the costliest kept. A failure's signature names it
// across rebuilds.
async function judgedRetroOf(chapterProblems) {
  const findings = new Map();
  const judged = [judgement.retro, workData?.retro].flatMap((list) => (Array.isArray(list) ? list : []));
  for (const finding of judged) await addFinding(findings, finding, chapterProblems);
  const costliestFirst = [...findings.values()].sort((first, second) => (second.minutesLost ?? 0) - (first.minutesLost ?? 0));
  const cut = costliestFirst.slice(MAX_RETRO_FINDINGS);
  if (cut.length) chapterProblems.push(`More than ${MAX_RETRO_FINDINGS} retro findings; left out the least costly: ${cut.map((finding) => `"${finding.title}"`).join(', ')}.`);
  return costliestFirst.slice(0, MAX_RETRO_FINDINGS);
}

async function addFinding(findings, finding, chapterProblems) {
  const label = 'Retro finding';
  const title = text(finding?.title);
  const signature = text(finding?.signature);
  if (!title || !signature) {
    chapterProblems.push(`A retro finding has no title or signature; left out: ${JSON.stringify(finding)?.slice(0, SHORT_LENGTH)}.`);
    return;
  }
  const id = briefItemId('retro', signature);
  if (findings.has(id)) {
    chapterProblems.push(`${label} "${title}" repeats the signature of "${findings.get(id).title}"; left out.`);
    return;
  }
  const fixProject = text(finding.fix?.projectName);
  const fixPrompt = text(finding.fix?.prompt);
  if (finding.fix && (!fixProject || !fixPrompt)) chapterProblems.push(`${label} "${title}" has a fix without a projectName and prompt; the fix is left out.`);
  const options = [
    ...(fixProject && fixPrompt ? [{ ...FIX_ACTION, execution: { kind: 'session', projectName: fixProject, prompt: fixPrompt } }] : []),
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

const fieldOf = (finding, name) => text(finding.fields?.[name]);
const oneLine = (value) => value.replace(/\s+/g, ' ').trim();

function projectTitle(project, finding) {
  return `${project}: ${finding.title}`;
}

// A retro finding names the project that repairs it; without one, no session can be offered.
function retroSession(project, finding) {
  const owner = fieldOf(finding, 'Owner');
  const change = fieldOf(finding, 'Change');
  if (!owner || !change) return null;
  const verify = fieldOf(finding, 'Verify');
  const prompt = [
    `Repair a recurring failure the retro found (review inbox ${finding.id}): ${finding.title}.`,
    `Change: ${oneLine(change)}`,
    ...(verify ? [`Verify: ${oneLine(verify)}`] : []),
    'Check first that it still happens.',
  ].join('\n');
  return { ...FIX_ACTION, execution: { kind: 'session', projectName: owner, prompt } };
}

function forgottenSession(project, finding) {
  const prompt = [
    `Build what was agreed and never delivered (review inbox ${finding.id}): ${finding.title}.`,
    ...['Session', 'Agreed'].filter((name) => fieldOf(finding, name)).map((name) => `${name}: ${oneLine(fieldOf(finding, name))}`),
    'Check the default branch first: it may be built since.',
  ].join('\n');
  return { ...BUILD_ACTION, execution: { kind: 'session', projectName: project, prompt } };
}

const inboxItemId = (project, finding) => briefItemId(finding.kind, project.toLowerCase(), finding.id);

// The app suggests a choice only for a retro finding the inbox recommends; every other finding waits for its own decision.
function inboxItem(list, project, finding) {
  const because = list.becauseFields.map((name) => fieldOf(finding, name)).find(Boolean);
  const session = list.sessionOf(project, finding);
  return {
    id: inboxItemId(project, finding),
    short: shorten(finding.title),
    link: null,
    title: list.titleOf(project, finding),
    because: because ? oneLine(because) : null,
    minutesLost: null,
    file: null,
    logTail: list.logFields.flatMap((name) => fieldOf(finding, name).split('\n')).map((line) => line.trim()).filter(Boolean).slice(0, LOG_TAIL_LINES),
    ...(list.kind === 'retro' && finding.recommended !== true ? { recommended: false } : {}),
    options: [...(session ? [session] : []), SEEN],
  };
}

// Records in the inbox what earlier weeks' briefs decided: Seen dismisses a finding, a session or a task approves it.
async function recordBriefDecisions(pendingByItemId, inboxProblems) {
  let recorded = 0;
  const weeks = (await earlierDocumentPeriods(dirname(weekDirectory), KIND, run.period)).slice(-DECISION_WEEKS);
  for (const week of pendingByItemId.size > 0 ? weeks : []) {
    const read = await readCore(`/api/${KIND}-brief/${encodeURIComponent(week)}/decisions`);
    if (read.status !== 'read') {
      inboxProblems.push(`The decisions of ${week} were not read (${read.reason}); a finding decided there shows again.`);
      continue;
    }
    for (const decision of Array.isArray(read.answer?.decisions) ? read.answer.decisions : []) {
      const pending = pendingByItemId.get(decision.itemId);
      const inboxDecision = INBOX_DECISION_OF[decision.choice?.kind];
      if (!pending || !inboxDecision || !SETTLED_STATES.includes(decision.processedState)) continue;
      await reviewInbox.decideFindings(pending.project, [pending.finding.id], inboxDecision, { action: `${decision.choice.kind} in the weekly brief ${week}` });
      pendingByItemId.delete(decision.itemId);
      recorded += 1;
    }
  }
  return recorded;
}

// The inbox's pending findings by list, what blocks work first, after the earlier briefs' decisions are recorded.
async function inboxFindings(inboxProblems) {
  const lists = Object.fromEntries(INBOX_LISTS.map((list) => [list.kind, []]));
  try {
    const pendingByItemId = new Map((await reviewInbox.findingsOf()).flatMap(({ project, items }) => items.map((finding) => [inboxItemId(project, finding), { project, finding }])));
    const recorded = await recordBriefDecisions(pendingByItemId, inboxProblems);
    for (const { project, finding } of [...pendingByItemId.values()].sort((first, second) => reviewInbox.listOrder(first.finding, second.finding))) {
      const list = INBOX_LISTS.find((candidate) => candidate.kind === finding.kind);
      if (list) lists[list.kind].push(inboxItem(list, project, finding));
    }
    return { lists, recorded, source: { name: 'Review inbox', status: 'read', reason: null } };
  } catch (error) {
    return { lists, recorded: 0, source: { name: 'Review inbox', status: 'not-read', reason: error.message } };
  }
}

function checkNarrationTargets(chapters, chapterProblems) {
  const targets = {
    calendar: new Set(chapters.calendar.days.map((calendarDay) => calendarDay.date)),
    agents: new Set([...chapters.agents.changes.map((change) => change.id), ...INBOX_LISTS.flatMap((list) => chapters.agents[list.kind]).map((finding) => finding.id)]),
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
    agents: {
      narration: periodNarration(judgement, 'agents', chapterProblems),
      changes: changesOf(servedChanges(served), chapterProblems),
      ...inbox.lists,
      retro: [...(await judgedRetroOf(chapterProblems)), ...inbox.lists.retro],
    },
  };
  checkNarrationTargets(chapters, chapterProblems);
  return {
    sources: [
      ...[personal, work].map(({ name, status, reason }) => ({ name, status, reason })),
      servedSource('Agent changes', served),
      retroSource(),
      agreedPointsSource(),
      workProjectsSource(),
      inbox.source,
    ],
    chapters,
  };
}

const inbox = await inboxFindings(problems);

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
const findingLines = (kind) => document.chapters.agents[kind].map((finding) => `  ${finding.id}  ${finding.title}  [${finding.options.map((option) => option.kind).join(', ')}]`);
const inboxLine = inbox.source.status === 'read'
  ? `${INBOX_LISTS.map((list) => `${inbox.lists[list.kind].length} ${list.kind}`).join(', ')} pending; ${inbox.recorded} decided in earlier briefs recorded`
  : `not read (${inbox.source.reason})`;
const listOf = (values) => texts(values).join(', ') || 'none';
const workLine = workData
  ? `audited ${listOf(workData.audited)}; left out ${listOf(workData.leftOut)}; gaps: ${listOf(workData.gaps)}; problems: ${listOf(workData.problems)}`
  : `not read (${workProjectsSource().reason})`;
const report = [
  `Wrote ${documentPath} for ${run.period} (${run.window.start} to ${run.window.end})`,
  `Calendar days: ${run.calendarDays.join(', ')}; ${document.sources.slice(0, 2).map((source) => `${source.name} ${source.status === 'read' ? 'read' : `not read (${source.reason})`}`).join('; ')}`,
  `Retro signals: ${retroSignals ? join(weekDirectory, RETRO_SIGNALS_FILE) : 'none; run brief:retro-signals'}`,
  `Agreed points: ${agreedPoints ? join(weekDirectory, AGREED_POINTS_INDEX_FILE) : 'none; run brief:agreed-points'}`,
  `Work projects: ${workLine}`,
  `Changes without a summary (the core's rows are in ${join(weekDirectory, SERVED_FILE)}):\n${changeLines.join('\n') || '  none'}`,
  `Review inbox: ${inboxLine}`,
  ...INBOX_LISTS.map((list) => `${list.kind[0].toUpperCase()}${list.kind.slice(1)} findings:\n${findingLines(list.kind).join('\n') || '  none'}`),
  `Problems:\n${problems.map((problem) => `  ${problem}`).join('\n') || '  none'}`,
  validation.report,
  `Summary: ${unsummarised.length} change${unsummarised.length === 1 ? '' : 's'} without a summary; the document is ${validation.valid ? 'valid' : 'not valid'}.`,
].join('\n');
await writeFile(join(weekDirectory, 'weekly-brief.log'), `${report}\n`);
console.log(report);
process.exit(validation.valid ? 0 : 2);
