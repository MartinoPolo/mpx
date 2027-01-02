#!/usr/bin/env node
// Keeps work projects on the work account. `split` divides the week's agreed-points index and retro signals into the
// personal and the work part: a project or session whose folder lies under MPX_WORK is work, the rule that requires the
// `w` launchers there. The personal session audits and judges only its own part. `judge` hands the work part to one
// headless work Claude session, which audits the work projects into the review inbox and judges their retro excerpts;
// its answer becomes sources/work-projects/work.json (`ok` with `data`, or `unavailable` with `reason`), which
// weekly-brief.mjs merges. `evaluate` hands only the work findings that wait for an assessment to such a session. With
// no work to do, neither starts one.
// Usage: work-projects.mjs split <absolute week directory>
//        work-projects.mjs judge <absolute week directory>
//        work-projects.mjs evaluate <absolute week directory>
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { importMorningBrief } from './morning-brief.mjs';
import { reviewInbox, reviewInboxScript } from './review-inbox.mjs';

const { runGatherer } = await importMorningBrief('gatherer.mjs');
const { contentRoot } = await importMorningBrief('headless.mjs');
const { readPeriodJson, readPeriodStart } = await importMorningBrief('period-brief.mjs');
const { writeSourceFile } = await importMorningBrief('source-file.mjs');

export const PERSONAL_DIRECTORY = join('sources', 'personal-projects');
export const WORK_DIRECTORY = join('sources', 'work-projects');
export const SPLIT_INDEX_FILE = 'agreed-points-index.json';
export const SPLIT_RETRO_FILE = 'retro-signals.json';
export const WORK_RESULT_FILE = join(WORK_DIRECTORY, 'work.json');
const AGREED_POINTS_DIRECTORY = join('sources', 'agreed-points');
const RETRO_SIGNALS_FILE = join('sources', 'retro-signals.json');
const EVALUATION_RESULT = 'evaluation';
const MAX_PROJECTS = 3;
const MAX_ASSESSED = 40;
const TIMEOUT_MILLISECONDS = 30 * 60 * 1000;
const USAGE = 'Usage: work-projects.mjs split|judge|evaluate <absolute week directory>';
const skillDirectory = join(dirname(fileURLToPath(import.meta.url)), '..');

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const forwardSlashes = (path) => path.replaceAll('\\', '/');
export const { isWorkFolder } = reviewInbox;

/** The index's projects in two indexes; a project with any folder under `workRoot` is work. */
export function splitAgreedPoints(index, workRoot) {
  const isWork = (project) => isWorkFolder(project.folder, workRoot) || (project.sessions ?? []).some((session) => isWorkFolder(session.folder, workRoot));
  const part = (wantWork) => ({
    ...index,
    projects: (index.projects ?? []).filter((project) => isWork(project) === wantWork),
    belowMinimum: (index.belowMinimum ?? []).filter((project) => isWork(project) === wantWork),
  });
  return { personal: part(false), work: part(true) };
}

/**
 * The document's sessions in two documents. A session's `project` is its folder; one without a folder is work when it
 * ran on the work account. Each part keeps only the repeated signatures its own sessions show, with the counts of the
 * whole week, so neither part names the other's failures.
 */
export function splitRetroSignals(document, workRoot) {
  const isWork = (session) => (session.project ? isWorkFolder(session.project, workRoot) : session.account === 'work');
  const part = (wantWork) => {
    const sessions = (document.sessions ?? []).filter((session) => isWork(session) === wantWork);
    const signatures = new Set(sessions.flatMap((session) => (session.signals ?? []).map((signal) => signal.signature)));
    return { ...document, repeatedSignatures: (document.repeatedSignatures ?? []).filter((repeated) => signatures.has(repeated.signature)), sessions };
  };
  return { personal: part(false), work: part(true) };
}

function workRootOf() {
  const workRoot = process.env.MPX_WORK;
  if (!workRoot || !isAbsolute(workRoot)) throw new Error('MPX_WORK must be set to an absolute path, or work projects cannot be told apart.');
  return workRoot;
}

async function splitCommand(weekDirectory) {
  const workRoot = workRootOf();
  const problems = [];
  const lines = [];
  const inputs = [
    { name: 'Agreed points', file: join(AGREED_POINTS_DIRECTORY, 'index.json'), output: SPLIT_INDEX_FILE, split: splitAgreedPoints, count: (part) => plural(part.projects.length, 'project') },
    { name: 'Retro signals', file: RETRO_SIGNALS_FILE, output: SPLIT_RETRO_FILE, split: splitRetroSignals, count: (part) => plural(part.sessions.length, 'session') },
  ];
  for (const input of inputs) {
    const whole = await readPeriodJson(join(weekDirectory, input.file), problems);
    if (!whole) {
      lines.push(`${input.name}: no ${input.file}; nothing split.`);
      continue;
    }
    const { personal, work } = input.split(whole, workRoot);
    await writeSourceFile(join(weekDirectory, PERSONAL_DIRECTORY, input.output), personal);
    await writeSourceFile(join(weekDirectory, WORK_DIRECTORY, input.output), work);
    lines.push(`${input.name}: ${input.count(personal)} personal in ${join(weekDirectory, PERSONAL_DIRECTORY, input.output)}; ${input.count(work)} work, for the work session.`);
  }
  console.log([...lines, ...problems].join('\n'));
  return problems.length === 0 ? 0 : 1;
}

