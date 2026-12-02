#!/usr/bin/env node
// Writes <month>/monthly-brief.json, the document the Alfred control center serves for the month: its header and the
// health, media and projects chapters, each with the narration of monthly-brief.judgement.json and none before it; the
// chapters' rows are the core's. Once the document is written, reads what the core serves for the month (its media
// records and illness episodes, and its projects) into sources/served.json for the narration, rewrites the document
// with that source's state and checks it with the app's validator. Prints the problems, the validator's report and a
// summary line, and keeps the same report in monthly-brief.log. Exit code 2 when the document is invalid or could not be
// validated.
// Usage: monthly-brief.mjs <absolute month directory>
import { writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { importMorningBrief } from './morning-brief.mjs';

const { validateBrief } = await importMorningBrief('alfred-app.mjs');
const {
  judgementFileOf, periodDocumentPath, periodNarration, readPeriodJson, readPeriodStart, readServedChapters, SERVED_FILE, servedSource, writePeriodDocument,
} = await importMorningBrief('period-brief.mjs');

const KIND = 'monthly';
const CHAPTER_NAMES = ['health', 'media', 'projects'];
// The month's answer holds its media records and illness episodes beside the document.
const SERVED_READS = { month: '', projects: 'projects' };
const SERVED_SOURCE_NAME = 'Alfred control center';

const [monthDirectory, ...extraArguments] = process.argv.slice(2);
if (!monthDirectory || !isAbsolute(monthDirectory) || extraArguments.length > 0) {
  console.error('Usage: monthly-brief.mjs <absolute month directory>');
  process.exit(1);
}
let run;
try {
  run = await readPeriodStart(monthDirectory, KIND);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const problems = [];
const judgement = (await readPeriodJson(join(monthDirectory, judgementFileOf(KIND)), problems)) ?? {};
const unknownChapters = Object.keys(judgement.narration ?? {}).filter((chapterName) => !CHAPTER_NAMES.includes(chapterName));
if (unknownChapters.length) problems.push(`The judgement narrates chapters the document does not have: ${unknownChapters.join(', ')}.`);

function documentOf(served, narrationProblems) {
  return {
    sources: [servedSource(SERVED_SOURCE_NAME, served)],
    chapters: Object.fromEntries(CHAPTER_NAMES.map((chapterName) => [chapterName, { narration: periodNarration(judgement, chapterName, narrationProblems) }])),
  };
}

// The core serves the month only once its document exists, so the document is written before the read and again after it.
await writePeriodDocument(run, documentOf(await readPeriodJson(join(monthDirectory, SERVED_FILE), []), []));
const served = await readServedChapters(run, SERVED_READS);
const document = await writePeriodDocument(run, documentOf(served, problems));
const documentPath = periodDocumentPath(run);
const validation = validateBrief(documentPath, KIND);

const servedLines = Object.entries(served.chapters).map(([name, chapter]) => `  ${name}: ${chapter.status === 'read' ? 'read' : `not read, ${chapter.reason}`}`);
const unnarratedChapters = CHAPTER_NAMES.filter((chapterName) => document.chapters[chapterName].narration.length === 0);
const report = [
  `Wrote ${documentPath} for ${run.period} (${run.window.start} to ${run.window.end})`,
  `Served by the core, in ${join(monthDirectory, SERVED_FILE)}:\n${servedLines.join('\n')}`,
  `Problems:\n${problems.map((problem) => `  ${problem}`).join('\n') || '  none'}`,
  validation.report,
  `Summary: the document is ${validation.valid ? 'valid' : 'not valid'}.`
    + (unnarratedChapters.length ? ` No narration: ${unnarratedChapters.join(', ')}.` : ''),
].join('\n');
await writeFile(join(monthDirectory, 'monthly-brief.log'), `${report}\n`);
console.log(report);
process.exit(validation.valid ? 0 : 2);
