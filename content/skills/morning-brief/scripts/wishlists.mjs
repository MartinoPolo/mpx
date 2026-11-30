#!/usr/bin/env node
// Lists the Přejeme si wishlists a gift request can go to, without a model, into <day>/sources/wishlists.json: the
// active and draft lists I can edit whose recipient the `people` of wife.json maps to a person, each with its short id,
// title, person, kind, occasion, event date and status. Runs the Přejeme si CLI's `wishlists`. Exit code 2 when the
// lists were not read.
// Usage: wishlists.mjs <day-directory>
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WISHLISTS_FILE } from './document-narration.mjs';
import { localIso } from './local-time.mjs';
import { failureOf, runCommand } from './run-command.mjs';
import { writeSourceFile } from './source-file.mjs';
import { readWifeSettings } from './wife-settings.mjs';

const CLI_TIMEOUT_MILLISECONDS = 60_000;
const OFFERED_STATUSES = ['active', 'draft'];
// A visitor only looks at someone else's list; gifts go to lists I own or moderate.
const VISITOR_ROLE = 'visitor';
const PERMANENT_KIND = 'permanent';
const OCCASION_KIND = 'occasion';

const text = (value) => (typeof value === 'string' ? value.trim() : '');

export function cliPathOf(projectsRoot) {
  return join(projectsRoot, 'prejemesi', 'packages', 'cli', 'dist', 'bin.js');
}

// The wishlists of the CLI's answer a gift request can go to, as the brief's Wishlist entries.
export function offeredWishlists(listed, people) {
  return listed.filter((wishlist) => OFFERED_STATUSES.includes(wishlist?.status) && wishlist.role !== VISITOR_ROLE
    && text(wishlist.shortId) && Object.hasOwn(people, text(wishlist.recipientDisplayName)))
    .map((wishlist) => ({
      id: text(wishlist.shortId),
      label: text(wishlist.title) || text(wishlist.shortId),
      person: people[text(wishlist.recipientDisplayName)],
      kind: wishlist.kind === PERMANENT_KIND ? PERMANENT_KIND : OCCASION_KIND,
      occasion: text(wishlist.occasion) || null,
      eventDate: text(wishlist.eventDate) || null,
      status: wishlist.status,
    }));
}

// Reads the wishlists and writes <day>/sources/wishlists.json; returns what it wrote. `runProgram` stands in for
// runCommand in tests.
export async function writeWishlistsSource({ dayDirectory, retainedRoot, projectsRoot, runProgram = runCommand, now = new Date() }) {
  const save = (record) => writeSourceFile(join(dayDirectory, WISHLISTS_FILE), record);
  const notRead = (reason) => save({ status: 'not-read', reason, readAt: null, wishlists: [] });
  const settings = await readWifeSettings(retainedRoot);
  if (settings.reason) return notRead(settings.reason);
  if (!projectsRoot) return notRead('MPX_PROJECTS is not set, so the Přejeme si CLI cannot be found.');
  const listing = await runProgram(process.execPath, [cliPathOf(projectsRoot), 'wishlists'], CLI_TIMEOUT_MILLISECONDS);
  if (!listing.ok) return notRead(`The Přejeme si CLI failed: ${failureOf(listing)}.`);
  let answer;
  try {
    answer = JSON.parse(listing.stdout);
  } catch (error) {
    return notRead(`The Přejeme si CLI printed no JSON: ${error.message}.`);
  }
  if (!Array.isArray(answer?.wishlists)) return notRead('The Přejeme si CLI listed no wishlists.');
  return save({ status: 'read', reason: null, readAt: localIso(now), wishlists: offeredWishlists(answer.wishlists, settings.people) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dayDirectory] = process.argv.slice(2);
  const retainedRoot = process.env.MPX_AI_RETAINED;
  if (!dayDirectory || !isAbsolute(dayDirectory) || !retainedRoot || !isAbsolute(retainedRoot)) {
    console.error('Usage: wishlists.mjs <absolute day directory> (needs MPX_AI_RETAINED absolute)');
    process.exit(1);
  }
  const record = await writeWishlistsSource({ dayDirectory, retainedRoot, projectsRoot: process.env.MPX_PROJECTS });
  console.log(record.status === 'read' ? `${record.wishlists.length} wishlists in ${join(dayDirectory, WISHLISTS_FILE)}` : `Not read: ${record.reason}`);
  process.exit(record.status === 'read' ? 0 : 2);
}