/** The work session's tools: whole read tools, and shell commands only as narrow permission rules. */
export function workSessionPermissions(projectFolders) {
  const gitRules = projectFolders.flatMap((folder) => ['fetch', 'log', 'grep', 'show'].map((command) => `Bash(git -C ${forwardSlashes(folder)} ${command}:*)`));
  return {
    tools: ['Read', 'Grep', 'Glob', 'Write', 'Agent'],
    settings: {
      permissions: {
        allow: [
          `Bash(node ${forwardSlashes(reviewInboxScript)}:*)`,
          ...gitRules,
          ...['gh pr list', 'gh issue list', 'glab mr list', 'glab issue list'].map((command) => `Bash(${command}:*)`),
        ],
      },
    },
  };
}

/** The work session's prompt: the paths it needs, filled into the named file of gatherers/. */
export async function workSessionPrompt(weekDirectory, templateName = 'work-projects.md') {
  const template = await readFile(join(skillDirectory, 'gatherers', templateName), 'utf8');
  const values = {
    '%WEEKLY_BRIEF_SKILL%': join(skillDirectory, 'SKILL.md'),
    '%FORGOTTEN_WORK_SKILL%': join(dirname(dirname(reviewInboxScript)), 'SKILL.md'),
    '%INBOX%': `node ${forwardSlashes(reviewInboxScript)}`,
    '%INDEX%': join(weekDirectory, WORK_DIRECTORY, SPLIT_INDEX_FILE),
    '%DIGESTS%': join(weekDirectory, AGREED_POINTS_DIRECTORY),
    '%RUN_FOLDER%': join(weekDirectory, WORK_DIRECTORY, 'forgotten-work'),
    '%RETRO_SIGNALS%': join(weekDirectory, WORK_DIRECTORY, SPLIT_RETRO_FILE),
    '%MAX_PROJECTS%': String(MAX_PROJECTS),
    '%MAX_ASSESSED%': String(MAX_ASSESSED),
  };
  return Object.entries(values).reduce((prompt, [placeholder, value]) => prompt.replaceAll(placeholder, forwardSlashes(value)), template);
}

/** The folders of the work projects with findings no agent has assessed. */
async function unassessedWorkFolders(indexPath) {
  const places = await reviewInbox.projectPlaces(indexPath);
  const projects = new Set((await reviewInbox.unassessedFindings()).map(({ project }) => project));
  return [...projects].map((project) => places.get(project)).filter((place) => place?.part === 'work').map((place) => place.folder);
}

const indexedFolders = (index) => (index?.projects ?? []).map((project) => project.folder).filter(Boolean);

async function startWorkSession(weekDirectory, { resultName, prompt, projectFolders }) {
  if (!contentRoot()) throw new Error('MPX_ACTIVE_CONTENT_ROOT is not set; launch through cc or ccw.');
  const workDirectory = join(weekDirectory, WORK_DIRECTORY);
  const { tools, settings } = workSessionPermissions(projectFolders);
  const settingsPath = join(workDirectory, 'settings.json');
  await writeSourceFile(settingsPath, settings);
  const [account, status, detail] = await runGatherer({
    account: 'work', resultName, tools, prompt, cwd: weekDirectory, sourcesDirectory: workDirectory, timeoutMilliseconds: TIMEOUT_MILLISECONDS, settingsPath,
  });
  console.log(`${account}: ${status} (${detail})`);
  return status === 'ok' ? 0 : 2;
}

async function judgeCommand(weekDirectory) {
  const problems = [];
  const workDirectory = join(weekDirectory, WORK_DIRECTORY);
  const index = await readPeriodJson(join(workDirectory, SPLIT_INDEX_FILE), problems);
  const retro = await readPeriodJson(join(workDirectory, SPLIT_RETRO_FILE), problems);
  const unassessedFolders = await unassessedWorkFolders(index ? join(workDirectory, SPLIT_INDEX_FILE) : undefined);
  const projectFolders = [...new Set([...indexedFolders(index), ...unassessedFolders])];
  if (projectFolders.length === 0 && (retro?.sessions ?? []).length === 0) {
    await writeSourceFile(join(weekDirectory, WORK_RESULT_FILE), { status: 'ok', durationMilliseconds: 0, costUsd: 0, data: { retro: [], audited: [], leftOut: [], gaps: [], problems } });
    console.log('work: ok (no work project or session to judge; no session started)');
    return 0;
  }
  return startWorkSession(weekDirectory, { prompt: await workSessionPrompt(weekDirectory), projectFolders });
}

async function evaluateCommand(weekDirectory) {
  const problems = [];
  const indexPath = join(weekDirectory, WORK_DIRECTORY, SPLIT_INDEX_FILE);
  const index = await readPeriodJson(indexPath, problems);
  const projectFolders = await unassessedWorkFolders(index ? indexPath : undefined);
  if (projectFolders.length === 0) {
    console.log('work: ok (no work finding waits for an assessment; no session started)');
    return 0;
  }
  return startWorkSession(weekDirectory, { resultName: EVALUATION_RESULT, prompt: await workSessionPrompt(weekDirectory, 'work-evaluation.md'), projectFolders });
}

const COMMANDS = { split: splitCommand, judge: judgeCommand, evaluate: evaluateCommand };

async function main([command, weekDirectory, ...extraArguments]) {
  if (!COMMANDS[command] || !weekDirectory || !isAbsolute(weekDirectory) || extraArguments.length > 0) {
    console.error(USAGE);
    return 1;
  }
  try {
    await readPeriodStart(weekDirectory, 'weekly');
    return await COMMANDS[command](weekDirectory);
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
