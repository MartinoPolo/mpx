import assert from 'node:assert/strict';
import test from 'node:test';

interface OutboxMessage { content: string; details: unknown }
interface CompletionOutbox {
  add(item: { ids: string[]; build(ids: readonly string[]): OutboxMessage }): void;
  onAgentEnd(): void;
  pause(): void;
  resume(): void;
  dispose(): void;
}
interface OutboxModule {
  NOTIFICATION_HOLD_MS: number;
  CompletionOutbox: new (send: (message: OutboxMessage) => void, parentRunning: () => boolean) => CompletionOutbox;
}
interface InvocationConfigModule {
  resolveAgentInvocationConfig(
    agentConfig: { model?: string; thinking?: string } | undefined,
    params: { model?: string; thinking?: string },
  ): { modelInput?: string; modelFromParams: boolean; thinking?: string };
}

const upstream = (file: string) => new URL(`../node_modules/@tintinweb/pi-subagents/src/${file}`, import.meta.url).href;
const { CompletionOutbox, NOTIFICATION_HOLD_MS } = await import(upstream('completion-outbox.ts')) as OutboxModule;
const { resolveAgentInvocationConfig } = await import(upstream('invocation-config.ts')) as InvocationConfigModule;

const afterHold = () => new Promise(resolve => setTimeout(resolve, NOTIFICATION_HOLD_MS + 50));
const item = (id: string) => ({ ids: [id], build: (ids: readonly string[]) => ({ content: ids.join(','), details: {} }) });

test('completions wait while the parent works and arrive once its run ends', async () => {
  const sent: string[] = [];
  let running = true;
  const outbox = new CompletionOutbox(message => sent.push(message.content), () => running);
  outbox.add(item('one'));
  await afterHold();
  assert.deepEqual(sent, []);
  running = false;
  outbox.onAgentEnd();
  await afterHold();
  assert.deepEqual(sent, ['one']);
  outbox.dispose();
});

test('a cancelled parent receives nothing until it acts again', async () => {
  const sent: string[] = [];
  const outbox = new CompletionOutbox(message => sent.push(message.content), () => false);
  outbox.pause();
  outbox.add(item('one'));
  outbox.onAgentEnd();
  await afterHold();
  assert.deepEqual(sent, []);
  outbox.resume();
  outbox.onAgentEnd();
  await afterHold();
  assert.deepEqual(sent, ['one']);
  outbox.dispose();
});

test('one delivery carries a bounded batch and the rest follows the next run', async () => {
  const sent: string[] = [];
  const outbox = new CompletionOutbox(message => sent.push(message.content), () => false);
  for (const id of ['one', 'two', 'three', 'four']) outbox.add(item(id));
  await afterHold();
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0] ?? '', /four/);
  outbox.onAgentEnd();
  await afterHold();
  assert.match(sent[1] ?? '', /four/);
  outbox.dispose();
});

test('an explicit model and thinking level override the agent file', () => {
  const agentFile = { model: 'openai-codex/luna', thinking: 'high' };
  const explicit = resolveAgentInvocationConfig(agentFile, { model: 'openai-codex/gpt-6', thinking: 'medium' });
  assert.equal(explicit.modelInput, 'openai-codex/gpt-6');
  assert.equal(explicit.modelFromParams, true);
  assert.equal(explicit.thinking, 'medium');
  const defaults = resolveAgentInvocationConfig(agentFile, {});
  assert.equal(defaults.modelInput, 'openai-codex/luna');
  assert.equal(defaults.modelFromParams, false);
  assert.equal(defaults.thinking, 'high');
});
