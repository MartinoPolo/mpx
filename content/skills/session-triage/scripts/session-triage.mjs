#!/usr/bin/env node
// The session-triage skill's model-free steps against the Control Center's HITL API at
// http://127.0.0.1:<ALFRED_PORT or 4777>; the app's checkout, for the transcript digests, is
// $MPX_PROJECTS/alfred-control-center, and repositories under $MPX_WORK are work repositories.
//
//   collect --out <run folder> [--project <name>] [--scrap-days <days>]
//       listing.json, scrap.json, sessions/<id>.json, agreed-points/ and batches/<name>.json
//   apply --run <run folder> [--scrap]
//       marks scrap.json resolved, or applies verdicts/*.json; logs every outcome in applied.json
//   harvest --run <run folder>
//       harvest/<repository>.md, uncertain.md and kept.md from verdicts/*.json
//   restore --run <run folder> [--session <id>]
//       takes back the changes applied.json logs, or one session's
//
// Exit code 0 on success, 2 on wrong usage, 1 on failure with one line on standard error.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

const USAGE = [
  'Usage: session-triage.mjs collect --out <run folder> [--project <name>] [--scrap-days <days>]',
  '       session-triage.mjs apply --run <run folder> [--scrap]',
  '       session-triage.mjs harvest --run <run folder>',
  '       session-triage.mjs restore --run <run folder> [--session <id>]',
].join('\n');
const USAGE_EXIT_CODE = 2;
const FAILURE_EXIT_CODE = 1;

const DEFAULT_APP_PORT = '4777';
const APP_FOLDER_NAME = 'alfred-control-center';
const DEFAULT_SCRAP_DAYS = 60;
// One reviewer reads a whole batch; past these bounds its context fills before it has checked every session.
const MAXIMUM_BATCH_SESSIONS = 20;
const MAXIMUM_BATCH_BYTES = 250 * 1024;
// A repository with fewer reviewed sessions shares a batch with other small ones.
const MINIMUM_OWN_BATCH_SESSIONS = 5;
const MESSAGE_CHARACTER_LIMIT = 2500;
const ITEM_BODY_CHARACTER_LIMIT = 1500;
const FYI_CHARACTER_LIMIT = 300;
const LINK_LIMIT = 12;
const BATCH_NAME_LIMIT = 40;

const READ_TIMEOUT_MILLISECONDS = 60_000;
const CHANGE_TIMEOUT_MILLISECONDS = 120_000;
const GIT_TIMEOUT_MILLISECONDS = 15_000;
const DIGEST_TIMEOUT_MILLISECONDS = 360_000;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;

const LISTING_FILE = 'listing.json';
const SCRAP_FILE = 'scrap.json';
const APPLIED_FILE = 'applied.json';
const SESSIONS_FOLDER = 'sessions';
const DIGEST_FOLDER = 'agreed-points';
const DIGEST_INDEX_FILE = 'index.json';
const BATCHES_FOLDER = 'batches';
const VERDICTS_FOLDER = 'verdicts';
const HARVEST_FOLDER = 'harvest';
const UNCERTAIN_FILE = 'uncertain.md';
const KEPT_FILE = 'kept.md';

const DELETED_PREFIX = '(deleted) ';
const NO_GIT_PREFIX = '(no git) ';
const WORKTREES_FOLDER_NAME = 'worktrees';
const PERSONAL_SHARED_BATCH = 'personal-shared';
const WORK_SHARED_BATCH = 'work-shared';

const LIFECYCLE = { closedUnresolved: 'closed-unresolved', parked: 'parked' };
const ACTION = { resolve: 'resolve', park: 'park' };
const ACTION_ROUTE = { [ACTION.resolve]: 'dismiss', [ACTION.park]: 'park' };
const VERDICT = { resolve: 'resolve', resolveAndHarvest: 'resolve-and-harvest', park: 'park', keep: 'keep', uncertain: 'uncertain' };
const RESOLVING_VERDICTS = [VERDICT.resolve, VERDICT.resolveAndHarvest];
const HIGH_CONFIDENCE = 'high';
const HARVEST_CLASSES = ['UNBUILT', 'PARTIAL', 'WAITING'];

class UsageError extends Error {}
class TriageFailure extends Error {}
class AppStatusError extends TriageFailure {}

// ---------- shared helpers ----------

function readOptions(commandArguments, valueOptions, flagOptions = []) {
  const options = {};
  for (let index = 0; index < commandArguments.length; index++) {
    const argument = commandArguments[index];
    const name = argument.replace(/^--/, '');
    if (argument.startsWith('--') && flagOptions.includes(name)) {
      options[name] = true;
    } else if (argument.startsWith('--') && valueOptions.includes(name) && index + 1 < commandArguments.length) {
      options[name] = commandArguments[++index];
    } else {
      throw new UsageError(`Unexpected argument "${argument}".`);
    }
  }
  return options;
}

