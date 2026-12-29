import { execFile, spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { constants, cpus, tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { enterHeavyJobGate, type HeavyJob, type MachineReadings } from './heavy-job-gate.js';
import { windowsArgument } from './launch.js';

const USAGE = `Usage: mpx heavy [--browser] [--memory-gb <n>] [--longest-wait-minutes <n>] -- <command> [arguments...]
Runs the command at once unless this computer is full: too little memory is left, or the CPU is full while another --browser job runs.`;
const NESTED_VARIABLE = 'MPX_HEAVY_JOB';
const CPU_SAMPLE_MILLISECONDS = 1_000;
const COMMAND_NOT_FOUND_EXIT_CODE = 127;

export interface HeavyJobRequest extends Pick<HeavyJob, 'browser' | 'memoryGigabytes' | 'longestWaitMinutes'> {
  readonly command: string;
  readonly commandArguments: readonly string[];
}

export function parseHeavyJobArguments(args: readonly string[]): HeavyJobRequest {
  const separator = args.indexOf('--');
  const command = args[separator + 1];
  if (separator < 0 || !command) throw new Error(USAGE);
  let browser = false;
  let memoryGigabytes: number | undefined;
  let longestWaitMinutes = 20;
  for (let index = 0; index < separator; index += 1) {
    const option = args[index];
    if (option === '--browser') { browser = true; continue; }
    const value = Number(args[++index]);
    if (index >= separator || !(value >= 0)) throw new Error(USAGE);
    if (option === '--memory-gb') memoryGigabytes = value;
    else if (option === '--longest-wait-minutes') longestWaitMinutes = value;
    else throw new Error(USAGE);
  }
  return { browser, memoryGigabytes, longestWaitMinutes, command, commandArguments: args.slice(separator + 2) };
}

function readCpuTimes(): { idle: number; total: number } {
  const times = cpus().map(cpu => cpu.times);
  const idle = times.reduce((sum, time) => sum + time.idle, 0);
  return { idle, total: times.reduce((sum, time) => sum + time.user + time.nice + time.sys + time.idle + time.irq, 0) };
}

function machineReadings(root: string): MachineReadings {
  return {
    now: Date.now,
    pause: async milliseconds => { await pause(milliseconds); },
    totalMemoryBytes: () => Math.min(totalmem(), process.constrainedMemory() || Infinity),
    freeMemoryBytes: () => process.availableMemory(),
    async remainingCommitBytes() {
      if (process.platform !== 'win32') return undefined;
      const scriptHost = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32/cscript.exe');
      try {
        const { stdout } = await promisify(execFile)(scriptHost, ['//nologo', '//E:JScript', path.join(root, 'src/windows-remaining-commit.js')], { timeout: 20_000, windowsHide: true });
        return Number(stdout) * 1024 || undefined;
      } catch {
        return undefined;
      }
    },
    async busyCpuShare() {
      const before = readCpuTimes();
      await pause(CPU_SAMPLE_MILLISECONDS);
      const after = readCpuTimes();
      return 1 - (after.idle - before.idle) / (after.total - before.total);
    },
    isProcessAlive(processId) {
      try {
        process.kill(processId, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
  };
}

function findWindowsCommand(command: string): string | undefined {
  const directories = /[\\/]/u.test(command) ? ['.'] : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const names = [...['.com', '.exe', '.bat', '.cmd'].map(extension => command + extension), command];
  return directories
    .flatMap(directory => names.map(name => path.resolve(directory, name)))
    .find(file => statSync(file, { throwIfNoEntry: false })?.isFile());
}

const escapeForCommandPrompt = (value: string) => value.replace(/[()\][%!^"`<>&|;, *?]/gu, '^$&');
// Git Bash programs expand unquoted patterns themselves, while cmd.exe recognizes only unquoted switches.
const quoteWindowsArgument = (value: string) => /^[\w\-./\\:=,+]+$/u.test(value) ? value : windowsArgument(value);

function windowsInvocation(command: string, commandArguments: readonly string[]): { file: string; args: string[] } {
  const file = findWindowsCommand(command) ?? command;
  if (/\.(?:cmd|bat)$/iu.test(file)) {
    // The batch file parses its arguments a second time where it hands them on as `%*`.
    const escaped = commandArguments.map(argument => escapeForCommandPrompt(escapeForCommandPrompt(windowsArgument(argument))));
    return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${[escapeForCommandPrompt(file), ...escaped].join(' ')}"`] };
  }
  if (/\.(?:exe|com)$/iu.test(file)) return { file, args: commandArguments.map(quoteWindowsArgument) };
  return { file: 'bash', args: [file, ...commandArguments].map(quoteWindowsArgument) };
}

function runCommand(command: string, commandArguments: readonly string[]): Promise<number> {
  const isWindows = process.platform === 'win32';
  const { file, args } = isWindows ? windowsInvocation(command, commandArguments) : { file: command, args: [...commandArguments] };
  return new Promise(resolve => {
    const child = spawn(file, args, {
      stdio: 'inherit',
      env: { ...process.env, [NESTED_VARIABLE]: '1' },
      ...(isWindows ? { windowsVerbatimArguments: true, argv0: windowsArgument(file) } : {}),
    });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.on(signal, () => {
        // A console or terminal already delivers these to the child; on Windows a second one would kill it outright.
        if (!isWindows && !(signal === 'SIGINT' && process.stdin.isTTY)) child.kill(signal);
      });
    }
    child.once('error', error => {
      console.error(`mpx heavy: could not start ${command}: ${error.message}`);
      resolve(COMMAND_NOT_FOUND_EXIT_CODE);
    });
    child.once('exit', (code, signal) => resolve(code ?? 128 + (signal ? constants.signals[signal] : 0)));
  });
}

export async function heavyJobCommand(root: string, args: readonly string[]): Promise<number> {
  const { command, commandArguments, ...limits } = parseHeavyJobArguments(args);
  const announce = (message: string) => console.error(`mpx heavy: ${message}`);
  let leave = () => {};
  try {
    const job = { ...limits, processId: process.pid, nested: process.env[NESTED_VARIABLE] !== undefined };
    leave = await enterHeavyJobGate(job, path.join(process.env.MPX_TEMP || tmpdir(), 'mpx.heavy-jobs'), machineReadings(root), announce);
  } catch (error) {
    announce(`starting without checking this computer: ${error instanceof Error ? error.message : String(error)}`);
  }
  const exitCode = await runCommand(command, commandArguments);
  try { leave(); } catch { /* The next job removes the record of a process that ended. */ }
  return exitCode;
}
