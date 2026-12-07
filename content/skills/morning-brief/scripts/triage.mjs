#!/usr/bin/env node
// Writes <day>/sources/triage.json without a model: every capture of Ideas.md, of the daily notes from the first day
// of the window in <day>/start.json to the brief's day and of each project note's inbox, and the headings a capture can
// move under. A project's inbox is the part of _Projekty/<project>/<project>.md under a heading named Inbox, Ideas or
// Nápady and its subheadings; folders starting with `_` are no projects. A capture is an open list line (no checkbox
// or `[ ]`) that is not empty and not nested under another list line, with the headings above it and the lines nested
// under it. Ticked, started and empty lines, paragraphs and the sections named below are left out and counted; a
// project note's other sections are skipped uncounted, and the note is listed only when it has a capture. Tasks.md's
// sections are always a destination, as the app creates the note on the first move there.
// Usage: triage.mjs <day-directory>
import { stat, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { briefItemId } from './brief-id.mjs';
import { TRIAGE_FILE } from './daily-brief-files.mjs';
import { nestedLines, readNote } from './note-lines.mjs';

// My priority list, which the weekly brief keeps.
const CURRENT_PRIORITIES_HEADING = 'Current Priorities';
// My backlog of token-heavy jobs, launched when tokens are spare; it is a move destination, never triaged daily.
const TOKEN_BURN_HEADING = 'Token burn ideas';
const IDEAS_NOTE = 'Ideas.md';
// My personal tasks of no project, by section; the app's TASK_SECTIONS.
const TASKS_NOTE = 'Tasks.md';
const TASK_SECTIONS = ['Shopping', 'Presents', 'Household', 'Errands', 'Other'];
const DAILY_FOLDER = 'Daily';
const PROJECTS_FOLDER = '_Projekty';
const PROJECT_INBOX_HEADINGS = ['Inbox', 'Ideas', 'Nápady'];
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;
const OPEN_BOXES = [null, ' '];
const TICKED_BOXES = ['x', 'X'];
const STARTED_BOX = '/';

const [dayDirectory] = process.argv.slice(2);
if (!dayDirectory || !isAbsolute(dayDirectory)) {
  console.error('Usage: triage.mjs <absolute day directory>');
  process.exit(1);
}
const vaultDirectory = process.env.MPX_OBSIDIAN_VAULT;
if (!vaultDirectory || !(await stat(vaultDirectory).catch(() => undefined))?.isDirectory()) {
  console.error(`No Obsidian vault at MPX_OBSIDIAN_VAULT (${vaultDirectory || 'not set'}); nothing to triage.`);
  process.exit(1);
}
let start;
try {
  start = JSON.parse((await readFile(join(dayDirectory, 'start.json'), 'utf8')).replace(/^﻿/, ''));
} catch {
  console.error(`${dayDirectory} has no start.json; run start.mjs first.`);
  process.exit(1);
}

// A wiki link reads as its alias, else its target, as Obsidian shows it.
const visibleText = (headingText) => headingText.replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (link, target, alias) => alias ?? target).trim() || headingText;
const isNamed = (headingText, name) => headingText.normalize('NFC').toLowerCase() === name.normalize('NFC').toLowerCase();
const isProjectInbox = (heading) => heading.some((text) => PROJECT_INBOX_HEADINGS.some((name) => isNamed(text, name)));

// The days from the window's first local day to the brief's day, each YYYY-MM-DD.
function windowDays() {
  const days = [];
  for (let time = Date.parse(`${String(start.since).slice(0, 10)}T00:00:00Z`); time <= Date.parse(`${basename(dayDirectory)}T00:00:00Z`); time += DAY_MILLISECONDS) {
    days.push(new Date(time).toISOString().slice(0, 10));
  }
  return days;
}

async function readVaultNote(notePath) {
  return readFile(join(vaultDirectory, notePath), 'utf8').catch(() => undefined);
}