function requireOption(options, name) {
  if (!options[name]) throw new UsageError(`--${name} is required.`);
  return options[name];
}

function appAddress() {
  return `http://127.0.0.1:${process.env.ALFRED_PORT || DEFAULT_APP_PORT}`;
}

function sessionRoute(sessionId) {
  return `/api/hitl/sessions/${encodeURIComponent(sessionId)}`;
}

/** The app's JSON answer; a failed connection ends the run, as every later call would fail too. */
async function requestApp(method, route, timeoutMilliseconds) {
  const address = `${appAddress()}${route}`;
  const writing = method === 'POST';
  let response;
  try {
    response = await fetch(address, {
      method,
      headers: writing ? { 'content-type': 'application/json' } : undefined,
      body: writing ? '{}' : undefined,
      signal: AbortSignal.timeout(timeoutMilliseconds),
    });
  } catch (error) {
    const reason = error.name === 'TimeoutError' ? `no answer within ${timeoutMilliseconds / 1000} s` : error.cause?.code ?? error.cause?.message ?? error.message;
    throw new TriageFailure(`The Control Center did not answer at ${appAddress()} (${method} ${route}: ${reason}).`);
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new AppStatusError(`${method} ${route} answered ${response.status}${body?.error ? `: ${body.error}` : ''}`);
  return body;
}

async function readJson(path) {
  try {
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new TriageFailure(`Cannot read ${path}: ${error.code === 'ENOENT' ? 'no such file' : error.message}.`);
  }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 1)}\n`);
}

const forwardSlashes = (path) => path.replaceAll('\\', '/');
const comparablePath = (path) => (process.platform === 'win32' ? forwardSlashes(path).toLowerCase() : forwardSlashes(path)).replace(/\/+$/, '');
const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const fileSafe = (text) => text.replace(/[^A-Za-z0-9._-]/g, '-');

function detailFileOf(runFolder, sessionId) {
  return forwardSlashes(join(runFolder, SESSIONS_FOLDER, `${fileSafe(sessionId)}.json`));
}

function capText(text, limit) {
  if (typeof text !== 'string') return null;
  return text.length > limit ? `${text.slice(0, limit)} …[cut ${text.length - limit} characters]` : text;
}

function ageInDays(isoTime, now) {
  return Math.floor((now - Date.parse(isoTime)) / DAY_MILLISECONDS);
}

function localDay(time) {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** Every `.json` file of the folder, by name, with its parsed contents. */
async function readJsonFolder(folder) {
  const names = (await readdir(folder).catch(() => [])).filter((name) => name.endsWith('.json')).sort();
  return Promise.all(names.map(async (name) => ({ name, contents: await readJson(join(folder, name)) })));
}

/** Each batched session by id. */
async function readBatchSessions(runFolder) {
  const batchSessions = new Map();
  for (const { contents } of await readJsonFolder(join(runFolder, BATCHES_FOLDER))) {
    for (const entry of Array.isArray(contents) ? contents : []) batchSessions.set(entry.sessionId, entry);
  }
  return batchSessions;
}

/** The verdict entries of every verdict file, each with the file it came from, and warnings on malformed files. */
async function readVerdicts(runFolder) {
  const files = await readJsonFolder(join(runFolder, VERDICTS_FOLDER));
  if (files.length === 0) throw new TriageFailure(`No verdict file in ${join(runFolder, VERDICTS_FOLDER)}.`);
  const warnings = [];
  const verdicts = [];
  for (const { name, contents } of files) {
    if (!Array.isArray(contents)) {
      warnings.push(`${VERDICTS_FOLDER}/${name} is no JSON array; it was left out.`);
      continue;
    }
    for (const verdict of contents) {
      if (typeof verdict?.sessionId === 'string') verdicts.push({ ...verdict, verdictFile: name });
      else warnings.push(`${VERDICTS_FOLDER}/${name} holds an entry without a sessionId; it was left out.`);
    }
  }
  return { verdicts, warnings };
}

// ---------- repositories ----------

function repositoryPathOf(repository) {
  return repository.replace(DELETED_PREFIX, '').replace(NO_GIT_PREFIX, '');
}

function repositoryFolderNameOf(repository) {
  return basename(repositoryPathOf(String(repository ?? '')).replace(/[\\/]+$/, ''));
}

/** The main checkout of the folder's repository, `(deleted) <parent>` for a missing folder, or `(no git) <folder>`. */
function repositoryOfFolder(folder) {
  if (!existsSync(folder)) return `${DELETED_PREFIX}${forwardSlashes(dirname(folder))}`;
  const commonDirectory = spawnSync('git', ['-C', folder, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MILLISECONDS,
    windowsHide: true,
  });
  const gitDirectory = commonDirectory.status === 0 ? commonDirectory.stdout.trim() : '';
  return gitDirectory ? forwardSlashes(dirname(gitDirectory)) : `${NO_GIT_PREFIX}${forwardSlashes(folder)}`;
}

/** A deleted worktree under `worktrees/<name>` belongs with the existing repository of that folder name. */
function batchRepositoryOf(repository, existingRepositoriesByFolderName) {
  if (!repository.startsWith(DELETED_PREFIX)) return repository;
  const parent = repositoryPathOf(repository);
  if (basename(dirname(parent)).toLowerCase() !== WORKTREES_FOLDER_NAME) return repository;
  return existingRepositoriesByFolderName.get(basename(parent).toLowerCase()) ?? repository;
}

/** Each listed folder's `repository` and the `batchRepository` its sessions are batched with. */
function resolveRepositories(folders) {
  const repositoryByFolder = new Map([...new Set(folders)].map((folder) => [folder, repositoryOfFolder(folder)]));
  const existingRepositoriesByFolderName = new Map();
  for (const repository of repositoryByFolder.values()) {
    if (!repository.startsWith(DELETED_PREFIX) && !repository.startsWith(NO_GIT_PREFIX)) existingRepositoriesByFolderName.set(repositoryFolderNameOf(repository).toLowerCase(), repository);
  }
  return new Map(
    [...repositoryByFolder].map(([folder, repository]) => [folder, { repository, batchRepository: batchRepositoryOf(repository, existingRepositoriesByFolderName) }]),
  );
}

function isWorkRepository(repository) {
  const workFolder = process.env.MPX_WORK;
  if (!workFolder) return false;
  const path = comparablePath(repositoryPathOf(repository));
  const work = comparablePath(workFolder);
  return path === work || path.startsWith(`${work}/`);
}

// ---------- collect ----------

function readScrapDays(value) {
  if (value === undefined) return DEFAULT_SCRAP_DAYS;
  if (!/^\d+$/.test(value)) throw new UsageError(`--scrap-days is a whole number of days, not "${value}".`);
  return Number(value);
}

function matchesProject(summary, batchRepository, project) {
  const wanted = project.toLowerCase();
  return String(summary.projectName ?? '').toLowerCase() === wanted || repositoryFolderNameOf(batchRepository).toLowerCase() === wanted;
}

/** What a reviewer needs of a session's HITL detail, with long texts cut and the cut noted. */
function trimmedDetail(detail, summary, ageDays) {
  return {
    sessionId: summary.sessionId,
    title: detail.title ?? summary.title,
    harness: detail.harness ?? summary.harness,
    account: detail.account ?? null,
    projectName: detail.projectName ?? summary.projectName,
    projectPath: detail.projectPath ?? summary.projectPath,
    worktree: detail.worktree ?? summary.worktree ?? null,
    lifecycle: summary.lifecycle,
    priority: detail.priority ?? null,
    lastMessageAt: summary.lastMessageAt,
    ageDays,
    openCount: detail.openCount ?? null,
    repliedAt: detail.repliedAt ?? null,
    appSuggestion: detail.suggestion ?? null,
    resumeCommand: detail.resumeCommand ?? summary.resumeCommand ?? null,
    latestAgentMessage: detail.latestMessage ? { at: detail.latestMessage.observedAt, text: capText(detail.latestMessage.text, MESSAGE_CHARACTER_LIMIT) } : null,
    openItemGroups: (detail.groups ?? []).map((group) => ({
      raisedAt: group.message?.observedAt ?? null,
      raisingMessage: capText(group.message?.text, MESSAGE_CHARACTER_LIMIT),
      items: (group.items ?? []).map((item) => ({
        kind: item.kind,
        status: item.status,
        title: item.title,
        body: capText(item.body, ITEM_BODY_CHARACTER_LIMIT),
        options: item.options,
        recommendation: item.recommendation,
        blocker: item.blocker,
        createdAt: item.createdAt,
      })),
    })),
    fyis: (detail.fyis ?? []).map((item) => capText(`${item.title}: ${item.body ?? ''}`, FYI_CHARACTER_LIMIT)),
    links: (detail.links ?? []).slice(0, LINK_LIMIT).map((link) => link.url ?? link.path ?? link.label ?? link),
  };
}

/** Writes each reviewed session's trimmed detail; a session whose detail cannot be read is left out with a warning. */
async function writeSessionDetails(runFolder, reviewed) {
  const written = [];
  for (const target of reviewed) {
    try {
      const detail = await requestApp('GET', sessionRoute(target.summary.sessionId), READ_TIMEOUT_MILLISECONDS);
      const detailFile = detailFileOf(runFolder, target.summary.sessionId);
      await writeJson(detailFile, trimmedDetail(detail ?? {}, target.summary, target.ageDays));
      written.push({ ...target, detailFile, detailBytes: (await stat(detailFile)).size });
    } catch (error) {
      if (!(error instanceof AppStatusError)) throw error;
      console.log(`Warning: ${target.summary.title} (${target.summary.sessionId}) left out: ${error.message}.`);
    }
  }
  return written;
}

/** Runs `pnpm <script> <arguments>` in the app's checkout: `ok` on exit code 0 and `report`, everything it printed. */
function runAppScript(scriptName, scriptArguments, timeoutMilliseconds) {
  const appFolder = process.env.MPX_PROJECTS ? join(process.env.MPX_PROJECTS, APP_FOLDER_NAME) : null;
  if (!appFolder || !existsSync(join(appFolder, 'package.json'))) return { ok: false, report: `no app checkout at ${appFolder ?? `$MPX_PROJECTS/${APP_FOLDER_NAME}`}` };
  const quoted = [scriptName, ...scriptArguments].map((argument) => `"${argument}"`).join(' ');
  // Run from the app's folder: corepack picks the pnpm version of the working directory's package.json.
  const run = spawnSync(`pnpm --dir "${appFolder}" ${quoted}`, { cwd: appFolder, shell: true, encoding: 'utf8', timeout: timeoutMilliseconds, windowsHide: true });
  const report = run.error?.code === 'ETIMEDOUT'
    ? `pnpm ${scriptName} timed out after ${timeoutMilliseconds / 1000} s`
    : `${run.stdout ?? ''}${run.stderr ?? ''}`.trim() || run.error?.message || `pnpm ${scriptName} printed nothing`;
  return { ok: run.status === 0, report };
}

/** Digests the reviewed sessions' transcripts; each digested session by id, or none when the command failed. */
async function digestSessions(runFolder, reviewed, project) {
  const digests = new Map();
  if (reviewed.length === 0) {
    console.log('No session to review: digests skipped.');
    return digests;
  }
  const digestFolder = join(runFolder, DIGEST_FOLDER);
  const oldest = Math.min(Date.now(), ...reviewed.map((target) => Date.parse(target.summary.lastMessageAt)).filter(Number.isFinite));
  // The digest command names projects as the app does; a project matched only by its repository's folder may differ.
  const appNamesProject = project !== null && reviewed.every((target) => String(target.summary.projectName ?? '').toLowerCase() === project.toLowerCase());
  const digestArguments = ['--start', localDay(oldest), '--end', localDay(Date.now()), '--out', digestFolder, ...(appNamesProject ? ['--project', project] : [])];
  const digestRun = runAppScript('brief:agreed-points', digestArguments, DIGEST_TIMEOUT_MILLISECONDS);
  if (!digestRun.ok) {
    console.log(`Digests skipped: ${digestRun.report}`);
    return digests;
  }
  const index = await readJson(join(digestFolder, DIGEST_INDEX_FILE)).catch((error) => {
    console.log(`Digests skipped: ${error.message}`);
    return { projects: [] };
  });
  for (const digestProject of index.projects ?? []) {
    for (const session of digestProject.sessions ?? []) {
      digests.set(session.sessionId, {
        digestFile: session.file ? forwardSlashes(join(digestFolder, session.file)) : null,
        digestBytes: session.bytes ?? null,
        transcriptPath: session.transcriptPath ? forwardSlashes(session.transcriptPath) : null,
      });
    }
  }
  return digests;
}

function batchEntryOf(target, digest) {
  const { summary } = target;
  return {
    sessionId: summary.sessionId,
    title: summary.title,
    harness: summary.harness,
    account: summary.account ?? null,
    projectName: summary.projectName,
    projectPath: forwardSlashes(summary.projectPath ?? ''),
    lastMessageAt: summary.lastMessageAt,
    ageDays: target.ageDays,
    lifecycle: summary.lifecycle,
    openCount: summary.openCount ?? null,
    worktreeExists: summary.worktree?.exists ?? null,
    repository: target.repository,
    mainRepository: target.batchRepository,
    detailFile: target.detailFile,
    detailBytes: target.detailBytes,
    digestFile: digest?.digestFile ?? null,
    digestBytes: digest?.digestBytes ?? null,
    transcriptPath: digest?.transcriptPath ?? null,
  };
}

const sessionBytesOf = (member) => member.entry.detailBytes + (member.entry.digestBytes ?? 0);
const totalBytesOf = (members) => members.reduce((total, member) => total + sessionBytesOf(member), 0);
const newestFirst = (members) => [...members].sort((first, second) => Date.parse(second.entry.lastMessageAt) - Date.parse(first.entry.lastMessageAt));

/** Fills parts with whole units in order, starting a new part before one would pass the session limit or the byte bound. */
function fillParts(units, sessionLimit) {
  const parts = [];
  let current = [];
  for (const unit of units) {
    const overflows = current.length + unit.length > sessionLimit || totalBytesOf(current) + totalBytesOf(unit) > MAXIMUM_BATCH_BYTES;
    if (current.length > 0 && overflows) {
      parts.push(current);
      current = [];
    }
    current = [...current, ...unit];
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/** One repository's sessions in parts of even size within both bounds. */
function splitRepository(members) {
  const partCount = Math.max(1, Math.ceil(members.length / MAXIMUM_BATCH_SESSIONS), Math.ceil(totalBytesOf(members) / MAXIMUM_BATCH_BYTES));
  return fillParts(newestFirst(members).map((member) => [member]), Math.ceil(members.length / partCount));
}

function batchNameSlug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, BATCH_NAME_LIMIT).replace(/-+$/, '') || 'repository';
}

function uniqueBatchName(repository, usedNames) {
  const folderSlug = batchNameSlug(repositoryFolderNameOf(repository));
  const candidates = [folderSlug, `${batchNameSlug(basename(dirname(repositoryPathOf(repository))))}-${folderSlug}`];
  let name = candidates.find((candidate) => !usedNames.has(candidate));
  for (let suffix = 2; !name; suffix++) if (!usedNames.has(`${folderSlug}-r${suffix}`)) name = `${folderSlug}-r${suffix}`;
  usedNames.add(name);
  return name;
}

function numberedBatches(name, parts) {
  return parts.map((members, index) => ({ name: parts.length === 1 ? name : `${name}-${index + 1}`, members }));
}

/** Batches of one repository each, split when too large, and the small repositories merged, work apart from personal. */
function planBatches(members) {
  const groups = new Map();
  for (const member of members) {
    const key = comparablePath(member.batchRepository);
    groups.set(key, [...(groups.get(key) ?? []), member]);
  }
  const ordered = [...groups.values()].sort((first, second) => second.length - first.length || comparablePath(first[0].batchRepository).localeCompare(comparablePath(second[0].batchRepository)));
  const usedNames = new Set([PERSONAL_SHARED_BATCH, WORK_SHARED_BATCH]);
  const batches = [];
  const smallGroups = { [PERSONAL_SHARED_BATCH]: [], [WORK_SHARED_BATCH]: [] };
  for (const group of ordered) {
    if (group.length >= MINIMUM_OWN_BATCH_SESSIONS) {
      batches.push(...numberedBatches(uniqueBatchName(group[0].batchRepository, usedNames), splitRepository(group)));
    } else {
      smallGroups[isWorkRepository(group[0].batchRepository) ? WORK_SHARED_BATCH : PERSONAL_SHARED_BATCH].push(group);
    }
  }
  for (const [name, groupsOfName] of Object.entries(smallGroups)) {
    const byRepository = [...groupsOfName].sort((first, second) => comparablePath(first[0].batchRepository).localeCompare(comparablePath(second[0].batchRepository)));
    batches.push(...numberedBatches(name, fillParts(byRepository.map(newestFirst), MAXIMUM_BATCH_SESSIONS)));
  }
  return batches;
}

async function writeBatches(runFolder, batches) {
  const batchesFolder = join(runFolder, BATCHES_FOLDER);
  await mkdir(batchesFolder, { recursive: true });
  for (const name of (await readdir(batchesFolder)).filter((file) => file.endsWith('.json'))) await rm(join(batchesFolder, name));
  for (const batch of batches) await writeJson(join(batchesFolder, `${batch.name}.json`), batch.members.map((member) => member.entry));
}

async function collect(commandArguments) {
  const options = readOptions(commandArguments, ['out', 'project', 'scrap-days']);
  const runFolder = resolve(requireOption(options, 'out'));
  const scrapDays = readScrapDays(options['scrap-days']);
  const project = options.project ?? null;

  const listing = await requestApp('GET', '/api/hitl', READ_TIMEOUT_MILLISECONDS);
  if (!Array.isArray(listing?.closedUnresolved) || !Array.isArray(listing?.parked)) throw new TriageFailure(`${appAddress()}/api/hitl answered no HITL listing.`);
  await writeJson(join(runFolder, LISTING_FILE), listing);

  const now = Date.parse(listing.generatedAt) || Date.now();
  const listed = [...listing.closedUnresolved.map((summary) => ({ summary, parked: false })), ...listing.parked.map((summary) => ({ summary, parked: true }))];
  const repositories = resolveRepositories(listed.map(({ summary }) => summary.projectPath));
  const targets = listed
    .map((target) => ({ ...target, ageDays: ageInDays(target.summary.lastMessageAt, now), ...repositories.get(target.summary.projectPath) }))
    .filter((target) => project === null || matchesProject(target.summary, target.batchRepository, project));
  const isScrap = (target) => !target.parked && target.ageDays > scrapDays;
  const scrap = targets.filter(isScrap).map(({ summary }) => ({
    sessionId: summary.sessionId,
    title: summary.title,
    projectName: summary.projectName,
    lastMessageAt: summary.lastMessageAt,
    harness: summary.harness,
  }));
  await writeJson(join(runFolder, SCRAP_FILE), scrap);

  const reviewed = await writeSessionDetails(runFolder, targets.filter((target) => !isScrap(target)));
  const digests = await digestSessions(runFolder, reviewed, project);
  const members = reviewed.map((target) => ({ batchRepository: target.batchRepository, entry: batchEntryOf(target, digests.get(target.summary.sessionId)) }));
  const batches = planBatches(members);
  await writeBatches(runFolder, batches);

  for (const batch of batches) {
    const folderNames = [...new Set(batch.members.map((member) => repositoryFolderNameOf(member.batchRepository)))];
    console.log(`${batch.name}\t${batch.members.length} sessions\t${Math.round(totalBytesOf(batch.members) / 1024)} KB\t${folderNames.join(', ')}`);
  }
  if (batches.length === 0) console.log('No session to review.');
  console.log(`Scrap: ${scrap.length} sessions older than ${scrapDays} days (${SCRAP_FILE}).`);
}

// ---------- apply ----------

function listedLifecycles(listing) {
  const lists = [listing.needsYou, listing.closedUnresolved, listing.parked, listing.dismissed];
  return new Map(lists.flatMap((list) => (Array.isArray(list) ? list : [])).map((summary) => [summary.sessionId, summary.lifecycle]));
}

function actionOfVerdict(verdict, listedLifecycle) {
  if (RESOLVING_VERDICTS.includes(verdict.verdict) && verdict.confidence === HIGH_CONFIDENCE) return ACTION.resolve;
  if (verdict.verdict === VERDICT.park && listedLifecycle !== LIFECYCLE.parked) return ACTION.park;
  return null;
}

/** The changes the verdicts ask for, the entries left alone, and warnings on verdicts and batches that do not match. */
async function planVerdictChanges(runFolder, lifecycles) {
  const batchSessions = await readBatchSessions(runFolder);
  const { verdicts, warnings } = await readVerdicts(runFolder);
  const judged = new Set();
  const changes = [];
  let leftAlone = 0;
  for (const verdict of verdicts) {
    const label = `${VERDICTS_FOLDER}/${verdict.verdictFile}: ${verdict.title ?? ''} (${verdict.sessionId})`;
    if (!batchSessions.has(verdict.sessionId)) {
      warnings.push(`${label} is in no batch; it was left alone.`);
      continue;
    }
    if (judged.has(verdict.sessionId)) {
      warnings.push(`${label} has a second verdict; only the first counts.`);
      continue;
    }
    judged.add(verdict.sessionId);
    const action = actionOfVerdict(verdict, lifecycles.get(verdict.sessionId));
    if (action) changes.push({ sessionId: verdict.sessionId, title: verdict.title ?? batchSessions.get(verdict.sessionId).title, action });
    else leftAlone++;
  }
  for (const [sessionId, entry] of batchSessions) if (!judged.has(sessionId)) warnings.push(`${entry.title} (${sessionId}) has no verdict.`);
  return { changes, leftAlone, warnings };
}

async function planScrapChanges(runFolder) {
  const scrap = await readJson(join(runFolder, SCRAP_FILE));
  if (!Array.isArray(scrap)) throw new TriageFailure(`${join(runFolder, SCRAP_FILE)} is no JSON array.`);
  return { changes: scrap.map((session) => ({ sessionId: session.sessionId, title: session.title, action: ACTION.resolve })), leftAlone: 0, warnings: [] };
}

async function readAppliedLog(runFolder) {
  const logFile = join(runFolder, APPLIED_FILE);
  if (!existsSync(logFile)) return [];
  const log = await readJson(logFile);
  if (!Array.isArray(log)) throw new TriageFailure(`${logFile} is no JSON array.`);
  return log;
}

/** Makes one change unless the session's terminal is live again; the outcome the log keeps. */
async function applyChange(change, listedLifecycle) {
  const outcome = { sessionId: change.sessionId, title: change.title, action: change.action, previousLifecycle: listedLifecycle ?? null, ok: false, lifecycle: null, worktreeRemoval: null, error: null, skipped: null };
  try {
    const detail = await requestApp('GET', sessionRoute(change.sessionId), READ_TIMEOUT_MILLISECONDS);
    if (detail?.liveTerminal === true) return { ...outcome, skipped: 'its terminal is live' };
    const previousLifecycle = detail?.lifecycle ?? outcome.previousLifecycle;
    const answer = await requestApp('POST', `${sessionRoute(change.sessionId)}/${ACTION_ROUTE[change.action]}`, CHANGE_TIMEOUT_MILLISECONDS);
    const ok = answer?.ok === true;
    return { ...outcome, previousLifecycle, ok, lifecycle: answer?.lifecycle ?? null, worktreeRemoval: answer?.worktreeRemoval ?? null, error: ok ? null : `answered ${JSON.stringify(answer)}` };
  } catch (error) {
    if (!(error instanceof AppStatusError)) throw error;
    return { ...outcome, error: error.message };
  }
}

function printApplyReport(outcomes, alreadyDone, leftAlone, log) {
  const countOf = (action) => outcomes.filter((outcome) => outcome.ok && outcome.action === action).length;
  console.log(`Resolved: ${countOf(ACTION.resolve)}, parked: ${countOf(ACTION.park)}, done in an earlier run: ${alreadyDone}, left alone: ${leftAlone}.`);
  for (const outcome of outcomes.filter((entry) => entry.skipped)) console.log(`Skipped: ${outcome.title} (${outcome.sessionId}): ${outcome.skipped}.`);
  for (const outcome of outcomes.filter((entry) => !entry.ok && !entry.skipped)) console.log(`Failed: ${outcome.title} (${outcome.sessionId}): ${outcome.error}`);
  const offeredFolders = [...new Set(log.filter((entry) => entry.ok && !entry.restored && entry.worktreeRemoval?.folder).map((entry) => entry.worktreeRemoval.folder))];
  if (offeredFolders.length > 0) console.log(`Worktrees the app offers to remove:\n${offeredFolders.map((folder) => `- ${folder}`).join('\n')}`);
}

async function apply(commandArguments) {
  const options = readOptions(commandArguments, ['run'], ['scrap']);
  const runFolder = resolve(requireOption(options, 'run'));
  const lifecycles = listedLifecycles(await readJson(join(runFolder, LISTING_FILE)));
  const plan = options.scrap ? await planScrapChanges(runFolder) : await planVerdictChanges(runFolder, lifecycles);
  for (const warning of plan.warnings) console.log(`Warning: ${warning}`);

  const log = await readAppliedLog(runFolder);
  const isDone = (change) => log.some((entry) => entry.ok && entry.sessionId === change.sessionId && entry.action === change.action);
  const outcomes = [];
  let alreadyDone = 0;
  for (const change of plan.changes) {
    if (isDone(change)) {
      alreadyDone++;
      continue;
    }
    const outcome = await applyChange(change, lifecycles.get(change.sessionId));
    outcomes.push(outcome);
    log.push(outcome);
    await writeJson(join(runFolder, APPLIED_FILE), log);
  }
  printApplyReport(outcomes, alreadyDone, plan.leftAlone, log);
  const failures = outcomes.filter((outcome) => !outcome.ok && !outcome.skipped).length;
  if (failures > 0) throw new TriageFailure(`${failures} changes failed; see ${APPLIED_FILE} and run apply again.`);
}

// ---------- harvest ----------

async function resumeCommandOf(detailFile, cache) {
  if (!detailFile) return null;
  if (!cache.has(detailFile)) cache.set(detailFile, await readJson(detailFile).then((detail) => detail.resumeCommand ?? null, () => null));
  return cache.get(detailFile);
}

const classRank = (harvestClass) => (HARVEST_CLASSES.includes(harvestClass) ? HARVEST_CLASSES.indexOf(harvestClass) : HARVEST_CLASSES.length);

function compareHarvestPoints(first, second) {
  return classRank(first.point.class) - classRank(second.point.class) || String(second.point.agreedOn ?? '').localeCompare(String(first.point.agreedOn ?? ''));
}

function harvestPointText({ point, verdict, resumeCommand }) {
  return [
    `### ${oneLine(point.class) || 'UNCLASSIFIED'}: ${oneLine(point.point)}`,
    '',
    `- Agreed: ${oneLine(point.agreedOn) || 'unknown'}`,
    `- Quote: "${oneLine(point.quote)}"`,
    `- Evidence: ${oneLine(point.evidence) || 'none given'}`,
    `- Session: ${oneLine(verdict.title)} (\`${verdict.sessionId}\`), verdict ${verdict.verdict}; resume with \`${resumeCommand ?? 'unknown'}\``,
    '',
  ].join('\n');
}

