import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const scriptDirectory = resolve('content/skills/morning-brief/scripts');
const { pipelineAlertState } = await import(pathToFileURL(join(scriptDirectory, 'pipeline-state.mjs')).href);

type Json = Record<string, any>;
type ProgramCall = { program: string; programArguments: string[]; timeoutMilliseconds: number };
type ProgramResult = { ok: boolean; stdout: string; stderr: string; failure: string | null };

const GITLAB_REMOTE = { forge: 'gitlab', host: 'gitlab.example', fullName: 'yoursafe/company-coding', web: 'https://gitlab.example/yoursafe/company-coding' };
const GITHUB_REMOTE = { forge: 'github', host: 'github.com', fullName: 'Owner/web-app', web: 'https://github.com/Owner/web-app' };
const repositories = [
  { name: 'company-coding', remote: GITLAB_REMOTE },
  { name: 'company-coding.glossary', remote: GITLAB_REMOTE },
  { name: 'web-app', remote: GITHUB_REMOTE },
  { name: 'gerrit-project', remote: { forge: 'gerrit', host: 'gerrit.example', fullName: 'gerrit-project', web: null } },
  { name: 'no-remote', remote: null },
];
const MERGE_REQUEST_ALERT = { kind: 'pipeline', project: 'Yoursafe / company-coding', title: 'Failed pipeline for feat/ui-blocks (#20685, #20686, commit 5d620d3c, !24)' };
const PIPELINE_URL = 'https://gitlab.example/yoursafe/company-coding/-/pipelines/20686';
const MERGE_REQUEST_URL = 'https://gitlab.example/yoursafe/company-coding/-/merge_requests/24';

const answered = (value: unknown): ProgramResult => ({ ok: true, stdout: JSON.stringify(value), stderr: '', failure: null });

function fakeProgram(calls: ProgramCall[], answer: ProgramResult) {
  return async (program: string, programArguments: string[], timeoutMilliseconds: number) => {
    calls.push({ program, programArguments, timeoutMilliseconds });
    return answer;
  };
}

async function stateOf(alert: Json, answer: ProgramResult): Promise<{ state: Json; calls: ProgramCall[] }> {
  const calls: ProgramCall[] = [];
  const state = await pipelineAlertState(alert, repositories, fakeProgram(calls, answer));
  return { state, calls };
}

test('a merge request whose head pipeline still fails is failing and links that pipeline', async () => {
  const { state, calls } = await stateOf(MERGE_REQUEST_ALERT, answered({ state: 'opened', web_url: MERGE_REQUEST_URL, head_pipeline: { id: 20686, status: 'failed', web_url: PIPELINE_URL } }));
  assert.deepEqual(calls.map(({ program, programArguments }) => [program, ...programArguments]), [
    ['glab', 'api', '--hostname', 'gitlab.example', 'projects/yoursafe%2Fcompany-coding/merge_requests/24'],
  ], 'the merge request is asked once though two checkouts share the remote');
  assert.ok((calls[0]?.timeoutMilliseconds ?? 0) > 0, 'the forge is asked with a bounded timeout');
  assert.deepEqual(state, { outcome: 'failing', state: 'pipeline failed', link: PIPELINE_URL });
});

test('a failing merge request without a pipeline address links the merge request', async () => {
  const { state } = await stateOf(MERGE_REQUEST_ALERT, answered({ state: 'opened', web_url: MERGE_REQUEST_URL, head_pipeline: { id: 20686, status: 'failed' } }));
  assert.deepEqual(state, { outcome: 'failing', state: 'pipeline failed', link: MERGE_REQUEST_URL });
});

test('a merge request merged, closed, passing, running or without a pipeline is no longer failing', async () => {
  const cases: [Json, string][] = [
    [{ state: 'merged', web_url: MERGE_REQUEST_URL, head_pipeline: { status: 'failed', web_url: PIPELINE_URL } }, 'merge request merged'],
    [{ state: 'closed', web_url: MERGE_REQUEST_URL, head_pipeline: null }, 'merge request closed'],
    [{ state: 'opened', web_url: MERGE_REQUEST_URL, head_pipeline: { status: 'success', web_url: PIPELINE_URL } }, 'pipeline success'],
    [{ state: 'opened', web_url: MERGE_REQUEST_URL, head_pipeline: { status: 'running', web_url: PIPELINE_URL } }, 'pipeline running'],
    [{ state: 'opened', web_url: MERGE_REQUEST_URL, head_pipeline: null }, 'no pipeline'],
  ];
  for (const [mergeRequest, description] of cases) {
    const { state } = await stateOf(MERGE_REQUEST_ALERT, answered(mergeRequest));
    assert.deepEqual(state, { outcome: 'passing', state: description, link: null }, description);
  }
});

