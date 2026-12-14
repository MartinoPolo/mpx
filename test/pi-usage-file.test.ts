import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseFooterQuota } from '../src/pi-footer-data.js';
import { piUsageFilePath, publishPiUsage, type PiUsageObservation } from '../src/pi-usage-file.js';

const observedAt = 1_800_000_000_000;
const headers = {
  'x-codex-primary-used-percent': '42.5',
  'x-codex-primary-window-minutes': '300',
  'x-codex-primary-reset-after-seconds': '120',
  'x-codex-secondary-used-percent': '18',
  'x-codex-secondary-window-minutes': '10080',
  'x-codex-secondary-reset-at': '1800500000',
};

function observation(overrides: Partial<PiUsageObservation> = {}): PiUsageObservation {
  return { account: 'work', provider: 'openai-codex', windows: parseFooterQuota(headers, observedAt)!, observedAt, ...overrides };
}

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mpx-pi-usage-'));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

async function readUsage(directory: string, account: 'personal' | 'work' = 'work'): Promise<unknown> {
  return JSON.parse(await readFile(piUsageFilePath(account, directory), 'utf8'));
}

test('the usage file path is per account in the system temp folder', () => {
  assert.equal(piUsageFilePath('personal'), path.join(os.tmpdir(), 'pi-usage-personal.json'));
  assert.equal(piUsageFilePath('work', 'folder'), path.join('folder', 'pi-usage-work.json'));
});

test('publishes both windows in the status file units and nothing else', () => withDirectory(async directory => {
  await publishPiUsage(observation(), directory);
  assert.deepEqual(await readUsage(directory), {
    version: 1, account: 'work', provider: 'openai-codex', observedAt: 1_800_000_000,
    fiveHour: { usedPercent: 42.5, resetsAt: 1_800_000_120 },
    sevenDay: { usedPercent: 18, resetsAt: 1_800_500_000 },
  });
  assert.deepEqual(await readdir(directory), ['pi-usage-work.json']);
}));

test('a missing window is omitted and windows are identified by length only', () => withDirectory(async directory => {
  const sevenDay = { label: '7d', windowMinutes: 10_080, usedPercent: 3 };
  await publishPiUsage(observation({ account: 'personal', windows: [sevenDay] }), directory);
  assert.deepEqual(await readUsage(directory, 'personal'), {
    version: 1, account: 'personal', provider: 'openai-codex', observedAt: 1_800_000_000, sevenDay: { usedPercent: 3 },
  });
  await publishPiUsage(observation({
    windows: [{ label: '5h', usedPercent: 9 }, { label: '1h', windowMinutes: 60, usedPercent: 50 }, sevenDay],
  }), directory);
  assert.deepEqual(await readUsage(directory), {
    version: 1, account: 'work', provider: 'openai-codex', observedAt: 1_800_000_000, sevenDay: { usedPercent: 3 },
  });
}));

test('nothing is written for another provider, without an account, or without a known window', () => withDirectory(async directory => {
  await publishPiUsage(observation({ provider: 'anthropic' }), directory);
  await publishPiUsage(observation({ account: undefined }), directory);
  await publishPiUsage(observation({ account: 'legacy' }), directory);
  await publishPiUsage(observation({ windows: [{ label: '5h', usedPercent: 9 }] }), directory);
  assert.deepEqual(await readdir(directory), []);
}));

test('an unchanged or older observation does not rewrite the file', () => withDirectory(async directory => {
  await publishPiUsage(observation(), directory);
  const target = piUsageFilePath('work', directory);
  const past = new Date('2020-01-01T00:00:00Z');
  await utimes(target, past, past);
  await publishPiUsage(observation({ observedAt: observedAt + 500 }), directory);
  assert.equal((await stat(target)).mtimeMs, past.getTime(), 'the same content within the second is not rewritten');
  await publishPiUsage(observation({ observedAt: observedAt - 60_000, windows: [{ label: '7d', windowMinutes: 10_080, usedPercent: 1 }] }), directory);
  assert.equal((await readUsage(directory) as { observedAt: number }).observedAt, 1_800_000_000);
}));

test('a failing write resolves without throwing', async () => withDirectory(async directory => {
  const notADirectory = path.join(directory, 'file');
  await writeFile(notADirectory, '');
  await assert.doesNotReject(publishPiUsage(observation(), notADirectory));
  await publishPiUsage(observation(), directory);
  assert.equal((await readUsage(directory) as { account: string }).account, 'work', 'a failure does not block later writes');
}));
