// Whether the pipeline a failed-pipeline mail reports still fails, asked of its forge without a model: the repository
// is the repos.json remote whose full name the alert's project names, the merge request (`!N`) or branch (`for
// <branch>`) comes from the alert's title. GitLab answers through `glab api`, GitHub through `gh api`.
import { failureOf, runCommand } from './run-command.mjs';

const FORGE_TIMEOUT_MILLISECONDS = 20_000;
const MERGE_REQUEST_PATTERN = /!(\d+)\b/;
const BRANCH_PATTERN = /\bfor\s+([^\s(),;]+)/i;
const GITHUB_FAILED_CONCLUSIONS = ['failure', 'timed_out', 'startup_failure'];
const CLOSED_MERGE_REQUEST_STATES = ['merged', 'closed'];

const normalizedProject = (project) => String(project ?? '').trim().toLowerCase().replace(/\s*\/\s*/g, '/');
const failing = (state, link) => ({ outcome: 'failing', state, link });
const passing = (state) => ({ outcome: 'passing', state, link: null });
const unchecked = (reason) => ({ outcome: 'unchecked', reason });

async function askForge(runProgram, program, programArguments) {
  const result = await runProgram(program, programArguments, FORGE_TIMEOUT_MILLISECONDS);
  if (!result.ok) return { reason: `${program} failed: ${failureOf(result)}` };
  try {
    return { answer: JSON.parse(result.stdout) };
  } catch (error) {
    return { reason: `${program} gave an unreadable answer: ${error.message}` };
  }
}

function gitlabPipelineState(pipeline, fallbackLink) {
  if (!pipeline) return passing('no pipeline');
  if (pipeline.status === 'failed') return failing('pipeline failed', pipeline.web_url || fallbackLink || null);
  return passing(`pipeline ${pipeline.status}`);
}

async function gitlabState(remote, { mergeRequest, branch }, runProgram) {
  const project = `projects/${encodeURIComponent(remote.fullName)}`;
  const apiPath = mergeRequest ? `${project}/merge_requests/${mergeRequest}` : `${project}/pipelines?ref=${encodeURIComponent(branch)}&per_page=1`;
  const { answer, reason } = await askForge(runProgram, 'glab', ['api', '--hostname', remote.host, apiPath]);
  if (reason) return unchecked(reason);
  if (!mergeRequest) return gitlabPipelineState(Array.isArray(answer) ? answer[0] : undefined, null);
  if (CLOSED_MERGE_REQUEST_STATES.includes(answer?.state)) return passing(`merge request ${answer.state}`);
  return gitlabPipelineState(answer?.head_pipeline, answer?.web_url);
}

async function githubState(remote, branch, runProgram) {
  const apiPath = `repos/${remote.fullName}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=1`;
  const { answer, reason } = await askForge(runProgram, 'gh', ['api', '--hostname', remote.host, apiPath]);
  if (reason) return unchecked(reason);
  const run = answer?.workflow_runs?.[0];
  if (!run) return passing('no run');
  if (run.status !== 'completed') return passing(`run ${run.status}`);
  if (GITHUB_FAILED_CONCLUSIONS.includes(run.conclusion)) return failing(`run ${run.conclusion}`, run.html_url || null);
  return passing(`run ${run.conclusion}`);
}

// `failing` with the link of the failed pipeline, `passing` with the state that replaced the failure, or `unchecked`
// with why the forge could not be asked. `runProgram` stands in for runCommand in tests.
export async function pipelineAlertState(alert, repositories, runProgram = runCommand) {
  if (!Array.isArray(repositories)) return unchecked('no readable sources/repos.json');
  const project = normalizedProject(alert.project);
  const remote = repositories.map((repository) => repository?.remote).find((candidate) => candidate?.fullName && candidate.fullName.toLowerCase() === project);
  if (!remote) return unchecked(`no repository in repos.json has the remote ${project}`);
  const title = String(alert.title ?? '');
  const reference = { mergeRequest: title.match(MERGE_REQUEST_PATTERN)?.[1] ?? null, branch: title.match(BRANCH_PATTERN)?.[1] ?? null };
  if (remote.forge === 'gitlab' && (reference.mergeRequest || reference.branch)) return gitlabState(remote, reference, runProgram);
  if (remote.forge === 'github' && reference.branch) return githubState(remote, reference.branch, runProgram);
  if (remote.forge !== 'gitlab' && remote.forge !== 'github') return unchecked(`its forge ${remote.forge ?? 'unknown'} cannot be asked`);
  return unchecked('its title names neither a merge request (!N) nor a branch (for <branch>)');
}
