#!/usr/bin/env node
// Measures and merges one fix the weekly run builds without asking, so neither the number nor the merge rests on an
// agent's word. fixable.mjs names the findings, small-fix-rules.mjs holds the rules.
//
//   measure <week directory> --id <id> --worktree <folder> --moment before|after --metric failures|seconds|number
//           --words "<what is measured>" -- node <arguments>
//       runs the command RUNS times in the worktree, which has nothing uncommitted: `before` on the default branch, once,
//       and `after`, the same command, on the pull request's last commit
//   merge <week directory> --id <id> --pr <url> --did "<what changed>" --checked "<how a second agent checked it>"
//       merges that exact commit when the setting still allows it, the files and the numbers pass the rules and the
//       branch holds the latest default branch, then records the outcome
//
// Exit code 0 when done, 3 when the rules refuse it, 2 on wrong usage, 1 on failure. A refused fix is left unbuilt.
import { execFile, spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { reviewInbox } from './review-inbox.mjs';
import { measureOf, METRICS, readFixPermission, refusalOfBaseline, refusalOfFiles, RUNS } from './small-fix-rules.mjs';

const RUN_TIMEOUT_MILLISECONDS = 120_000;
const COMMAND_TIMEOUT_MILLISECONDS = 60_000;
const MOMENTS = ['before', 'after'];
// A measured command gets no key it could spend money or reach an account with.
const SECRET_VARIABLE = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;
const PASSED_CHECKS = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];
const UNFINISHED_CHECKS = ['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED'];
const PULL_REQUEST = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/;

class UsageError extends Error {}
class Refused extends Error {}

const execute = promisify(execFile);
const run = async (program, commandArguments, folder) => (await execute(program, commandArguments, { cwd: folder, timeout: COMMAND_TIMEOUT_MILLISECONDS, maxBuffer: 32 * 1024 * 1024, windowsHide: true })).stdout.trim();
const git = (folder, ...commandArguments) => run('git', commandArguments, folder);
const runGithub = (commandArguments, folder) => run('gh', commandArguments, folder);

const isAncestor = (folder, older, newer) => git(folder, 'merge-base', '--is-ancestor', older, newer).then(() => true, () => false);
const repositoryOf = async (folder) => /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(await git(folder, 'config', '--get', 'remote.origin.url'))?.[1]?.toLowerCase() ?? null;

async function findFix(weekDirectory, id) {
  const { reason, period, candidates } = await readFixPermission(weekDirectory);
  if (reason !== null) throw new Refused(reason);
  const fix = candidates.find(({ finding }) => finding.id === id && finding.claimedBy === period);
  if (!fix) throw new Refused(`fixable.mjs does not name ${id} this week, or the user decided it meanwhile`);
  return fix;
}

/** The default branch of `origin`, fetched. */
async function fetchDefaultBranch(folder) {
  const name = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(await git(folder, 'ls-remote', '--symref', 'origin', 'HEAD'))?.[1];
  if (!name) throw new Error('origin names no default branch');
  await git(folder, 'fetch', '--quiet', 'origin', name);
  return { name, commit: await git(folder, 'rev-parse', `refs/remotes/origin/${name}`) };
}

function stop(child) {
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  else process.kill(-child.pid, 'SIGKILL');
}

/** One run of the command: whether it failed, how long it took and the last line it printed. */
function runOnce(commandArguments, folder) {
  return new Promise((done, failed) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !SECRET_VARIABLE.test(name)));
    const startedAt = performance.now();
    const child = spawn(process.execPath, commandArguments, { cwd: folder, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32' });
    let printed = '';
    let isLate = false;
    const timer = setTimeout(() => {
      isLate = true;
      stop(child);
    }, RUN_TIMEOUT_MILLISECONDS);
    child.stdout.setEncoding('utf8').on('data', (text) => {
      printed = (printed + text).slice(-4096);
    });
    child.on('error', failed);
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      if (isLate) failed(new Refused(`a run took longer than ${RUN_TIMEOUT_MILLISECONDS / 1000} seconds`));
      else done({ hasFailed: exitCode !== 0, seconds: (performance.now() - startedAt) / 1000, lastLine: printed.trim().split('\n').at(-1)?.trim() ?? '' });
    });
  });
}

function valueOf({ hasFailed, seconds, lastLine }, metric) {
  if (metric === METRICS.failures) return Number(hasFailed);
  if (hasFailed) throw new Refused('the measured command failed');
  if (metric === METRICS.seconds) return Math.round(seconds * 100) / 100;
  const number = Number(lastLine);
  if (lastLine === '' || !Number.isFinite(number)) throw new Refused('the last line the command prints is no number');
  return number;
}

