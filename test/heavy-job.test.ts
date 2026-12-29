import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as yieldToOthers } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { enterHeavyJobGate, type HeavyJob, type MachineReadings } from '../src/heavy-job-gate.js';
import { parseHeavyJobArguments } from '../src/heavy-job.js';

const GIGABYTE = 1024 ** 3;
const MINUTE = 60_000;

function temporaryDirectory(context: TestContext): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'mpx heavy job-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** One computer of 64 GB whose readings a test changes, with a clock that only waiting moves. */
function computer(context: TestContext) {
  const directory = path.join(temporaryDirectory(context), 'jobs');
  const state = { clock: 1_000_000, freeGigabytes: 40, commitGigabytes: 40 as number | undefined, busyShare: 0.2, dead: new Set<number>(), commitReadings: 0, onPause: () => {} };
  const readings: MachineReadings = {
    now: () => state.clock,
    async pause(milliseconds) { state.clock += milliseconds; state.onPause(); await yieldToOthers(); },
    totalMemoryBytes: () => 64 * GIGABYTE,
    freeMemoryBytes: () => state.freeGigabytes * GIGABYTE,
    async remainingCommitBytes() { state.commitReadings += 1; return state.commitGigabytes === undefined ? undefined : state.commitGigabytes * GIGABYTE; },
    busyCpuShare: async () => state.busyShare,
    isProcessAlive: processId => !state.dead.has(processId),
  };
  const messages: string[] = [];
  const enter = (job: Partial<HeavyJob> & { processId: number }, overrides: Partial<MachineReadings> = {}) =>
    enterHeavyJobGate({ browser: false, longestWaitMinutes: 20, nested: false, ...job }, directory, { ...readings, ...overrides }, message => messages.push(message));
  return { state, messages, directory, enter };
}

test('a free computer starts every job at once, silently and without reading the commit', async context => {
  const { state, messages, directory, enter } = computer(context);
  const start = state.clock;
  const leaveFirst = await enter({ processId: 1, browser: true });
  const leaveSecond = await enter({ processId: 2, browser: true });
  assert.deepEqual([state.clock, state.commitReadings, messages], [start, 0, []]);
  leaveFirst();
  leaveSecond();
  assert.deepEqual(readdirSync(directory), []);
});

test('a job waits for free memory and says why, once', async context => {
  const { state, messages, enter } = computer(context);
  state.freeGigabytes = 5;
  let pauses = 0;
  state.onPause = () => { if ((pauses += 1) === 4) state.freeGigabytes = 30; };
  (await enter({ processId: 1 }))();
  assert.equal(pauses, 4);
  assert.equal(messages.length, 2);
  assert.match(messages[0]!, /^waiting, 5\.0 GB of memory is free/);
  assert.match(messages[1]!, /^starting after \d+ s$/);
});

test('a job waits when little memory is left to reserve, and an unknown amount does not hold it', async context => {
  const { state, messages, enter } = computer(context);
  Object.assign(state, { freeGigabytes: 25, commitGigabytes: 3 });
  state.onPause = () => { state.commitGigabytes = undefined; };
  (await enter({ processId: 1 }))();
  assert.match(messages[0]!, /^waiting, programs can reserve only 3\.0 GB/);
  assert.equal(messages.length, 2);
});

test('the expected memory of a job decides whether it fits', async context => {
  const { state, messages, enter } = computer(context);
  state.freeGigabytes = 7;
  (await enter({ processId: 1, memoryGigabytes: 1 }))();
  assert.deepEqual(messages, []);
  (await enter({ processId: 2, memoryGigabytes: 20, longestWaitMinutes: 1 }))();
  assert.match(messages[0]!, /^waiting/);
});

test('jobs that start together do not count the same free memory', async context => {
  const { state, messages, enter } = computer(context);
  Object.assign(state, { freeGigabytes: 15, commitGigabytes: 40 });
  const leaveFirst = await enter({ processId: 1 });
  assert.deepEqual(messages, []);
  (await enter({ processId: 2 }))();
  assert.match(messages[0]!, /^waiting/);
  leaveFirst();
});

test('a browser job waits only while the CPU is full and another browser job runs', async context => {
  const { state, messages, enter } = computer(context);
  state.busyShare = 1;
  const leaveFirst = await enter({ processId: 1, browser: true });
  (await enter({ processId: 2 }))();
  assert.deepEqual(messages, []);
  state.onPause = () => { if (state.clock > 1_000_000 + MINUTE) leaveFirst(); };
  (await enter({ processId: 3, browser: true }))();
  assert.match(messages[0]!, /^waiting, the CPU is 100% busy/);
  assert.match(messages[1]!, /^starting after/);
});

test('waiting jobs start oldest first, with a pause between them', async context => {
  const { state, enter } = computer(context);
  state.freeGigabytes = 5;
  const starts: { processId: number; at: number }[] = [];
  const join = async (processId: number) => {
    const leave = await enter({ processId });
    starts.push({ processId, at: state.clock });
    return leave;
  };
  const jobs = [];
  for (const processId of [30, 10, 20]) {
    jobs.push(join(processId));
    await yieldToOthers();
    state.clock += 1;
  }
  state.freeGigabytes = 60;
  for (const leave of await Promise.all(jobs)) leave();
  assert.deepEqual(starts.map(start => start.processId), [30, 10, 20]);
  assert.ok(starts[1]!.at - starts[0]!.at >= 10_000 && starts[2]!.at - starts[1]!.at >= 10_000, JSON.stringify(starts));
});