function sessionLine(verdict, resumeCommand) {
  return `- ${oneLine(verdict.title)} (\`${verdict.sessionId}\`), ${verdict.verdict} ${verdict.confidence ?? ''}: ${oneLine(verdict.reason) || 'no reason given'} Resume with \`${resumeCommand ?? 'unknown'}\`.`;
}

async function harvest(commandArguments) {
  const options = readOptions(commandArguments, ['run']);
  const runFolder = resolve(requireOption(options, 'run'));
  const batchSessions = await readBatchSessions(runFolder);
  const { verdicts, warnings } = await readVerdicts(runFolder);
  for (const warning of warnings) console.log(`Warning: ${warning}`);
  const detailCache = new Map();
  const pointsBySlug = new Map();
  const uncertainLines = [];
  const keptLines = [];
  for (const verdict of verdicts) {
    const batchEntry = batchSessions.get(verdict.sessionId);
    const resumeCommand = await resumeCommandOf(batchEntry?.detailFile ?? detailFileOf(runFolder, verdict.sessionId), detailCache);
    for (const point of Array.isArray(verdict.harvest) ? verdict.harvest : []) {
      const folderName = repositoryFolderNameOf(point.targetRepository || verdict.repository || batchEntry?.repository) || 'unknown';
      const slug = batchNameSlug(folderName);
      const repositoryPoints = pointsBySlug.get(slug) ?? { folderName, points: [] };
      repositoryPoints.points.push({ point, verdict, resumeCommand });
      pointsBySlug.set(slug, repositoryPoints);
    }
    const lowConfidenceResolve = RESOLVING_VERDICTS.includes(verdict.verdict) && verdict.confidence !== HIGH_CONFIDENCE;
    if (verdict.verdict === VERDICT.uncertain || lowConfidenceResolve) uncertainLines.push(sessionLine(verdict, resumeCommand));
    if (verdict.verdict === VERDICT.keep || verdict.verdict === VERDICT.park) keptLines.push(`- ${verdict.verdict}: ${oneLine(verdict.title)} (\`${verdict.sessionId}\`): ${oneLine(verdict.reason)}`);
  }

  await mkdir(join(runFolder, HARVEST_FOLDER), { recursive: true });
  for (const [slug, { folderName, points }] of [...pointsBySlug].sort(([first], [second]) => first.localeCompare(second))) {
    const text = [`# Harvest: ${folderName}`, '', ...[...points].sort(compareHarvestPoints).map(harvestPointText)].join('\n');
    await writeFile(join(runFolder, HARVEST_FOLDER, `${slug}.md`), text);
    console.log(`${HARVEST_FOLDER}/${slug}.md: ${points.length} points`);
  }
  if (pointsBySlug.size === 0) console.log('No harvest point.');
  await writeFile(join(runFolder, UNCERTAIN_FILE), ['# Uncertain sessions', '', ...uncertainLines, ''].join('\n'));
  await writeFile(join(runFolder, KEPT_FILE), ['# Kept and parked sessions', '', ...keptLines, ''].join('\n'));
  console.log(`Uncertain: ${uncertainLines.length} sessions (${UNCERTAIN_FILE}); kept or parked: ${keptLines.length} (${KEPT_FILE}).`);
}