test('a GitLab alert without a merge request asks for the branch\'s latest pipeline', async () => {
  const alert = { kind: 'pipeline', project: 'yoursafe/Company-Coding', title: 'Failed pipeline for release/2026.12 (#20700, commit abc123)' };
  const { state, calls } = await stateOf(alert, answered([{ id: 20701, status: 'success', web_url: 'https://gitlab.example/p/20701' }]));
  assert.deepEqual(calls[0]?.programArguments, ['api', '--hostname', 'gitlab.example', 'projects/yoursafe%2Fcompany-coding/pipelines?ref=release%2F2026.12&per_page=1']);
  assert.deepEqual(state, { outcome: 'passing', state: 'pipeline success', link: null });
});

test('a GitHub alert asks for the branch\'s latest workflow run', async () => {
  const alert = { kind: 'pipeline', project: 'owner / web-app', title: 'Run failed for main (CI)' };
  const failedRun = { status: 'completed', conclusion: 'failure', html_url: 'https://github.com/Owner/web-app/actions/runs/7' };
  const failing = await stateOf(alert, answered({ workflow_runs: [failedRun] }));
  assert.deepEqual(failing.calls.map(({ program, programArguments }) => [program, ...programArguments]), [
    ['gh', 'api', '--hostname', 'github.com', 'repos/Owner/web-app/actions/runs?branch=main&per_page=1'],
  ]);
  assert.deepEqual(failing.state, { outcome: 'failing', state: 'run failure', link: failedRun.html_url });

  const running = await stateOf(alert, answered({ workflow_runs: [{ status: 'in_progress', conclusion: null, html_url: failedRun.html_url }] }));
  assert.deepEqual(running.state, { outcome: 'passing', state: 'run in_progress', link: null });
  const passed = await stateOf(alert, answered({ workflow_runs: [{ status: 'completed', conclusion: 'success', html_url: failedRun.html_url }] }));
  assert.deepEqual(passed.state, { outcome: 'passing', state: 'run success', link: null });
});

test('an alert the forge cannot be asked about is unchecked with the reason', async () => {
  const neverAsked = fakeProgram([], answered({}));
  const cases: [Json, RegExp][] = [
    [{ ...MERGE_REQUEST_ALERT, project: 'Elsewhere / unknown' }, /no repository in repos\.json has the remote elsewhere\/unknown/],
    [{ ...MERGE_REQUEST_ALERT, project: 'gerrit-project' }, /gerrit cannot be asked/],
    [{ ...MERGE_REQUEST_ALERT, title: 'Pipeline failed' }, /names neither a merge request \(!N\) nor a branch/],
  ];
  for (const [alert, reason] of cases) {
    const state = await pipelineAlertState(alert, repositories, neverAsked);
    assert.equal(state.outcome, 'unchecked');
    assert.match(state.reason, reason);
  }
  assert.match((await pipelineAlertState(MERGE_REQUEST_ALERT, undefined, neverAsked)).reason, /no readable sources\/repos\.json/);

  const missingTool = await stateOf(MERGE_REQUEST_ALERT, { ok: false, stdout: '', stderr: '', failure: 'spawn glab ENOENT' });
  assert.deepEqual(missingTool.state, { outcome: 'unchecked', reason: 'glab failed: spawn glab ENOENT' });
  const timedOut = await stateOf(MERGE_REQUEST_ALERT, { ok: false, stdout: '', stderr: '', failure: 'timed out after 20 s' });
  assert.deepEqual(timedOut.state, { outcome: 'unchecked', reason: 'glab failed: timed out after 20 s' });
  const unreadable = await stateOf(MERGE_REQUEST_ALERT, { ok: true, stdout: 'not json', stderr: '', failure: null });
  assert.equal(unreadable.state.outcome, 'unchecked');
  assert.match(unreadable.state.reason, /glab gave an unreadable answer/);
});
