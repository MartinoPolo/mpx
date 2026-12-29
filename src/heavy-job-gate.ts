import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const GIGABYTE = 1024 ** 3;
const POLL_MILLISECONDS = 5_000;
const START_PAUSE_MILLISECONDS = 10_000;
const REFRESH_MILLISECONDS = 30_000;
const ABANDONED_AFTER_MILLISECONDS = 120_000;
const FULL_CPU_SHARE = 0.9;

export interface MachineReadings {
  now(): number;
  pause(milliseconds: number): Promise<void>;
  totalMemoryBytes(): number;
  freeMemoryBytes(): number;
  /** What programs may still reserve, page file included; undefined where that is unknown or unlimited. */
  remainingCommitBytes(): Promise<number | undefined>;
  busyCpuShare(): Promise<number>;
  isProcessAlive(processId: number): boolean;
}

export interface HeavyJob {
  readonly processId: number;
  readonly browser: boolean;
  readonly memoryGigabytes?: number;
  readonly longestWaitMinutes: number;
  /** Started by another heavy job, which already waited for both. */
  readonly nested: boolean;
}

type Resource = 'memory' | 'cpu';
interface Obstacle { readonly resource: Resource; readonly reason: string }
interface JobRecord {
  readonly processId: number;
  readonly browser: boolean;
  readonly memoryGigabytes: number;
  readonly since: number;
  readonly refreshedAt: number;
  /** Absent once the job runs. */
  readonly waitsFor?: Resource;
}

const recordFile = (directory: string, processId: number) => path.join(directory, `${processId}.json`);
const gigabytes = (bytes: number) => `${(bytes / GIGABYTE).toFixed(1)} GB`;

function writeRecord(directory: string, record: JobRecord): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(recordFile(directory, record.processId), JSON.stringify(record));
}

function readOtherJobs(directory: string, ownProcessId: number, machine: MachineReadings): JobRecord[] {
  mkdirSync(directory, { recursive: true });
  return readdirSync(directory).flatMap(name => {
    const processId = Number(path.parse(name).name);
    if (processId === ownProcessId) return [];
    const file = path.join(directory, name);
    if (!machine.isProcessAlive(processId)) {
      rmSync(file, { force: true });
      return [];
    }
    let record: JobRecord;
    try {
      record = JSON.parse(readFileSync(file, 'utf8')) as JobRecord;
    } catch {
      return []; // Its owner is writing it or has just removed it.
    }
    // Windows reuses process ids, so a living process alone does not prove that the job still exists.
    if (machine.now() - record.refreshedAt > ABANDONED_AFTER_MILLISECONDS) {
      rmSync(file, { force: true });
      return [];
    }
    return [record];
  });
}

function findEarlierWaiter(own: JobRecord, others: readonly JobRecord[]): Obstacle | undefined {
  const earlier = others.filter(other => {
    if (!other.waitsFor || other.since > own.since || (other.since === own.since && other.processId > own.processId)) return false;
    return other.waitsFor === 'cpu' ? own.browser : own.memoryGigabytes >= other.memoryGigabytes;
  });
  const resource = earlier[0]?.waitsFor;
  return resource && { resource, reason: `${earlier.length} earlier heavy job${earlier.length === 1 ? ' is' : 's are'} waiting for ${resource === 'cpu' ? 'the CPU' : 'memory'}` };
}

async function findShortage(own: JobRecord, others: readonly JobRecord[], reserveGigabytes: number, machine: MachineReadings): Promise<Obstacle | undefined> {
  const running = others.filter(other => !other.waitsFor);
  const claimedByStartingJobs = running
    .filter(other => machine.now() - other.since < START_PAUSE_MILLISECONDS)
    .reduce((sum, other) => sum + other.memoryGigabytes, 0);
  const neededBytes = (reserveGigabytes + claimedByStartingJobs + own.memoryGigabytes) * GIGABYTE;
  const freeBytes = machine.freeMemoryBytes();
  if (freeBytes < neededBytes) return { resource: 'memory', reason: `${gigabytes(freeBytes)} of memory is free and ${gigabytes(neededBytes)} is needed` };
  if (freeBytes < machine.totalMemoryBytes() / 2) {
    const remainingCommitBytes = await machine.remainingCommitBytes();
    if (remainingCommitBytes !== undefined && remainingCommitBytes < neededBytes) {
      return { resource: 'memory', reason: `programs can reserve only ${gigabytes(remainingCommitBytes)} more memory and ${gigabytes(neededBytes)} is needed` };
    }
  }
  if (own.browser && running.some(other => other.browser)) {
    const busyShare = await machine.busyCpuShare();
    if (busyShare >= FULL_CPU_SHARE) return { resource: 'cpu', reason: `the CPU is ${Math.round(busyShare * 100)}% busy and another browser job is running` };
  }
  return undefined;
}

/**
 * Resolves once the job may start, to a function that takes it off the list of running jobs. Every job is one small file
 * named after its process, so nothing outlives the jobs themselves.
 */
export async function enterHeavyJobGate(job: HeavyJob, directory: string, machine: MachineReadings, announce: (message: string) => void): Promise<() => void> {
  const totalGigabytes = machine.totalMemoryBytes() / GIGABYTE;
  const reserveGigabytes = Math.min(4, totalGigabytes / 12);
  const since = machine.now();
  let record: JobRecord = {
    processId: job.processId,
    browser: job.browser,
    memoryGigabytes: job.nested ? 0 : job.memoryGigabytes ?? Math.min(6, totalGigabytes / 8),
    since,
    refreshedAt: since,
  };
  const waitedMinutes = () => Math.round((machine.now() - since) / 60_000);

  while (!job.nested) {
    const others = readOtherJobs(directory, job.processId, machine);
    const isAnotherStarting = others.some(other => !other.waitsFor && machine.now() - other.since < START_PAUSE_MILLISECONDS);
    if (!record.waitsFor || !isAnotherStarting) {
      const obstacle = findEarlierWaiter(record, others) ?? await findShortage(record, others, reserveGigabytes, machine);
      const isOverdue = machine.now() - since >= job.longestWaitMinutes * 60_000;
      if (obstacle && isOverdue) announce(`starting anyway after ${waitedMinutes()} min, although ${obstacle.reason}`);
      else if (!obstacle && record.waitsFor) announce(`starting after ${Math.round((machine.now() - since) / 1000)} s`);
      if (!obstacle || isOverdue) break;
      if (!record.waitsFor) announce(`waiting, ${obstacle.reason}`);
      record = { ...record, waitsFor: obstacle.resource };
    }
    record = { ...record, refreshedAt: machine.now() };
    writeRecord(directory, record);
    await machine.pause(POLL_MILLISECONDS);
  }

  const { waitsFor: _, ...started } = record;
  const running = { ...started, since: machine.now() };
  const refresh = () => writeRecord(directory, { ...running, refreshedAt: machine.now() });
  refresh();
  const refreshTimer = setInterval(() => {
    try { refresh(); } catch { /* The job matters more than its record. */ }
  }, REFRESH_MILLISECONDS);
  refreshTimer.unref();
  return () => {
    clearInterval(refreshTimer);
    rmSync(recordFile(directory, job.processId), { force: true });
  };
}
