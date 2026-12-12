import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { forwardToOrca, readEndpointFile } from '../src/claude-statusline/scripts/lib/orca-statusline-forward.mts';

const payload = JSON.stringify({ session_id: 's', rate_limits: { five_hour: { used_percentage: 12 } } });

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), 'mpx-orca-forward-'));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

function recorder() {
  const posts: { url: string; headers: Record<string, string>; body: URLSearchParams }[] = [];
  return { posts, post: async (url: string, headers: Record<string, string>, body: string) => { posts.push({ url, headers, body: new URLSearchParams(body) }); } };
}

test('endpoint files parse in cmd and shell syntax and ignore unrelated keys', () => {
  assert.deepEqual(readEndpointFile('set ORCA_AGENT_HOOK_PORT=51509\r\nset ORCA_AGENT_HOOK_TOKEN=abc\r\nset OTHER=1\r\n'),
    { ORCA_AGENT_HOOK_PORT: '51509', ORCA_AGENT_HOOK_TOKEN: 'abc' });
  assert.deepEqual(readEndpointFile("export ORCA_AGENT_HOOK_PORT='4000'\nORCA_AGENT_HOOK_ENV=production\n"),
    { ORCA_AGENT_HOOK_PORT: '4000', ORCA_AGENT_HOOK_ENV: 'production' });
});

test('forwards the payload with the endpoint file overriding stale environment values, then throttles', () => withDirectory(async directory => {
  const endpoint = path.join(directory, 'endpoint.cmd');
  await writeFile(endpoint, 'set ORCA_AGENT_HOOK_PORT=51509\r\nset ORCA_AGENT_HOOK_TOKEN=fresh\r\nset ORCA_AGENT_HOOK_ENV=production\r\nset ORCA_AGENT_HOOK_VERSION=1\r\n');
  const environment = { ORCA_PANE_KEY: 'tab:0123456789abcdef0123456789abcdef0123', ORCA_AGENT_HOOK_ENDPOINT: endpoint, ORCA_AGENT_HOOK_PORT: '1', ORCA_AGENT_HOOK_TOKEN: 'stale', CLAUDE_CONFIG_DIR: 'C:/claude-work' };
  const { posts, post } = recorder();

  assert.equal(await forwardToOrca(payload, { environment, now: 100_000, stampDirectory: directory, post }), true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.url, 'http://127.0.0.1:51509/statusline/claude');
  assert.equal(posts[0]!.headers['X-Orca-Agent-Hook-Token'], 'fresh');
  assert.deepEqual(Object.fromEntries(posts[0]!.body), {
    paneKey: environment.ORCA_PANE_KEY, configDir: 'C:/claude-work', env: 'production', version: '1', payload,
  });

  assert.equal(await forwardToOrca(payload, { environment, now: 110_000, stampDirectory: directory, post }), false);
  assert.equal(await forwardToOrca(payload, { environment, now: 115_000, stampDirectory: directory, post }), true);
  assert.equal(posts.length, 2);
}));

test('skips outside Orca, without rate limits, in background jobs and without a port', () => withDirectory(async directory => {
  const { posts, post } = recorder();
  const orca = { ORCA_PANE_KEY: 'pane', ORCA_AGENT_HOOK_PORT: '5', ORCA_AGENT_HOOK_TOKEN: 't' };
  const skip = async (environment: Record<string, string>, body = payload) =>
    assert.equal(await forwardToOrca(body, { environment, stampDirectory: directory, post }), false);
  await skip({});
  await skip(orca, JSON.stringify({ session_id: 's' }));
  await skip({ ...orca, CLAUDE_JOB_DIR: 'job' });
  await skip({ ORCA_PANE_KEY: 'pane', ORCA_AGENT_HOOK_TOKEN: 't' });
  assert.equal(posts.length, 0);
}));

test('a failing post never throws', () => withDirectory(async directory => {
  const environment = { ORCA_PANE_KEY: 'pane', ORCA_AGENT_HOOK_PORT: '5', ORCA_AGENT_HOOK_TOKEN: 't' };
  const post = async () => { throw new Error('connection refused'); };
  assert.equal(await forwardToOrca(payload, { environment, stampDirectory: directory, post }), false);
}));
