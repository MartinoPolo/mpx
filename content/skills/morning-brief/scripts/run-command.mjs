// Runs a program without a shell, as the brief's scripts start Alfred's PowerShell scripts and other CLIs: resolves
// with `ok`, its output and, when it failed, a `failure` that names the exit code or the timeout that stopped it.
import { execFile } from 'node:child_process';

const MAXIMUM_OUTPUT_BYTES = 64 * 1024 * 1024;

export function runCommand(program, programArguments, timeoutMilliseconds) {
  return new Promise((resolve) => {
    execFile(program, programArguments, { timeout: timeoutMilliseconds, windowsHide: true, encoding: 'utf8', maxBuffer: MAXIMUM_OUTPUT_BYTES }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ ok: true, stdout, stderr, failure: null });
        return;
      }
      const failure = error.killed ? `timed out after ${timeoutMilliseconds / 1000} s` : Number.isInteger(error.code) ? `exit code ${error.code}` : error.message;
      resolve({ ok: false, stdout: stdout ?? '', stderr: stderr ?? '', failure });
    });
  });
}

// The last line a failed program printed to its error output, or the failure itself.
export function failureOf(result) {
  const lastLine = result.stderr.trim().split(/\r?\n/).at(-1)?.trim();
  return lastLine ? `${lastLine} (${result.failure})` : result.failure;
}
