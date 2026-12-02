// The Alfred control center's package scripts, run from its checkout at $MPX_PROJECTS/alfred-control-center: the
// document validator every brief ends with, and the commands that give the weekly and monthly briefs their window and
// signals.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const VALIDATOR_TIMEOUT_MILLISECONDS = 120_000;
const appLocation = () => join(process.env.MPX_PROJECTS ?? '$MPX_PROJECTS', 'alfred-control-center');
const missingAppReport = () => `no app repository at ${appLocation()}`;

/** The app's checkout, or null when it is not there. */
export function appDirectory() {
  return process.env.MPX_PROJECTS && existsSync(join(appLocation(), 'package.json')) ? appLocation() : null;
}

/** Runs `pnpm <script> <arguments>` in the app: `ok` on exit code 0, its standard output, and `report`, everything it printed. */
export function runAppScript(scriptName, scriptArguments, timeoutMilliseconds) {
  const directory = appDirectory();
  if (!directory) return { ok: false, stdout: '', report: missingAppReport() };
  const quoted = [scriptName, ...scriptArguments].map((argument) => `"${argument}"`).join(' ');
  // Run from the app's folder: corepack picks the pnpm version of the working directory's package.json.
  const run = spawnSync(`pnpm --dir "${directory}" ${quoted}`, { cwd: directory, shell: true, encoding: 'utf8', timeout: timeoutMilliseconds, windowsHide: true });
  const timedOut = run.error?.code === 'ETIMEDOUT';
  const report = timedOut
    ? `pnpm ${scriptName} timed out after ${timeoutMilliseconds / 1000} s`
    : `${run.stdout ?? ''}${run.stderr ?? ''}`.trim() || run.error?.message || `pnpm ${scriptName} printed nothing`;
  return { ok: run.status === 0, stdout: run.stdout ?? '', report };
}

/** Checks a brief document of `kind` (daily, weekly or monthly) with the app's validator. */
export function validateBrief(documentPath, kind) {
  if (!appDirectory()) return { valid: false, report: `Not validated: ${missingAppReport()}.` };
  const validation = runAppScript('brief:validate', ['--kind', kind, documentPath], VALIDATOR_TIMEOUT_MILLISECONDS);
  return { valid: validation.ok, report: validation.report };
}
