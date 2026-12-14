import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { QuotaWindowStatus } from './claude-statusline/scripts/lib/session-status-file.mts';
import { QUOTA_PROVIDER } from './pi-footer-quota.js';
import type { FooterQuotaWindow } from './pi-footer.js';

export const PI_USAGE_VERSION = 1;
const FIVE_HOUR_MINUTES = 5 * 60;
const SEVEN_DAY_MINUTES = 7 * 24 * 60;

export type PiUsageAccount = 'personal' | 'work';

export interface PiUsage {
  version: typeof PI_USAGE_VERSION;
  account: PiUsageAccount;
  provider: typeof QUOTA_PROVIDER;
  /** Unix seconds when the footer observed the numbers. */
  observedAt: number;
  fiveHour?: QuotaWindowStatus;
  sevenDay?: QuotaWindowStatus;
}

export interface PiUsageObservation {
  account: string | undefined;
  provider: string | undefined;
  windows: readonly FooterQuotaWindow[];
  /** Unix milliseconds, as the footer keeps it. */
  observedAt: number;
}

export function piUsageFilePath(account: PiUsageAccount, directory = os.tmpdir()): string {
  return path.join(directory, `pi-usage-${account}.json`);
}

function unixSeconds(milliseconds: number): number {
  return Math.floor(milliseconds / 1000);
}

function windowStatus(windows: readonly FooterQuotaWindow[], minutes: number): QuotaWindowStatus | undefined {
  const window = windows.find(candidate => candidate.windowMinutes === minutes);
  if (!window) return undefined;
  return { usedPercent: window.usedPercent, ...(window.resetAt === undefined ? {} : { resetsAt: unixSeconds(window.resetAt) }) };
}

export function piUsage(observation: PiUsageObservation): PiUsage | undefined {
  const { account, provider, windows, observedAt } = observation;
  if ((account !== 'personal' && account !== 'work') || provider !== QUOTA_PROVIDER) return undefined;
  const fiveHour = windowStatus(windows, FIVE_HOUR_MINUTES);
  const sevenDay = windowStatus(windows, SEVEN_DAY_MINUTES);
  if (!fiveHour && !sevenDay) return undefined;
  return {
    version: PI_USAGE_VERSION, account, provider, observedAt: unixSeconds(observedAt),
    ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}),
  };
}

function observedAtOf(content: string): number | undefined {
  try {
    const value: unknown = JSON.parse(content);
    if (value === null || typeof value !== 'object' || !('observedAt' in value)) return undefined;
    return typeof value.observedAt === 'number' ? value.observedAt : undefined;
  } catch {
    return undefined;
  }
}

async function writePiUsage(observation: PiUsageObservation, directory: string | undefined): Promise<void> {
  let temporary: string | undefined;
  try {
    const usage = piUsage(observation);
    if (!usage) return;
    const target = piUsageFilePath(usage.account, directory);
    const content = JSON.stringify(usage) + '\n';
    const previous = await readFile(target, 'utf8').catch(() => undefined);
    if (previous === content) return;
    const previousObservedAt = previous === undefined ? undefined : observedAtOf(previous);
    // Several sessions share one account's file; an older reading must not replace a newer one.
    if (previousObservedAt !== undefined && previousObservedAt > usage.observedAt) return;
    temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, content);
    await rename(temporary, target);
  } catch {
    if (temporary) await rm(temporary, { force: true }).catch(() => undefined);
  }
}

let pendingWrite: Promise<void> = Promise.resolve();

/** Never rejects: publishing is optional, the footer is not. */
export function publishPiUsage(observation: PiUsageObservation, directory?: string): Promise<void> {
  pendingWrite = pendingWrite.then(() => writePiUsage(observation, directory));
  return pendingWrite;
}