// The captures of the note's lines whose heading path `isTriaged` accepts.
function capturesOf(notePath, noteText, leftOut, isTriaged = () => true) {
  const entries = readNote(noteText);
  const headings = [];
  const captures = [];
  // The indentation of the last top-level line; a list line's deeper lines belong to it.
  let listIndent = null;
  entries.forEach((entry, index) => {
    if (entry.kind === 'blank') return;
    if (entry.kind === 'heading') {
      while (headings.length && headings.at(-1).level >= entry.level) headings.pop();
      headings.push({ level: entry.level, text: visibleText(entry.text) });
      listIndent = null;
      return;
    }
    if (listIndent !== null && entry.indent > listIndent) return;
    listIndent = entry.kind === 'list' ? entry.indent : null;
    const heading = headings.map(({ text }) => text);
    if (!isTriaged(heading)) return;
    if (heading.some((text) => isNamed(text, CURRENT_PRIORITIES_HEADING))) leftOut.currentPriorities++;
    else if (heading.some((text) => isNamed(text, TOKEN_BURN_HEADING))) leftOut.tokenBurnIdeas++;
    else if (entry.kind === 'text') leftOut.paragraphs++;
    else if (!entry.text) leftOut.empty++;
    else if (TICKED_BOXES.includes(entry.box)) leftOut.ticked++;
    else if (entry.box === STARTED_BOX) leftOut.started++;
    else if (!OPEN_BOXES.includes(entry.box)) leftOut.otherStatus++;
    else {
      const nested = nestedLines(entries, index);
      captures.push({ id: briefItemId('note', notePath, entry.text), notePath, line: entry.text, heading, task: entry.box !== null, hasNested: nested.length > 0, nested });
    }
  });
  return captures;
}

// The headings below each project note's title, Ideas.md's token burn heading as it is written and Tasks.md's
// sections, the places the app moves a capture under.
async function moveDestinations(projectNotes) {
  const headingsOf = (noteText) => readNote(noteText).filter((entry) => entry.kind === 'heading' && entry.level > 1).map((entry) => entry.text);
  const destinations = projectNotes.map(({ notePath, noteText }) => ({ notePath, headings: headingsOf(noteText) }));
  const tokenBurnHeading = headingsOf((await readVaultNote(IDEAS_NOTE)) ?? '').find((text) => isNamed(visibleText(text), TOKEN_BURN_HEADING));
  if (tokenBurnHeading) destinations.push({ notePath: IDEAS_NOTE, headings: [tokenBurnHeading] });
  destinations.push({ notePath: TASKS_NOTE, headings: TASK_SECTIONS });
  return destinations;
}

// Each project folder's main note with its text, in folder name order.
async function readProjectNotes() {
  const projectFolders = (await readdir(join(vaultDirectory, PROJECTS_FOLDER), { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const projectNotes = [];
  for (const folder of projectFolders) {
    const notePath = `${PROJECTS_FOLDER}/${folder}/${folder}.md`;
    const noteText = await readVaultNote(notePath);
    if (noteText !== undefined) projectNotes.push({ folder, notePath, noteText });
  }
  return projectNotes;
}

const leftOut = { ticked: 0, started: 0, otherStatus: 0, empty: 0, paragraphs: 0, currentPriorities: 0, tokenBurnIdeas: 0 };
const notes = [];
const captures = [];
for (const notePath of [IDEAS_NOTE, ...windowDays().map((day) => `${DAILY_FOLDER}/${day}.md`)]) {
  const noteText = await readVaultNote(notePath);
  if (noteText === undefined) continue;
  notes.push(notePath);
  captures.push(...capturesOf(notePath, noteText, leftOut));
}
const projectNotes = await readProjectNotes();
for (const { folder, notePath, noteText } of projectNotes) {
  if (folder.startsWith('_')) continue;
  const inboxCaptures = capturesOf(notePath, noteText, leftOut, isProjectInbox);
  if (!inboxCaptures.length) continue;
  notes.push(notePath);
  captures.push(...inboxCaptures);
}
const triage = { notes, captures, leftOut, destinations: await moveDestinations(projectNotes) };
const triagePath = join(dayDirectory, TRIAGE_FILE);
await writeFile(`${triagePath}.partial`, `${JSON.stringify(triage, null, 2)}\n`);
await rename(`${triagePath}.partial`, triagePath);
console.log(`${captures.length} captures from ${notes.join(', ') || 'no note'} in ${triagePath}`);
console.log(`Left out: ${leftOut.ticked} ticked, ${leftOut.started} started, ${leftOut.otherStatus} with another status, ${leftOut.empty} empty, `
  + `${leftOut.paragraphs} paragraphs, ${leftOut.currentPriorities} under ${CURRENT_PRIORITIES_HEADING}, ${leftOut.tokenBurnIdeas} under ${TOKEN_BURN_HEADING}.`);
