#!/usr/bin/env node
// The review inbox: the findings of the retro, unfinished-work and forgotten-work skills that wait for the user's
// decision, and the forgotten-work audit's checkpoints. One JSON file per project under $MPX_AI_RETAINED/review-inbox
// (MPX_REVIEW_INBOX overrides the folder). Nothing here calls a model, files an Issue, edits a note or starts a session:
// a finding only changes state through `decide`, and every command writes the file at once.
//
//   add --kind retro|unfinished|forgotten --project <name> --report <file>
//       reads the report's `### <class>: <title>` blocks and keeps a copy of the report beside the inbox, since run
//       folders are disposable; a finding already known keeps its decision
//   list [--project <name>] [--kind <kind>] [--status pending|approved|dismissed|done|settled|all] [--json]
//   decide --project <name> --ids <id>[,<id>...] --decision approve|dismiss|done|reopen [--action <text>] [--note <text>]
//   unassessed --part personal|work [--index <agreed-points index.json>] [--max <n>] [--json]
//       the pending findings no agent has assessed since they changed, of personal or of work projects only; the other
//       part is given as a count, and a project found in neither place as unknown
//   assess --project <name> --from <assessments.json>
//       records an agent's assessments of pending findings: a verdict that waits for the user, or a settled finding,
//       which leaves the list with its evidence and returns with `decide --decision reopen` or with new evidence
//   outcome --project <name> --from <outcomes.json>
//       records what became of findings an agent built, took back or left; the state and the number shown are worked out
//       here (outcome.mjs). A finding is found by its id under any project; --help prints the file's shape
//   checkpoint --project <name> --index <agreed-points index.json>
//       records the index's window and sessions as audited
//   unaudited --project <name> --index <agreed-points index.json> [--json]
//       the index's sessions never audited, active since their audit, or named by a finding done since it
//   unaudited --index <agreed-points index.json> [--max-projects <n>] [--json]
//       the index's projects with such sessions, most first: the ones one run audits and the ones it leaves out
//   coverage [--project <name>]
//       the audited windows, the days between them that no audit covered, and the sessions read only in part
//
// Exit code 0 on success, 2 on wrong usage, 1 on failure with one line on standard error.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { judgeOutcome, OUTCOME_HELP, readOutcome, readSessionCount, recountWindows, RESULT_STATES, takeBackAssessment } from './outcome.mjs';

export { recountWindows, RESULT_STATES };

const USAGE = [
  'Usage: review-inbox.mjs add --kind retro|unfinished|forgotten --project <name> --report <file>',
  '       review-inbox.mjs list [--project <name>] [--kind <kind>] [--status pending|approved|dismissed|done|settled|all] [--json]',
  '       review-inbox.mjs decide --project <name> --ids <id>[,<id>...] --decision approve|dismiss|done|reopen [--action <text>] [--note <text>]',
  '       review-inbox.mjs unassessed --part personal|work [--index <agreed-points index.json>] [--max <n>] [--json]',
  '       review-inbox.mjs assess --project <name> --from <assessments.json>',
  '       review-inbox.mjs outcome --project <name> --from <outcomes.json>',
  '       review-inbox.mjs checkpoint --project <name> --index <agreed-points index.json>',
  '       review-inbox.mjs unaudited --project <name> --index <agreed-points index.json> [--json]',
  '       review-inbox.mjs unaudited --index <agreed-points index.json> [--max-projects <n>] [--json]',
  '       review-inbox.mjs coverage [--project <name>]',
].join('\n');
const USAGE_EXIT_CODE = 2;
const FAILURE_EXIT_CODE = 1;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;

