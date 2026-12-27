import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Claude Code's own wait-and-continue does not start in sessions exposed to Remote Control or in turns
 * started by background-agent notifications, so a session stopped by a usage limit stays idle after the
 * reset. A StopFailure hook schedules one detached waiter per stopped Orca session; it exits after it
 * resumes the session or finds it already resumed.
 */
export const LIMIT_RESUME_DIRECTORY = path.join(tmpdir(), 'mpx-limit-resume');
export const LIMIT_RESUME_PROMPT = 'The usage limit has reset. Continue the interrupted work from where it stopped.';
export const MAXIMUM_RESUMES_PER_DAY = 3;
const RESET_GRACE_MILLISECONDS = 2 * 60_000;
const POLL_MILLISECONDS = 60_000;
const MAXIMUM_WAIT_MILLISECONDS = 8 * 24 * 60 * 60_000;
const DAY_MILLISECONDS = 24 * 60 * 60_000;
const ORCA_TIMEOUT_MILLISECONDS = 60_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const RESET_PATTERN = /resets (?:(?<month>[A-Z][a-z]{2}) (?<day>\d{1,2}),? )?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s?(?<meridiem>am|pm)(?: \((?<zone>[^)]+)\))?/i;

export interface LimitResumeState { token: string; sessionId: string; terminalHandle: string; transcriptPath?: string; transcriptOffset: number; resetAt: string; resumeTimes: string[] }
export type ResumeAction = 'send-prompt' | 'press-enter' | 'skip-progressed' | 'skip-native-wait' | 'skip-draft' | 'skip-subagent-view' | 'skip-terminal-gone';

interface ZonedParts { year: number; month: number; day: number; hour: number; minute: number; second: number }

function zonedParts(epochMilliseconds: number, zone: string): ZonedParts {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(new Date(epochMilliseconds)).filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)])) as Record<keyof ZonedParts, number>;
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
}

function zonedWallTimeToEpoch(wall: Omit<ZonedParts, 'second'>, zone: string): number {
  const wallAsUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const offsetAt = (epoch: number) => { const parts = zonedParts(epoch, zone); return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - epoch; };
  const firstGuess = wallAsUtc - offsetAt(wallAsUtc);
  return wallAsUtc - offsetAt(firstGuess);
}