test('a job that needs less may pass one that waits for more memory', async context => {
  const { state, messages, enter } = computer(context);
  state.freeGigabytes = 12;
  const large = enter({ processId: 1, memoryGigabytes: 30 });
  await yieldToOthers();
  messages.length = 0;
  (await enter({ processId: 2, memoryGigabytes: 2 }))();
  assert.deepEqual(messages, []);
  state.freeGigabytes = 60;
  (await large)();
});

test('the records of dead and abandoned jobs hold nobody and are removed', async context => {
  const { state, messages, directory, enter } = computer(context);
  state.busyShare = 1;
  await enter({ processId: 1, browser: true });
  state.dead.add(1);
  (await enter({ processId: 2, browser: true }))();
  assert.equal(existsSync(path.join(directory, '1.json')), false);

  await enter({ processId: 3, browser: true });
  state.clock += 10 * MINUTE; // Its process id now belongs to another program.
  (await enter({ processId: 4, browser: true }))();
  assert.deepEqual([messages, readdirSync(directory)], [[], []]);
});

test('a job starts anyway after its longest wait', async context => {
  const { state, messages, enter } = computer(context);
  state.freeGigabytes = 1;
  const start = state.clock;
  (await enter({ processId: 1 }))();
  assert.equal(state.clock - start, 20 * MINUTE);
  assert.match(messages.at(-1)!, /^starting anyway after 20 min, although 1\.0 GB/);
});

test('a nested job starts at once and still counts as a browser job', async context => {
  const { state, messages, enter } = computer(context);
  Object.assign(state, { freeGigabytes: 1, busyShare: 1 });
  const leaveNested = await enter({ processId: 1, browser: true, nested: true });
  assert.deepEqual(messages, []);
  state.freeGigabytes = 40;
  state.onPause = leaveNested;
  (await enter({ processId: 2, browser: true }))();
  assert.match(messages[0]!, /another browser job/);
});

test('options end at the separator and everything after it belongs to the command', () => {
  assert.deepEqual(parseHeavyJobArguments(['--browser', '--memory-gb', '12', '--', 'pnpm', 'test', '--', '--browser']), {
    browser: true, memoryGigabytes: 12, longestWaitMinutes: 20, command: 'pnpm', commandArguments: ['test', '--', '--browser'],
  });
  for (const args of [[], ['pnpm', 'test'], ['--'], ['--memory-gb', '--', 'pnpm'], ['--memory-gb', 'many', '--', 'pnpm'], ['--cap', '2', '--', 'pnpm']]) {
    assert.throws(() => parseHeavyJobArguments(args), /Usage: mpx heavy/, args.join(' '));
  }
});

const ARGUMENTS = ['two words', '', 'a"b', 'back\\slash\\', 'trailing space\\ ', '%PATH%', '!x!', '^', 'a&b|c>d<e', '(x)', "it's", '*.ts', '--flag=1,2', 'příliš', '"quoted & piped"'];

function runHeavyJob(directory: string, commandAndArguments: string[], environment: NodeJS.ProcessEnv = {}) {
  const { MPX_HEAVY_JOB: _, ...inherited } = process.env;
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, 'heavy', '--longest-wait-minutes', '0', '--', ...commandAndArguments], {
    input: 'typed', encoding: 'utf8', timeout: 120_000, env: { ...inherited, MPX_TEMP: directory, ...environment },
  });
}

test('the command keeps its arguments, input, output and exit code', context => {
  const directory = temporaryDirectory(context);
  const script = path.join(directory, 'report.mjs');
  writeFileSync(script, `import { readFileSync } from 'node:fs';
console.log(JSON.stringify({ arguments: process.argv.slice(2), input: readFileSync(0, 'utf8'), nested: process.env.MPX_HEAVY_JOB }));
process.exitCode = 7;`);
  const programs = [[process.execPath, script]];
  if (process.platform === 'win32') {
    const shim = path.join(directory, 'report tool');
    writeFileSync(`${shim}.cmd`, `@echo off\r\n"${process.execPath}" "%~dp0report.mjs" %*\r\n`);
    programs.push([shim], [`${shim}.cmd`]);
  }
  for (const program of programs) {
    const result = runHeavyJob(directory, [...program, ...ARGUMENTS]);
    assert.equal(result.status, 7, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { arguments: ARGUMENTS, input: 'typed', nested: '1' });
  }
});

test('the Windows shim returns the exit code of the command to a package script', { skip: process.platform !== 'win32' }, context => {
  const directory = temporaryDirectory(context);
  writeFileSync(path.join(directory, 'fail.mjs'), 'process.exitCode = 9;');
  const shim = fileURLToPath(new URL('../bin/mpx.cmd', import.meta.url));
  const result = spawnSync(`"${shim}" heavy --longest-wait-minutes 0 -- node fail.mjs`, { shell: true, cwd: directory, encoding: 'utf8', timeout: 120_000, env: { ...process.env, MPX_TEMP: directory } });
  assert.equal(result.status, 9, result.stderr);
});

test('a gate that cannot keep its records still runs the command', context => {
  const directory = temporaryDirectory(context);
  writeFileSync(path.join(directory, 'mpx.heavy-jobs'), 'not a directory');
  const result = runHeavyJob(directory, [process.execPath, '-e', 'process.exit(3)']);
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /starting without checking this computer/);
});

test('a command that does not exist fails as in a shell', context => {
  assert.equal(runHeavyJob(temporaryDirectory(context), ['no-such-heavy-command']).status, 127);
});