export async function measureFix({ weekDirectory, id, worktree, moment, metric, words, command }) {
  if (!MOMENTS.includes(moment) || !Object.values(METRICS).includes(metric) || !words?.trim() || command[0] !== 'node' || command.length < 2) throw new UsageError('measure needs a moment, a metric, words and a node command.');
  const { project, folder, finding } = await findFix(weekDirectory, id);
  if ((await repositoryOf(worktree)) !== (await repositoryOf(folder))) throw new Refused(`${worktree} is no worktree of ${folder}`);
  if (await git(worktree, 'status', '--porcelain')) throw new Refused(`${worktree} holds uncommitted changes`);
  const commit = await git(worktree, 'rev-parse', 'HEAD');
  const { commit: defaultCommit } = await fetchDefaultBranch(worktree);
  const { before } = finding.smallFix ?? {};
  if (moment === 'before') {
    if (before) throw new Refused('the state before is already measured');
    if (!(await isAncestor(worktree, commit, defaultCommit))) throw new Refused('the state before is measured on the default branch, without the change');
  } else if (!before) throw new Refused('the state before was not measured');
  const values = [];
  for (let count = 0; count < RUNS; count += 1) values.push(valueOf(await runOnce(command.slice(1), worktree), metric));
  const measured = { metric, words: words.trim(), command, values, commit, at: new Date().toISOString() };
  const refusal = moment === 'before' ? refusalOfBaseline(measured) : measureOf(before, measured).refusal;
  if (refusal) throw new Refused(refusal);
  await reviewInbox.keepFixMeasure(project, id, moment, measured);
  return `${id} ${moment}: ${values.join(', ')}`;
}

export async function mergeFix({ weekDirectory, id, pr, did, checked }, github = runGithub) {
  if (!did?.trim() || !checked?.trim()) throw new UsageError('merge needs what was done and how a second agent checked it.');
  const [, repository, number] = PULL_REQUEST.exec(pr ?? '') ?? [];
  if (!repository) throw new UsageError('--pr is the address of a GitHub pull request.');
  const { owner, folder, finding } = await findFix(weekDirectory, id);
  if (repository.toLowerCase() !== (await repositoryOf(folder))) throw new Refused(`${pr} is not in the repository of ${owner}`);
  const { before, after } = finding.smallFix ?? {};
  const { refusal, measure } = measureOf(before, after);
  if (refusal) throw new Refused(refusal);

  const defaultBranch = await fetchDefaultBranch(folder);
  const request = JSON.parse(await github(['pr', 'view', pr, '--json', 'state,baseRefName,headRefOid,isCrossRepository,mergeable,statusCheckRollup'], folder));
  if (request.state !== 'OPEN' || request.isCrossRepository !== false || request.baseRefName !== defaultBranch.name) throw new Refused(`${pr} is not an open pull request of the repository into ${defaultBranch.name}`);
  if (request.mergeable === 'UNKNOWN') throw new Error('GitHub has not yet worked out whether it merges; run this again in a moment.');
  if (request.mergeable !== 'MERGEABLE') throw new Refused(`GitHub says ${request.mergeable}`);
  if (request.headRefOid !== after.commit) throw new Refused('the state after was measured on another commit');
  const unpassed = request.statusCheckRollup.find((check) => !PASSED_CHECKS.includes(check.conclusion || check.state));
  if (unpassed) {
    const name = unpassed.name ?? unpassed.context;
    if (UNFINISHED_CHECKS.includes(unpassed.conclusion || unpassed.state || unpassed.status)) throw new Error(`The check ${name} still runs; run this again when it ends.`);
    throw new Refused(`the check ${name} did not pass`);
  }
  await git(folder, 'fetch', '--quiet', 'origin', `refs/pull/${number}/head`);
  if (!(await isAncestor(folder, defaultBranch.commit, after.commit)) || !(await isAncestor(folder, before.commit, after.commit))) throw new Refused(`the branch does not hold the latest ${defaultBranch.name}`);
  const files = JSON.parse(await github(['api', `repos/${repository}/pulls/${number}/files?per_page=100`], folder));
  const fileRefusal = refusalOfFiles(owner, files);
  if (fileRefusal) throw new Refused(fileRefusal);

  await github(['pr', 'merge', pr, '--merge', '--match-head-commit', after.commit], folder);
  await reviewInbox.recordOutcomes(owner, [{ id, did, checked, change: pr, measure }]);
  return `${id} merged: ${measure.before.value} → ${measure.after.value} ${measure.unit}, ${measure.metric}`;
}

const COMMANDS = {
  measure: { options: ['id', 'worktree', 'moment', 'metric', 'words'], run: (values, command) => measureFix({ ...values, worktree: resolve(values.worktree ?? ''), command }) },
  merge: { options: ['id', 'pr', 'did', 'checked'], run: (values) => mergeFix(values) },
};

async function main([commandName, weekDirectory, ...rest]) {
  const command = Object.hasOwn(COMMANDS, commandName ?? '') ? COMMANDS[commandName] : undefined;
  try {
    if (!command || !weekDirectory) throw new UsageError('Usage: small-fix.mjs measure|merge <week directory> --id <id> …, as the head of this file says.');
    const end = rest.indexOf('--');
    const named = end === -1 ? rest : rest.slice(0, end);
    let values;
    try {
      ({ values } = parseArgs({ args: named, options: Object.fromEntries(command.options.map((name) => [name, { type: 'string' }])) }));
    } catch (error) {
      throw new UsageError(error.message);
    }
    for (const name of command.options) if (!values[name]) throw new UsageError(`--${name} is required.`);
    console.log(await command.run({ ...values, weekDirectory }, end === -1 ? [] : rest.slice(end + 1)));
    return 0;
  } catch (error) {
    if (error instanceof Refused) {
      console.error(`Refused: ${error.message}. Leave it unbuilt and close its pull request.`);
      return 3;
    }
    console.error(error.message);
    return error instanceof UsageError ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
