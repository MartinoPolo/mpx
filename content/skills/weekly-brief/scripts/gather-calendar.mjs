#!/usr/bin/env node
// Reads next week's calendar: one headless, connector-enabled Claude session per account, allowed only the calendar read
// tools, writes <week>/sources/personal.json and work.json for the calendarDays of <week>/start.json.
// Usage: gather-calendar.mjs <absolute week directory> [--only personal|work]
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { importMorningBrief } from './morning-brief.mjs';

const { CALENDAR_READ_TOOLS, runGatherer } = await importMorningBrief('gatherer.mjs');
const { contentRoot } = await importMorningBrief('headless.mjs');
const { readPeriodStart } = await importMorningBrief('period-brief.mjs');

const TIMEOUT_MILLISECONDS = 8 * 60 * 1000;
// The work account sees colleagues' calendars too; only its own one is mine.
const CALENDARS = {
  personal: 'List all calendars with their colour and read every calendar you can see, skipping public holiday and import-only calendars unless they have an event on those days.',
  work: 'Read only my primary calendar.',
};
const USAGE = 'Usage: gather-calendar.mjs <absolute week directory> [--only personal|work]';

let positionals;
let values;
try {
  ({ positionals, values } = parseArgs({ allowPositionals: true, options: { only: { type: 'string' } } }));
} catch {
  positionals = [];
}
const [weekDirectory] = positionals;
if (!weekDirectory || !isAbsolute(weekDirectory) || positionals.length > 1 || (values.only && !Object.hasOwn(CALENDARS, values.only))) {
  console.error(USAGE);
  process.exit(1);
}
if (!contentRoot()) {
  console.error('MPX_ACTIVE_CONTENT_ROOT is not set; launch through cc or ccw.');
  process.exit(1);
}
let run;
try {
  run = await readPeriodStart(weekDirectory, 'weekly');
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const promptTemplate = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'gatherers', 'calendar.md'), 'utf8');
const accounts = values.only ? [values.only] : Object.keys(CALENDARS);
const results = await Promise.all(accounts.map((account) => runGatherer({
  account,
  tools: CALENDAR_READ_TOOLS,
  prompt: promptTemplate.replaceAll('%CALENDARS%', CALENDARS[account]).replaceAll('%CALENDAR_DAYS%', run.calendarDays.join(', ')),
  cwd: weekDirectory,
  sourcesDirectory: join(weekDirectory, 'sources'),
  timeoutMilliseconds: TIMEOUT_MILLISECONDS,
})));
for (const [account, status, detail] of results) console.log(`${account}: ${status} (${detail})`);
process.exit(results.every(([, status]) => status === 'ok') ? 0 : 2);