const KIND_LETTER = { retro: 'R', unfinished: 'U', forgotten: 'F' };
const STATUS_AFTER = { approve: 'approved', dismiss: 'dismissed', done: 'done', reopen: 'pending' };
const STATUSES = ['pending', 'approved', 'dismissed', 'done', 'settled'];
export const VERDICTS = ['implement', 'drop', 'yours'];
export const EFFORTS = ['small', 'medium', 'large'];
export const MEASURE_BASES = ['measured', 'estimate'];
// Why an agent closes a finding itself.
export const SETTLE_REASONS = ['built', 'replaced', 'not-worth-it', 'once'];
// What an agent says of a change it could make alone: that it can be taken back, that its effect can be measured, and that
// it is a plain technical fix, which spends nothing and touches no instruction, wording, look or other choice of the user.
export const SAFETY_MARKS = ['reversible', 'measurable', 'technical'];
const MAX_VALUE = 100;
const PARTS = ['personal', 'work'];
const UNKNOWN_PART = 'unknown';
// A finding of these classes needs no decision: the work is under way or already recorded.
const CLASSES_WITHOUT_DECISION = new Set(['IN FLIGHT', 'TRACKED', 'BUILT']);
// The order a list shows: what blocks work first, then what the user reported or asked for, then the unclear.
const CLASS_ORDER = ['WAITING', 'UNBUILT', 'PARTIAL', 'UNCLEAR'];
const FINDING_HEADING = /^#{3,4} ([^:#]{2,40}): (.+)$/;
const ANY_HEADING = /^#{1,6} /;
const FIELD_LINE = /^- ([A-Z][A-Za-z ]{1,30}): ?(.*)$/;
const SESSION_ID = /\(([0-9a-f]{8}(?:(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?)[,)]/g;
const SESSION_ID_PREFIX_LENGTH = 8;

class UsageError extends Error {}
class InboxFailure extends Error {}

function inboxFolder() {
  const folder = process.env.MPX_REVIEW_INBOX || (process.env.MPX_AI_RETAINED && join(process.env.MPX_AI_RETAINED, 'review-inbox'));
  if (!folder || !isAbsolute(folder)) throw new InboxFailure('Set MPX_AI_RETAINED (or MPX_REVIEW_INBOX) to an absolute folder.');
  return folder;
}

const projectSlug = (project) => project.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
const projectFile = (project) => join(inboxFolder(), `${projectSlug(project)}.json`);
const normalise = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function findingId(kind, project, title) {
  const digest = createHash('sha1').update(`${kind}|${project.toLowerCase()}|${normalise(title)}`).digest('hex');
  return `${KIND_LETTER[kind]}-${digest.slice(0, 6)}`;
}

/** The findings of a report: every `### <class>: <title>` block with its `- Key: value` lines, continuation lines kept. */
export function parseReport(reportText) {
  const findings = [];
  let finding = null;
  let fieldName = null;
  for (const line of reportText.split(/\r?\n/)) {
    const heading = FINDING_HEADING.exec(line);
    if (heading) {
      finding = { class: heading[1].trim(), title: heading[2].trim(), fields: {} };
      fieldName = null;
      findings.push(finding);
      continue;
    }
    if (ANY_HEADING.test(line)) {
      finding = null;
      continue;
    }
    if (!finding) continue;
    const field = FIELD_LINE.exec(line);
    if (field) {
      fieldName = field[1];
      finding.fields[fieldName] = field[2].trim();
    } else if (fieldName && line.trim()) {
      finding.fields[fieldName] = `${finding.fields[fieldName]}\n${line.trimEnd()}`.trim();
    }
  }
  return findings;
}

/** The findings that need a decision. A retro names its own kinds of change; the other reports use the fixed classes. */
export function findingsToDecide(kind, findings) {
  return findings.filter((found) => (kind === 'retro' ? !CLASSES_WITHOUT_DECISION.has(found.class.toUpperCase()) : CLASS_ORDER.includes(found.class.toUpperCase())));
}

function sessionIdsOf(fields) {
  const text = `${fields.Session ?? ''}\n${fields.Evidence ?? ''}`;
  return [...new Set([...text.matchAll(SESSION_ID)].map((match) => match[1]))];
}

function recommendationOf(fields) {
  const answer = (fields.Recommended ?? '').trim().toLowerCase();
  if (answer.startsWith('yes')) return true;
  if (answer.startsWith('no')) return false;
  return null;
}

async function readProject(project) {
  try {
    const stored = JSON.parse(await readFile(projectFile(project), 'utf8'));
    return { project: stored.project ?? project, ...(stored.folder ? { folder: stored.folder } : {}), items: stored.items ?? [], audit: { windows: stored.audit?.windows ?? [], sessions: stored.audit?.sessions ?? {} } };
  } catch (error) {
    if (error.code === 'ENOENT') return { project, items: [], audit: { windows: [], sessions: {} } };
    throw new InboxFailure(`${projectFile(project)} cannot be read: ${error.message}`);
  }
}

async function writeProject(stored) {
  const file = projectFile(stored.project);
  await mkdir(inboxFolder(), { recursive: true });
  // A reader never sees half a file: the app and a voice review may read while a skill writes.
  const temporaryFile = `${file}.${process.pid}.tmp`;
  await writeFile(temporaryFile, `${JSON.stringify(stored, null, 1)}\n`);
  await rename(temporaryFile, file);
}

async function storedProjects(project) {
  if (project) return [await readProject(project)];
  let names;
  try {
    names = (await readdir(inboxFolder())).filter((name) => name.endsWith('.json'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return Promise.all(names.sort().map((name) => readProject(name.slice(0, -'.json'.length))));
}

/** New evidence makes an agent's assessment stale, unless it only confirms that a change did not help; the user's own decision stands. */
function forgetAssessment(item) {
  if (item.assessment?.takesBack) return;
  delete item.assessment;
  if (item.status !== 'settled') return;
  item.status = 'pending';
  delete item.decision;
}

export function mergeFindings(stored, kind, findings, reportPath, day) {
  const added = [];
  const known = [];
  for (const found of findings) {
    const id = findingId(kind, stored.project, found.title);
    const existing = stored.items.find((item) => item.id === id);
    if (existing) {
      if (JSON.stringify(existing.fields) !== JSON.stringify(found.fields)) forgetAssessment(existing);
      Object.assign(existing, { class: found.class, fields: found.fields, lastSeen: day, sessionIds: sessionIdsOf(found.fields), recommended: recommendationOf(found.fields) });
      if (!existing.reports.includes(reportPath)) existing.reports.push(reportPath);
      known.push(existing);
      continue;
    }
    const item = {
      id, kind, class: found.class, title: found.title, fields: found.fields, sessionIds: sessionIdsOf(found.fields),
      recommended: recommendationOf(found.fields), status: 'pending', firstSeen: day, lastSeen: day, reports: [reportPath],
    };
    stored.items.push(item);
    added.push(item);
  }
  return { added, known };
}

const classRank = (item) => {
  const rank = CLASS_ORDER.indexOf(item.class.toUpperCase());
  return rank === -1 ? CLASS_ORDER.length : rank;
};

// Findings equal in class and day keep their report's order, which the skills rank by value.
export const listOrder = (first, second) => classRank(first) - classRank(second) || first.firstSeen.localeCompare(second.firstSeen);

function readOptions(commandArguments, valueOptions, flagOptions = []) {
  const options = {};
  for (let index = 0; index < commandArguments.length; index += 1) {
    const name = commandArguments[index].replace(/^--/, '');
    if (!commandArguments[index].startsWith('--')) throw new UsageError(`Unexpected argument "${commandArguments[index]}".`);
    if (flagOptions.includes(name)) options[name] = true;
    else if (valueOptions.includes(name) && commandArguments[index + 1] !== undefined) options[name] = commandArguments[(index += 1)];
    else throw new UsageError(`Unknown or incomplete option "--${name}".`);
  }
  return options;
}

function required(options, names) {
  for (const name of names) if (!options[name]) throw new UsageError(`--${name} is required.`);
}

/** Copies the report beside the inbox under its day and kind; the same report added twice is kept once. */
async function keepReport(reportFile, reportText, project, kind, day) {
  const folder = join(inboxFolder(), 'reports', projectSlug(project));
  await mkdir(folder, { recursive: true });
  for (let copy = 1; ; copy += 1) {
    const keptFile = join(folder, `${day}-${kind}${copy === 1 ? '' : `-${copy}`}.md`);
    const keptText = await readFile(keptFile, 'utf8').catch(() => null);
    if (keptText === reportText) return keptFile;
    if (keptText === null) {
      await copyFile(reportFile, keptFile);
      return keptFile;
    }
  }
}

async function addCommand(commandArguments) {
  const options = readOptions(commandArguments, ['kind', 'project', 'report']);
  required(options, ['kind', 'project', 'report']);
  if (!KIND_LETTER[options.kind]) throw new UsageError(`--kind is retro, unfinished or forgotten, not "${options.kind}".`);
  let reportText;
  let reportDay;
  try {
    reportText = await readFile(options.report, 'utf8');
    reportDay = (await stat(options.report)).mtime.toISOString().slice(0, 10);
  } catch (error) {
    throw new InboxFailure(`${options.report} cannot be read: ${error.message}`);
  }
  const stored = await readProject(options.project);
  const keptReport = await keepReport(options.report, reportText, stored.project, options.kind, reportDay);
  const { added, known } = mergeFindings(stored, options.kind, findingsToDecide(options.kind, parseReport(reportText)), keptReport, reportDay);
  await writeProject(stored);
  const decided = known.filter((item) => item.status !== 'pending').length;
  console.log(`${stored.project}: ${added.length} added, ${known.length} already known (${decided} decided); ${stored.items.filter((item) => item.status === 'pending').length} pending.`);
  for (const item of added) console.log(`${item.id} [${item.class}] ${item.title}`);
}

/** The findings of one project, or of every project that has any, each project's in the order a list shows them. */
export async function findingsOf({ project, kind, status = 'pending' } = {}) {
  return (await storedProjects(project)).map((stored) => ({
    project: stored.project,
    items: stored.items.filter((item) => (status === 'all' || item.status === status) && (!kind || item.kind === kind)).sort(listOrder),
  })).filter((stored) => stored.items.length > 0);
}

/** Records one decision on findings of a project and answers the project's name as stored and what still waits. */
export async function decideFindings(project, ids, decision, { action, note } = {}) {
  const stored = await readProject(project);
  const unknown = ids.filter((id) => !stored.items.some((item) => item.id === id));
  if (unknown.length > 0) throw new InboxFailure(`${stored.project} has no finding ${unknown.join(', ')}.`);
  for (const item of stored.items.filter((candidate) => ids.includes(candidate.id))) {
    // A reopened finding is assessed again, or the next list would settle it unseen.
    if (decision === 'reopen') delete item.assessment;
    item.status = STATUS_AFTER[decision];
    item.decision = { decision, at: new Date().toISOString(), ...(action ? { action } : {}), ...(note ? { note } : {}) };
  }
  await writeProject(stored);
  return { project: stored.project, pending: stored.items.filter((item) => item.status === 'pending').length };
}

const comparablePath = (path) => {
  const trimmed = path.replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
};

/** True for a folder under `workRoot`, the rule that requires the work account there. */
export function isWorkFolder(folder, workRoot) {
  if (typeof folder !== 'string' || !folder) return false;
  const path = comparablePath(folder);
  const root = comparablePath(workRoot);
  return path === root || path.startsWith(`${root}/`);
}

/** The folders directly under `root`, by project slug. */
async function foldersUnder(root) {
  const entries = root ? await readdir(root, { withFileTypes: true }).catch(() => []) : [];
  return entries.filter((entry) => entry.isDirectory()).map((entry) => [projectSlug(entry.name), join(root, entry.name)]);
}

/**
 * Tells a project's folder and part: work when its folder, or a folder of its name, lies under MPX_WORK, personal when it lies in
 * a personal root. One found in both or in neither is unknown, and neither account may read it.
 */
async function placeReader(indexedProjects) {
  const workRoot = process.env.MPX_WORK;
  if (!workRoot || !isAbsolute(workRoot)) throw new InboxFailure('MPX_WORK must be set to an absolute path, or work projects cannot be told apart.');
  const workFolders = new Map(await foldersUnder(workRoot));
  const personalFolders = new Map((await Promise.all([process.env.MPX_PROJECTS, process.env.MPX_CLONED].map(foldersUnder))).flat());
  const indexedByName = new Map(indexedProjects.map((entry) => [projectSlug(entry.project), entry]));
  return ({ project, folder }) => {
    const slug = projectSlug(project);
    const indexed = indexedByName.get(slug);
    const folders = [folder, indexed?.folder, ...(indexed?.sessions ?? []).map((session) => session.folder)].filter(Boolean);
    if (folders.length > 0) return { folder: folders[0], part: folders.some((candidate) => isWorkFolder(candidate, workRoot)) ? 'work' : 'personal' };
    if (workFolders.has(slug) === personalFolders.has(slug)) return { folder: null, part: UNKNOWN_PART };
    return workFolders.has(slug) ? { folder: workFolders.get(slug), part: 'work' } : { folder: personalFolders.get(slug), part: 'personal' };
  };
}

/** The folder and part of each project with stored findings, and of each of `moreNames`, by its name. */
export async function projectPlaces(indexFile, moreNames = []) {
  const placeOf = await placeReader(indexFile ? (await readIndex(indexFile)).projects : []);
  const named = moreNames.map((project) => ({ project }));
  return new Map([...named, ...(await storedProjects())].map((stored) => [stored.project, placeOf(stored)]));
}

/** The pending findings without an assessment, a retro finding first, then what blocks work, each with its project. */
export async function unassessedFindings() {
  const waiting = (await findingsOf()).flatMap(({ project, items }) => items.filter((item) => !item.assessment).map((item) => ({ project, item })));
  return waiting.sort((first, second) => Number(second.item.kind === 'retro') - Number(first.item.kind === 'retro') || listOrder(first.item, second.item));
}

async function unassessedCommand(commandArguments) {
  const options = readOptions(commandArguments, ['part', 'index', 'max'], ['json']);
  if (!PARTS.includes(options.part)) throw new UsageError('--part is personal or work.');
  if (options.max !== undefined && !/^[1-9]\d*$/.test(options.max)) throw new UsageError(`--max is a whole number of at least 1, not "${options.max}".`);
  const places = await projectPlaces(options.index);
  const waiting = await unassessedFindings();
  const findingsOfPart = (part) => waiting.filter(({ project }) => places.get(project)?.part === part);
  const ofPart = findingsOfPart(options.part);
  const shown = ofPart.slice(0, options.max === undefined ? Infinity : Number(options.max));
  const unknownProjects = [...new Set(findingsOfPart(UNKNOWN_PART).map(({ project }) => project))];
  const projects = [...Map.groupBy(shown, ({ project }) => project)].map(([project, findings]) => ({
    project, folder: places.get(project).folder, findings: findings.map(({ item: { id, kind, class: findingClass, title, fields, firstSeen } }) => ({ id, kind, class: findingClass, title, fields, firstSeen })),
  }));
  const counts = { shown: shown.length, left: ofPart.length - shown.length, otherPart: findingsOfPart(PARTS.find((part) => part !== options.part)).length, unknownProjects };
  if (options.json) {
    console.log(JSON.stringify({ ...counts, projects }, null, 1));
    return;
  }
  console.log(`${shown.length} ${options.part} findings to assess now, ${counts.left} later; ${counts.otherPart} of the other part; projects found in no known place: ${unknownProjects.join(', ') || 'none'}.`);
  for (const { project, findings } of projects) console.log(`${project}\t${findings.length}`);
}

const trimmedText = (value) => (typeof value === 'string' ? value.trim() : '');

/** One assessment as it is stored; an entry without its evidence is refused, so nothing is settled on a claim. */
function readAssessment(entry, at) {
  const refuse = (reason) => new InboxFailure(`${at}: ${reason}`);
  const why = trimmedText(entry?.why);
  const evidence = (Array.isArray(entry?.evidence) ? entry.evidence : []).map(trimmedText).filter(Boolean);
  if (!why) throw refuse('"why" is missing.');
  if (evidence.length === 0) throw refuse('"evidence" holds no line.');
  if (entry.settle !== undefined) {
    if (!SETTLE_REASONS.includes(entry.settle)) throw refuse(`"settle" is ${SETTLE_REASONS.join(', ')}, not "${entry.settle}".`);
    return { settle: entry.settle, why, evidence };
  }
  if (!VERDICTS.includes(entry.verdict)) throw refuse(`"verdict" is ${VERDICTS.join(', ')}, not "${entry.verdict}".`);
  if (!EFFORTS.includes(entry.effort)) throw refuse(`"effort" is ${EFFORTS.join(', ')}, not "${entry.effort}".`);
  if (!Number.isInteger(entry.value) || entry.value < 1 || entry.value > MAX_VALUE) throw refuse(`"value" is a whole number from 1 to ${MAX_VALUE}.`);
  return {
    verdict: entry.verdict, value: entry.value, effort: entry.effort, why, evidence, expected: readExpected(entry.expected, refuse), asks: trimmedText(entry.asks) || null,
    ...Object.fromEntries(SAFETY_MARKS.filter((mark) => entry[mark] === true).map((mark) => [mark, true])),
  };
}

function readExpected(expected, refuse) {
  if (expected === undefined || expected === null) return null;
  const figure = trimmedText(expected.figure);
  const words = trimmedText(expected.words);
  if (!figure || !words || !MEASURE_BASES.includes(expected.basis)) throw refuse('"expected" needs a figure, words and a basis, measured or estimate.');
  return { figure, words, basis: expected.basis };
}

async function readEntries(file, name) {
  let entries;
  try {
    entries = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new InboxFailure(`${file} cannot be read: ${error.message}`);
  }
  if (!Array.isArray(entries)) throw new InboxFailure(`${file} holds no list of ${name}.`);
  return entries;
}

async function assessCommand(commandArguments) {
  const options = readOptions(commandArguments, ['project', 'from']);
  required(options, ['project', 'from']);
  const entries = await readEntries(options.from, 'assessments');
  const stored = await readProject(options.project);
  const assessedAt = new Date().toISOString();
  const assessments = entries.map((entry, index) => {
    const item = stored.items.find((candidate) => candidate.id === entry?.id);
    if (!item) throw new InboxFailure(`${stored.project} has no finding ${entry?.id}.`);
    return { item, assessment: readAssessment(entry, `Entry ${index + 1}, ${item.id}`) };
  });
  const open = assessments.filter(({ item }) => item.status === 'pending');
  for (const { item, assessment } of open) {
    item.assessment = { ...assessment, assessedAt };
    if (!assessment.settle) continue;
    item.status = 'settled';
    item.decision = { decision: 'settle', at: assessedAt, by: 'agent', action: assessment.settle, note: assessment.why };
  }
  await writeProject(stored);
  const settled = open.filter(({ assessment }) => assessment.settle).length;
  console.log(`${stored.project}: ${open.length - settled} assessed, ${settled} settled; ${assessments.length - open.length} already decided and left alone.`);
}

/** Keeps an outcome on its finding, judged as of `day`; a change that did not help returns as a finding to take back. */
function keepOutcome(item, outcome, at, day) {
  const judged = judgeOutcome(outcome, day);
  const isNews = judged.state !== item.outcome?.judged?.state || outcome.recordedAt === at;
  item.outcome = { ...outcome, judged, judgedAt: isNews ? at : item.outcome.judgedAt };
  if (judged.state !== RESULT_STATES.noEffect) {
    item.status = 'done';
    item.decision = { decision: 'done', at: item.outcome.judgedAt, by: 'agent', note: outcome.did };
    return;
  }
  item.assessment = takeBackAssessment(item.outcome, at);
  item.status = 'pending';
  item.decision = { decision: 'reopen', at, by: 'agent', note: item.assessment.why };
}

/** The finding an outcome names, under its own project whatever project the session worked in, or a new one from its title. */
function findOutcomeItem(entry, projects, named, day, refuse) {
  const id = trimmedText(entry?.id);
  if (!id) throw refuse('"id" is missing.');
  const stored = [named, ...projects].find((candidate) => candidate.items.some((item) => item.id === id));
  if (stored) return { stored, item: stored.items.find((candidate) => candidate.id === id) };
  const title = trimmedText(entry.title);
  if (!title) throw refuse(`the inbox has no finding ${id}; add its "title" to keep it.`);
  const item = { id, kind: 'retro', class: 'Built', title, fields: {}, sessionIds: [], recommended: null, status: 'pending', firstSeen: day, lastSeen: day, reports: [] };
  named.items.push(item);
  return { stored: named, item };
}

async function outcomeCommand(commandArguments) {
  if (commandArguments.includes('--help')) {
    console.log(OUTCOME_HELP);
    return;
  }
  const options = readOptions(commandArguments, ['project', 'from']);
  required(options, ['project', 'from']);
  await recordOutcomes(options.project, await readEntries(options.from, 'outcomes'));
}

/** Records outcomes, each in the shape `outcome --help` shows, under the project that holds its finding. */
export async function recordOutcomes(project, entries) {
  const named = await readProject(project);
  const projects = (await storedProjects()).filter(({ project }) => projectSlug(project) !== projectSlug(named.project));
  const at = new Date().toISOString();
  const changed = new Map();
  for (const [index, entry] of entries.entries()) {
    const refuse = (reason) => new InboxFailure(`Entry ${index + 1}: ${reason}`);
    const { stored, item } = findOutcomeItem(entry, projects, named, at.slice(0, 10), refuse);
    if (item.status === 'dismissed' || item.status === 'settled') throw refuse(`${item.id} is ${item.status}; reopen it first.`);
    const left = trimmedText(entry.left);
    if (left) {
      if (!item.assessment?.takesBack) delete item.assessment;
      item.status = 'pending';
      item.decision = { decision: 'reopen', at, by: 'agent', note: left };
    } else {
      const outcome = readOutcome(entry, at.slice(0, 10), refuse);
      const earlier = item.outcome;
      const measure = outcome.measure ?? (outcome.reverted ? (earlier?.measure ?? null) : null);
      const expected = earlier ? earlier.expected : (item.assessment?.expected ?? null);
      keepOutcome(item, { ...outcome, measure, expected, recordedAt: at }, at, at.slice(0, 10));
    }
    changed.set(stored.project, stored);
    console.log(`${item.id} ${left ? 'back on the list' : item.outcome.judged.state}`);
  }
  for (const stored of changed.values()) await writeProject(stored);
}

/** The findings agents built whose effect is still being measured, each with its project. */
export async function earlyOutcomes() {
  return (await findingsOf({ status: 'done' })).flatMap(({ project, items }) => items.filter((item) => item.outcome?.judged.state === RESULT_STATES.early).map((item) => ({ project, item })));
}

/** Judges a change again, with its failure's sessions `before` it, null to keep the known ones, and `after` it through `lastDay`; `counts` is null when they could not be counted. */
export async function judgeAgain(project, id, counts, lastDay) {
  const stored = await readProject(project);
  const item = stored.items.find((candidate) => candidate.id === id);
  if (item?.status !== 'done' || !item.outcome) return;
  const read = (name) => readSessionCount(counts?.[name], name, (reason) => new InboxFailure(reason));
  const { measure } = item.outcome;
  const after = read('after');
  const counted = after === null ? item.outcome : { ...item.outcome, measure: { ...measure, before: read('before') ?? measure.before, after }, countedThrough: lastDay };
  keepOutcome(item, counted, new Date().toISOString(), lastDay);
  await writeProject(stored);
}

/** Changes one stored finding in place and writes its project. */
async function changeFinding(project, id, change) {
  const stored = await readProject(project);
  const item = stored.items.find((candidate) => candidate.id === id);
  if (!item) throw new InboxFailure(`${stored.project} has no finding ${id}.`);
  change(item);
  await writeProject(stored);
}

/** Marks a finding as taken by the run of `period` that builds it without asking; it stays on the list until built. */
export async function claimFinding(project, id, period) {
  await changeFinding(project, id, (item) => Object.assign(item, { claimedBy: period, claimedAt: new Date().toISOString() }));
}

/** Keeps what a small fix measured, `before` or `after` its change, beside its finding. */
export async function keepFixMeasure(project, id, moment, measured) {
  await changeFinding(project, id, (item) => {
    item.smallFix = { ...item.smallFix, [moment]: measured };
  });
}

async function listCommand(commandArguments) {
  const options = readOptions(commandArguments, ['project', 'kind', 'status'], ['json']);
  const status = options.status ?? 'pending';
  if (status !== 'all' && !STATUSES.includes(status)) throw new UsageError(`--status is ${STATUSES.join(', ')} or all, not "${status}".`);
  if (options.kind && !KIND_LETTER[options.kind]) throw new UsageError(`--kind is retro, unfinished or forgotten, not "${options.kind}".`);
  const projects = await findingsOf({ project: options.project, kind: options.kind, status });
  if (options.json) {
    console.log(JSON.stringify(projects, null, 1));
    return;
  }
  if (projects.length === 0) console.log(`No ${status === 'all' ? '' : `${status} `}findings.`);
  for (const stored of projects) {
    console.log(`${stored.project}: ${stored.items.length}`);
    for (const item of stored.items) {
      const decision = item.status === 'pending' ? '' : `, ${item.status}${item.decision?.action ? `: ${item.decision.action}` : ''}`;
      console.log(`${item.id} ${item.kind} [${item.class}] ${item.title} (first seen ${item.firstSeen}${decision})`);
    }
  }
}

async function decideCommand(commandArguments) {
  const options = readOptions(commandArguments, ['project', 'ids', 'decision', 'action', 'note']);
  required(options, ['project', 'ids', 'decision']);
  const status = STATUS_AFTER[options.decision];
  if (!status) throw new UsageError(`--decision is approve, dismiss, done or reopen, not "${options.decision}".`);
  const ids = options.ids.split(',').map((id) => id.trim()).filter(Boolean);
  const { project, pending } = await decideFindings(options.project, ids, options.decision, { action: options.action, note: options.note });
  console.log(`${project}: ${ids.length} ${status}; ${pending} pending.`);
}

async function readIndex(indexFile) {
  let index;
  try {
    index = JSON.parse(await readFile(indexFile, 'utf8'));
  } catch (error) {
    throw new InboxFailure(`${indexFile} cannot be read: ${error.message}`);
  }
  if (!index.window?.start || !index.window?.end) throw new InboxFailure(`${indexFile} names no window.`);
  return { window: index.window, projects: (index.projects ?? []).filter((entry) => typeof entry.project === 'string') };
}

async function readIndexProject(indexFile, project) {
  const { window, projects } = await readIndex(indexFile);
  const entry = projects.find((candidate) => candidate.project.toLowerCase() === project.toLowerCase());
  return { window, folder: entry?.folder, sessions: entry?.sessions ?? [] };
}

const wasCut = (session) => Object.values(session.cut ?? {}).some((count) => Number(count) > 0);

const sessionPrefix = (sessionId) => sessionId.slice(0, SESSION_ID_PREFIX_LENGTH);
const namesSession = (item, sessionId) => item.sessionIds.some((id) => sessionPrefix(id) === sessionPrefix(sessionId));

/** A finding done after the session's audit: that audit never saw the repair, so the session is audited again. */
function wasRepairedSince(stored, sessionId, audited) {
  return stored.items.some((item) => item.status === 'done' && (item.decision?.at ?? '') > (audited.auditedAt ?? '') && namesSession(item, sessionId));
}

export function unauditedSessions(stored, sessions) {
  return sessions.filter((session) => {
    const audited = stored.audit.sessions[session.sessionId];
    return !audited || (session.endedAt ?? '') > (audited.endedAt ?? '') || wasRepairedSince(stored, session.sessionId, audited);
  });
}

async function checkpointCommand(commandArguments) {
  const options = readOptions(commandArguments, ['project', 'index']);
  required(options, ['project', 'index']);
  const { window, folder, sessions } = await readIndexProject(options.index, options.project);
  const stored = await readProject(options.project);
  if (folder) stored.folder = folder;
  const auditedAt = new Date().toISOString();
  for (const session of sessions) stored.audit.sessions[session.sessionId] = { title: session.title, endedAt: session.endedAt, cut: wasCut(session), auditedAt };
  if (!stored.audit.windows.some((audited) => audited.start === window.start && audited.end === window.end)) stored.audit.windows.push({ start: window.start, end: window.end, auditedAt });
  await writeProject(stored);
  console.log(`${stored.project}: ${sessions.length} sessions of ${window.start}..${window.end} recorded as audited; ${Object.keys(stored.audit.sessions).length} in all.`);
}

/**
 * The projects with sessions that wait for an audit, most waiting first, split at `maximumProjects` into the ones one
 * run audits and the ones it leaves out. A project is audited whole, so its checkpoint can record its window.
 */
export function auditPlan(projects, maximumProjects = Infinity) {
  const waiting = projects
    .filter((entry) => entry.waiting > 0)
    .sort((first, second) => second.waiting - first.waiting || first.project.localeCompare(second.project));
  return { audit: waiting.slice(0, maximumProjects), leftOut: waiting.slice(maximumProjects), audited: projects.length - waiting.length };
}

async function auditPlanCommand(options) {
  if (options['max-projects'] !== undefined && !/^[1-9]\d*$/.test(options['max-projects'])) {
    throw new UsageError(`--max-projects is a whole number of at least 1, not "${options['max-projects']}".`);
  }
  const { projects } = await readIndex(options.index);
  const counted = [];
  for (const entry of projects) {
    const sessions = entry.sessions ?? [];
    counted.push({ project: entry.project, sessions: sessions.length, waiting: unauditedSessions(await readProject(entry.project), sessions).length });
  }
  const plan = auditPlan(counted, options['max-projects'] === undefined ? Infinity : Number(options['max-projects']));
  if (options.json) {
    console.log(JSON.stringify(plan, null, 1));
    return;
  }
  console.log(`${plan.audit.length + plan.leftOut.length} of ${projects.length} projects have sessions that wait for an audit; this run audits ${plan.audit.length}.`);
  for (const [word, entries] of [['audit', plan.audit], ['left out', plan.leftOut]]) {
    for (const entry of entries) console.log(`${word}\t${entry.project}\t${entry.waiting} of ${entry.sessions} sessions`);
  }
}

async function unauditedCommand(commandArguments) {
  const options = readOptions(commandArguments, ['project', 'index', 'max-projects'], ['json']);
  required(options, ['index']);
  if (!options.project) return auditPlanCommand(options);
  if (options['max-projects'] !== undefined) throw new UsageError('--max-projects goes without --project.');
  const { sessions } = await readIndexProject(options.index, options.project);
  const waiting = unauditedSessions(await readProject(options.project), sessions);
  if (options.json) {
    console.log(JSON.stringify(waiting.map(({ sessionId, title, file, bytes, endedAt }) => ({ sessionId, title, file, bytes, endedAt })), null, 1));
    return;
  }
  console.log(`${waiting.length} of ${sessions.length} sessions wait for an audit.`);
  for (const session of waiting) console.log(`${session.sessionId}\t${session.bytes ?? 0}\t${session.file ?? ''}`);
}

const dayNumber = (day) => Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MILLISECONDS);
const dayOf = (number) => new Date(number * DAY_MILLISECONDS).toISOString().slice(0, 10);

/** The audited windows joined where they touch, and the days between them that no audit covered. */
export function coverageOf(windows) {
  const covered = [];
  for (const window of [...windows].sort((first, second) => first.start.localeCompare(second.start))) {
    const last = covered.at(-1);
    if (last && dayNumber(window.start) <= dayNumber(last.end) + 1) last.end = window.end > last.end ? window.end : last.end;
    else covered.push({ start: window.start, end: window.end });
  }
  const gaps = covered.slice(1).map((window, index) => ({ start: dayOf(dayNumber(covered[index].end) + 1), end: dayOf(dayNumber(window.start) - 1) }));
  return { covered, gaps };
}

/**
 * An audited session is clean when it was read whole, no pending or approved finding names it and no finding that
 * names it was done since the audit; the app archives only those.
 */
export function cleanSessionIds(stored) {
  const waiting = stored.items.filter((item) => item.status === 'pending' || item.status === 'approved');
  return Object.entries(stored.audit.sessions)
    .filter(([sessionId, audited]) => !audited.cut && !waiting.some((item) => namesSession(item, sessionId)) && !wasRepairedSince(stored, sessionId, audited))
    .map(([sessionId]) => sessionId);
}

async function coverageCommand(commandArguments) {
  const options = readOptions(commandArguments, ['project']);
  const projects = await storedProjects(options.project);
  if (projects.length === 0) console.log('Nothing audited yet.');
  for (const stored of projects) {
    const { covered, gaps } = coverageOf(stored.audit.windows);
    const sessions = Object.entries(stored.audit.sessions);
    const cut = sessions.filter(([, audited]) => audited.cut);
    const range = (window) => `${window.start}..${window.end}`;
    console.log(`${stored.project}: ${sessions.length} sessions audited, ${cleanSessionIds(stored).length} clean; ${STATUSES.map((status) => `${stored.items.filter((item) => item.status === status).length} ${status}`).join(', ')}.`);
    console.log(`  Audited: ${covered.map(range).join(', ') || 'no window'}.`);
    console.log(`  Not audited between them: ${gaps.map(range).join(', ') || 'nothing'}.`);
    console.log(`  Read only in part (${cut.length}): ${cut.map(([sessionId, audited]) => `${sessionPrefix(sessionId)} ${audited.title ?? ''}`.trim()).join('; ') || 'none'}.`);
  }
}

const COMMANDS = { add: addCommand, list: listCommand, decide: decideCommand, unassessed: unassessedCommand, assess: assessCommand, outcome: outcomeCommand, checkpoint: checkpointCommand, unaudited: unauditedCommand, coverage: coverageCommand };

export async function main([commandName, ...commandArguments]) {
  try {
    const command = COMMANDS[commandName];
    if (!command) throw new UsageError(commandName ? `Unknown command "${commandName}".` : 'A command is required.');
    await command(commandArguments);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n${USAGE}`);
      return USAGE_EXIT_CODE;
    }
    console.error(error instanceof InboxFailure ? error.message : `review-inbox failed: ${error.message}`);
    return FAILURE_EXIT_CODE;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