// ---------- restore ----------

async function restore(commandArguments) {
  const options = readOptions(commandArguments, ['run', 'session']);
  const runFolder = resolve(requireOption(options, 'run'));
  const log = await readAppliedLog(runFolder);
  const changed = log.filter((entry) => entry.ok && !entry.restored && (!options.session || entry.sessionId === options.session));
  if (changed.length === 0) throw new TriageFailure(`${APPLIED_FILE} logs no change${options.session ? ` of ${options.session}` : ''} to restore.`);
  let restored = 0;
  let parkedAgain = 0;
  const failures = [];
  for (const entry of changed) {
    try {
      await requestApp('POST', `${sessionRoute(entry.sessionId)}/restore`, CHANGE_TIMEOUT_MILLISECONDS);
      // Restoring a session that was parked before leaves it unparked.
      if (entry.previousLifecycle === LIFECYCLE.parked) {
        await requestApp('POST', `${sessionRoute(entry.sessionId)}/park`, CHANGE_TIMEOUT_MILLISECONDS);
        parkedAgain++;
      }
      entry.restored = true;
      restored++;
      await writeJson(join(runFolder, APPLIED_FILE), log);
    } catch (error) {
      if (!(error instanceof AppStatusError)) throw error;
      failures.push(`${entry.title} (${entry.sessionId}): ${error.message}`);
    }
  }
  console.log(`Restored: ${restored}, parked again: ${parkedAgain}.`);
  for (const failure of failures) console.log(`Failed: ${failure}`);
  if (failures.length > 0) throw new TriageFailure(`${failures.length} restores failed; run restore again.`);
}

// ---------- main ----------

const COMMANDS = { collect, apply, harvest, restore };

async function main() {
  const [commandName, ...commandArguments] = process.argv.slice(2);
  const command = Object.hasOwn(COMMANDS, commandName ?? '') ? COMMANDS[commandName] : null;
  try {
    if (!command) throw new UsageError(commandName ? `Unknown command "${commandName}".` : 'A command is required.');
    await command(commandArguments);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n${USAGE}`);
      process.exitCode = USAGE_EXIT_CODE;
      return;
    }
    console.error(oneLine(error instanceof TriageFailure ? error.message : `Failed: ${error.stack ?? error}`));
    process.exitCode = FAILURE_EXIT_CODE;
  }
}

await main();