/** Reads the reset moment from Claude's limit message, e.g. `resets 12:30am (Europe/Prague)` or `resets Dec 5, 3pm (Europe/Prague)`. */
export function parseLimitReset(message: string, now = new Date()): Date | undefined {
  const match = RESET_PATTERN.exec(message)?.groups;
  if (!match) return undefined;
  const zone = match.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    const hour12 = Number(match.hour);
    if (hour12 < 1 || hour12 > 12) return undefined;
    const hour = (hour12 % 12) + (match.meridiem?.toLowerCase() === 'pm' ? 12 : 0);
    const minute = Number(match.minute ?? 0);
    const today = zonedParts(now.getTime(), zone);
    if (match.month) {
      const month = MONTHS.indexOf(match.month[0]!.toUpperCase() + match.month.slice(1).toLowerCase()) + 1;
      if (month === 0) return undefined;
      const atYear = (year: number) => zonedWallTimeToEpoch({ year, month, day: Number(match.day), hour, minute }, zone);
      const candidate = atYear(today.year);
      return new Date(candidate < now.getTime() - DAY_MILLISECONDS ? atYear(today.year + 1) : candidate);
    }
    for (let dayOffset = 0; dayOffset <= 1; dayOffset++) {
      const calendarDay = new Date(Date.UTC(today.year, today.month - 1, today.day + dayOffset));
      const candidate = zonedWallTimeToEpoch({ year: calendarDay.getUTCFullYear(), month: calendarDay.getUTCMonth() + 1, day: calendarDay.getUTCDate(), hour, minute }, zone);
      if (candidate > now.getTime()) return new Date(candidate);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** True when the transcript gained a real reply after the limit stop, so someone or Claude itself already resumed. */
export function transcriptProgressed(appendedText: string): boolean {
  return appendedText.split('\n').some(line => {
    if (!line.includes('"assistant"')) return false;
    try {
      const record = JSON.parse(line) as { type?: string; isApiErrorMessage?: boolean };
      return record.type === 'assistant' && !record.isApiErrorMessage;
    } catch { return false; }
  });
}

export function chooseResumeAction(input: { progressed: boolean; terminalStatus?: string; terminalTail: string[]; draft?: string }): ResumeAction {
  if (input.progressed) return 'skip-progressed';
  if (input.terminalStatus !== 'running') return 'skip-terminal-gone';
  if (input.draft?.trim()) return 'skip-draft';
  const recent = input.terminalTail.slice(-15).join('\n');
  if (/Continuing automatically/i.test(recent)) return 'skip-native-wait';
  if (/Press enter to continue/i.test(recent)) return 'press-enter';
  if (/Message @/.test(recent)) return 'skip-subagent-view';
  return 'send-prompt';
}

export interface ScheduleOptions { sessionId?: string; transcriptPath?: string; message?: string; terminalHandle?: string; now?: Date; directory?: string; startWaiter?: (statePath: string, token: string) => void }

/** Returns why nothing was scheduled, or undefined when a waiter now owns the session. */
export async function scheduleLimitResume(options: ScheduleOptions): Promise<string | undefined> {
  const now = options.now ?? new Date();
  if (!options.sessionId || !/^[\w-]+$/.test(options.sessionId)) return 'no session id';
  if (!options.terminalHandle) return 'session is not in an Orca terminal';
  const resetAt = parseLimitReset(options.message ?? '', now);
  if (!resetAt) return 'no reset time in the limit message';
  if (resetAt.getTime() - now.getTime() > MAXIMUM_WAIT_MILLISECONDS) return 'reset is too far away';
  const directory = options.directory ?? LIMIT_RESUME_DIRECTORY;
  await mkdir(directory, { recursive: true });
  const statePath = path.join(directory, `${options.sessionId}.json`);
  const previous = await readState(statePath);
  const resumeTimes = (previous?.resumeTimes ?? []).filter(time => now.getTime() - Date.parse(time) < DAY_MILLISECONDS);
  if (resumeTimes.length >= MAXIMUM_RESUMES_PER_DAY) return `already resumed ${resumeTimes.length} times in 24 hours`;
  const transcriptOffset = options.transcriptPath ? await stat(options.transcriptPath).then(info => info.size, () => 0) : 0;
  const state: LimitResumeState = { token: randomUUID(), sessionId: options.sessionId, terminalHandle: options.terminalHandle, transcriptPath: options.transcriptPath, transcriptOffset, resetAt: resetAt.toISOString(), resumeTimes };
  await writeState(statePath, state);
  (options.startWaiter ?? startDetachedWaiter)(statePath, state.token);
  return undefined;
}

async function readState(statePath: string): Promise<LimitResumeState | undefined> {
  try { return JSON.parse(await readFile(statePath, 'utf8')) as LimitResumeState; } catch { return undefined; }
}

async function writeState(statePath: string, state: LimitResumeState): Promise<void> {
  const temporary = `${statePath}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(state));
  await rename(temporary, statePath);
}

// Named through the root because `import.meta.url` is the hook's bundle when bundled into it.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WAITER_SCRIPT = path.join(root, 'src/claude-limit-resume.ts');

function startDetachedWaiter(statePath: string, token: string): void {
  const loader = pathToFileURL(path.join(root, 'node_modules/tsx/dist/loader.mjs')).href;
  spawn(process.execPath, ['--import', loader, WAITER_SCRIPT, 'wait', statePath, token], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function runOrca(argumentsList: string[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile('orca', argumentsList, { timeout: ORCA_TIMEOUT_MILLISECONDS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) { reject(error); return; }
      try { resolve(JSON.parse(stdout)); } catch (parseError) { reject(parseError); }
    });
  });
}

async function readAppended(transcriptPath: string | undefined, offset: number): Promise<string> {
  if (!transcriptPath) return '';
  const handle = await open(transcriptPath, 'r').catch(() => undefined);
  if (!handle) return '';
  try {
    const { size } = await handle.stat();
    if (size <= offset) return '';
    const buffer = Buffer.alloc(size - offset);
    await handle.read(buffer, 0, buffer.length, offset);
    return buffer.toString('utf8');
  } finally { await handle.close(); }
}

/** Waits by wall clock, which keeps counting across sleep, and stops early when a newer stop supersedes this waiter. */
export async function waitAndResume(statePath: string, token: string, log: (line: string) => Promise<void>, sleep = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds))): Promise<ResumeAction | 'superseded'> {
  for (;;) {
    const state = await readState(statePath);
    if (state?.token !== token) return 'superseded';
    const remaining = Date.parse(state.resetAt) + RESET_GRACE_MILLISECONDS - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(remaining, POLL_MILLISECONDS));
  }
  const state = (await readState(statePath))!;
  const progressed = transcriptProgressed(await readAppended(state.transcriptPath, state.transcriptOffset));
  let terminal: { status?: string; tail?: string[]; draft?: string } = {};
  if (!progressed) {
    terminal = await runOrca(['terminal', 'read', '--terminal', state.terminalHandle, '--limit', '40', '--json'])
      .then(result => (result as { result?: { terminal?: typeof terminal } }).result?.terminal ?? {}, async error => { await log(`terminal read failed: ${String(error)}`); return {}; });
  }
  const action = chooseResumeAction({ progressed, terminalStatus: terminal.status, terminalTail: terminal.tail ?? [], draft: terminal.draft });
  if (action === 'send-prompt' || action === 'press-enter') {
    const text = action === 'send-prompt' ? ['--text', LIMIT_RESUME_PROMPT] : [];
    await runOrca(['terminal', 'send', '--terminal', state.terminalHandle, ...text, '--enter', '--wait-submit', '30', '--json']);
    await writeState(statePath, { ...state, resumeTimes: [...state.resumeTimes, new Date().toISOString()] });
  }
  return action;
}

async function main(): Promise<void> {
  const [command, statePath, token] = process.argv.slice(2);
  if (command !== 'wait' || !statePath || !token) throw new Error('usage: claude-limit-resume.ts wait <state file> <token>');
  const logPath = path.join(path.dirname(statePath), 'resume.log');
  const log = (line: string) => appendFile(logPath, `${new Date().toISOString()} ${path.basename(statePath, '.json')} ${line}\n`);
  try {
    await log(`outcome: ${await waitAndResume(statePath, token, log)}`);
  } catch (error) {
    await log(`failed: ${String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === WAITER_SCRIPT) void main();
