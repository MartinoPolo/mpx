import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { summariseQuestions, voiceInbox } from '../src/voice-inbox.ts';

const projectFolder = resolve('project');
const session = { projectFolder, title: 'Review', account: 'personal', harness: 'codex', openHitlCount: 1, priority: 2 };
const question = { title: 'Choose', itemId: 'original', kind: 'question', status: 'open', evidence: [], createdAt: '2026-03-01' };

test('only opens personal checkout matches, returning unanswered questions with the original identity', async () => {
  const routes: string[] = [];
  const result = await voiceInbox([projectFolder], async route => {
    routes.push(route);
    if (route === 'live-sessions') return {
      orcaAvailable: true,
      live: [
        { ...session, sessionId: 'active' },
        { ...session, account: null },
        { ...session, account: 'work' },
        { ...session, projectFolder: projectFolder + '-other' },
        { ...session, openHitlCount: 0 },
      ],
      closed: [{ ...session, sessionId: 'old' }],
    };
    const old = route.includes('/old?');
    return {
      sessionId: old ? 'old' : 'active', account: 'personal', projectPath: projectFolder, lifecycle: old ? 'closed-unresolved' : 'open',
      groups: [{ items: [
        { ...question, blocker: old }, { ...question, kind: 'todo' },
        ...['replied', 'answered', 'closed'].map(status => ({ ...question, status })),
      ] }],
    };
  });
  assert.deepEqual(routes, ['live-sessions', 'hitl/sessions/active?include=replied', 'hitl/sessions/old?include=replied']);
  assert.deepEqual(result.questions.map(item => [item.sessionId, item.itemId]), [['old', 'original'], ['active', 'original']]);
  assert.deepEqual(summariseQuestions(result.questions).map(item => item.sessionId), ['old', 'active']);
});

test('prepares just the selected session and keeps full answers out of the index', async () => {
  const result = await voiceInbox([projectFolder], async route => {
    if (route === 'live-sessions') return {
      orcaAvailable: true, closed: [], live: ['selected', 'other'].map(sessionId => ({ ...session, sessionId })),
    };
    assert.equal(route, 'hitl/sessions/selected?include=replied');
    return {
      sessionId: 'selected', account: 'personal', projectPath: projectFolder, lifecycle: 'open',
      groups: [{ items: [{ ...question, body: 'long text' }, { ...question, itemId: 'more' }] }],
    };
  }, 'selected');
  assert.deepEqual(result.unavailable, []);
  const summary = summariseQuestions(result.questions);
  assert.equal(summary[0]?.count, 2);
  assert.doesNotMatch(JSON.stringify(summary), /long text/);
});

test('reports incomplete reads and changed ownership without reviving parked questions', async () => {
  const result = await voiceInbox([projectFolder], async route => {
    if (route === 'live-sessions') return {
      orcaAvailable: false, live: [], closed: ['missing', 'changed', 'parked'].map(sessionId => ({ ...session, sessionId })),
    };
    if (route.includes('/missing?')) throw new Error('unavailable');
    const parked = route.includes('/parked?');
    return {
      sessionId: parked ? 'parked' : 'changed', account: parked ? 'personal' : 'work', projectPath: projectFolder,
      lifecycle: parked ? 'parked' : 'open', groups: [{ items: [question] }],
    };
  });
  assert.equal(result.orcaAvailable, false);
  assert.deepEqual(result.questions, []);
  assert.deepEqual(result.unavailable.sort(), ['changed', 'missing']);
});
