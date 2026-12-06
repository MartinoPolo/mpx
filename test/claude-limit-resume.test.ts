import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chooseResumeAction, MAXIMUM_RESUMES_PER_DAY, parseLimitReset, scheduleLimitResume, transcriptProgressed, waitAndResume, type LimitResumeState } from '../src/claude-limit-resume.js';
import { handleClaudeHook } from '../src/claude-hooks.js';

const sessionId = '99f3549f-996f-441d-b7dc-1a0b0cd2aaf4';
const lateEvening = new Date('2026-12-05T22:15:03Z');

test('reads same-day, next-day and dated reset times in the named zone', () => {
  assert.equal(parseLimitReset("You've hit your 5-hour limit · resets 12:30am (Europe/Prague)", lateEvening)?.toISOString(), '2026-12-05T23:30:00.000Z');
  assert.equal(parseLimitReset("You've hit your session limit · resets 7pm (Europe/Prague) (error type rate_limit, HTTP 429)", new Date('2026-12-05T16:45:43Z'))?.toISOString(), '2026-12-05T18:00:00.000Z');
  assert.equal(parseLimitReset("You've hit your weekly limit · resets Dec 9, 3pm (Europe/Prague)", lateEvening)?.toISOString(), '2026-12-09T14:00:00.000Z');
  assert.equal(parseLimitReset("You've hit your weekly limit · resets Jan 2, 9am (Europe/Prague)", lateEvening)?.toISOString(), '2027-01-02T08:00:00.000Z');
  assert.equal(parseLimitReset('resets 6:20pm (America/New_York)', new Date('2026-07-01T12:00:00Z'))?.toISOString(), '2026-07-01T22:20:00.000Z');
  assert.equal(parseLimitReset('API Error: Rate limit reached', lateEvening), undefined);
  assert.equal(parseLimitReset('resets 3pm (Not/AZone)', lateEvening), undefined);
});

test('only a real assistant reply after the stop counts as resumed', () => {
  assert.equal(transcriptProgressed('{"type":"assistant","isApiErrorMessage":true,"error":"rate_limit"}\n{"type":"user"}\n'), false);
  assert.equal(transcriptProgressed('{"type":"user"}\n{"type":"assistant","message":{}}\n'), true);
});

test('chooses the resume action from the session and terminal state', () => {
  const running = { progressed: false, terminalStatus: 'running', terminalTail: ['> '] };
  assert.equal(chooseResumeAction(running), 'send-prompt');
  assert.equal(chooseResumeAction({ ...running, progressed: true }), 'skip-progressed');
  assert.equal(chooseResumeAction({ ...running, terminalStatus: 'exited' }), 'skip-terminal-gone');
  assert.equal(chooseResumeAction({ ...running, draft: 'half-typed' }), 'skip-draft');
  assert.equal(chooseResumeAction({ ...running, terminalTail: ['Your usage limit has reset', 'Press enter to continue'] }), 'press-enter');
  assert.equal(chooseResumeAction({ ...running, terminalTail: ['Continuing automatically at 3:45pm · Esc to cancel'] }), 'skip-native-wait');
  assert.equal(chooseResumeAction({ ...running, terminalTail: ['Message @reviewer…'] }), 'skip-subagent-view');
});

test('a rate-limit StopFailure in an Orca terminal schedules one waiter per session and respects the daily cap', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mpx-limit-resume-'));
  try {
    const transcriptPath = join(directory, 'transcript.jsonl');
    await writeFile(transcriptPath, '{"type":"user"}\n');
    const started: string[] = [];
    const schedule = (now = lateEvening) => scheduleLimitResume({ sessionId, transcriptPath, message: 'resets 12:30am (Europe/Prague)', terminalHandle: 'term_1', now, directory, startWaiter: (_statePath, token) => started.push(token) });

    assert.equal(await schedule(), undefined);
    assert.equal(await schedule(), undefined);
    const statePath = join(directory, `${sessionId}.json`);
    const state = JSON.parse(await readFile(statePath, 'utf8')) as LimitResumeState;
    assert.equal(started.length, 2);
    assert.equal(state.token, started[1]);
    assert.equal(state.transcriptOffset, '{"type":"user"}\n'.length);
    assert.equal(state.resetAt, '2026-12-05T23:30:00.000Z');

    await writeFile(statePath, JSON.stringify({ ...state, resumeTimes: Array(MAXIMUM_RESUMES_PER_DAY).fill(lateEvening.toISOString()) }));
    assert.match((await schedule()) ?? '', /already resumed/);
    assert.equal(await schedule(new Date('2026-12-06T23:00:00Z')), undefined);

    assert.equal(await waitAndResume(statePath, started[0]!, async () => {}), 'superseded');
    assert.equal(await scheduleLimitResume({ sessionId, message: 'resets 1am', directory, startWaiter: () => assert.fail('outside Orca') }), 'session is not in an Orca terminal');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the hook ignores StopFailure errors other than rate limits', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mpx-limit-resume-'));
  try {
    const result = await handleClaudeHook({ hook_event_name: 'StopFailure', error: 'server_error', session_id: sessionId, last_assistant_message: 'resets 1am' }, undefined, { ORCA_TERMINAL_HANDLE: 'term_1' }, directory, directory);
    assert.deepEqual(result, { code: 0, stdout: '', stderr: '' });
    const outside = await handleClaudeHook({ hook_event_name: 'StopFailure', error: 'rate_limit', session_id: sessionId, last_assistant_message: 'resets 1am' }, undefined, {}, directory, directory);
    assert.match(outside.stderr, /not in an Orca terminal/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
