#!/usr/bin/env node
// Lists the Přejeme si wishlists a gift request can go to, without a model, into <day>/sources/wishlists.json: the
// active and draft lists I can edit whose recipient the `people` of wife.json maps to a person, each with its short id,
// title, person, kind, occasion, event date, status, web address and `giftLinks`, the shop links of the gifts already on
// it. Runs the Přejeme si CLI's `wishlists`, then `gifts list` for each offered list; a list whose gifts were not read
// keeps `giftLinks` null and is a failure. Exit code 2 when the lists were not read or a list's gifts were not.
// Usage: wishlists.mjs <day-directory>
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WISHLISTS_FILE } from './daily-brief-files.mjs';
import { localIso } from './local-time.mjs';
import { failureOf, runCommand } from './run-command.mjs';
import { writeSourceFile } from './source-file.mjs';
import { readWifeSettings } from './wife-settings.mjs';

const CLI_TIMEOUT_MILLISECONDS = 60_000;
// Gift lists read at once, so a long list of wishlists does not start that many CLI processes together.
const CONCURRENT_GIFT_READS = 3;
// The CLI's own default server; PREJEMESI_URL overrides it for the CLI and for the lists' web addresses alike.
const DEFAULT_BASE_URL = 'https://prejemesi.cz';
const OFFERED_STATUSES = ['active', 'draft'];
// A visitor only looks at someone else's list; gifts go to lists I own or moderate.
const VISITOR_ROLE = 'visitor';
const PERMANENT_KIND = 'permanent';
const OCCASION_KIND = 'occasion';

const text = (value) => (typeof value === 'string' ? value.trim() : '');

export function cliPathOf(projectsRoot) {
  return join(projectsRoot, 'prejemesi', 'packages', 'cli', 'dist', 'bin.js');
}

const wishlistUrl = (baseUrl, shortId) => new URL(`/w/${encodeURIComponent(shortId)}`, baseUrl).href;

// The wishlists of the CLI's answer a gift request can go to, as the brief's Wishlist entries with their web address.
export function offeredWishlists(listed, people, baseUrl = DEFAULT_BASE_URL) {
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
      url: wishlistUrl(baseUrl, text(wishlist.shortId)),
    }));
}

// The shop links of a `gifts list` answer's gifts, or why there are none to read.
export function giftLinksOfListing(answer) {
  const gifts = answer?.result?.gifts;
  if (!Array.isArray(gifts)) return { reason: 'its answer lists no gifts' };
  const links = gifts.flatMap((gift) => (Array.isArray(gift?.links) ? gift.links : []).map((giftLink) => text(giftLink?.url)));
  return { links: [...new Set(links.filter((url) => URL.canParse(url)))] };
}

// `read` of every item, at most `limit` at once, the results in the items' order.
async function mapWithLimit(items, limit, read) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await read(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function readGiftLinks({ cliPath, shortId, runProgram }) {
  const listing = await runProgram(process.execPath, [cliPath, 'gifts', 'list', '--wishlist', shortId], CLI_TIMEOUT_MILLISECONDS);
  if (!listing.ok) return { reason: failureOf(listing) };
  try {
    return giftLinksOfListing(JSON.parse(listing.stdout));
  } catch (error) {
    return { reason: `it printed no JSON: ${error.message}` };
  }
}

// Reads the wishlists and writes <day>/sources/wishlists.json; returns what it wrote. `runProgram` stands in for
// runCommand in tests.
export async function writeWishlistsSource({
  dayDirectory, retainedRoot, projectsRoot, runProgram = runCommand, now = new Date(), baseUrl = process.env.PREJEMESI_URL || DEFAULT_BASE_URL,
}) {
  const save = (record) => writeSourceFile(join(dayDirectory, WISHLISTS_FILE), record);
  const notRead = (reason) => save({ status: 'not-read', reason, readAt: null, wishlists: [], failures: [] });
  const settings = await readWifeSettings(retainedRoot);
  if (settings.reason) return notRead(settings.reason);
  if (!projectsRoot) return notRead('MPX_PROJECTS is not set, so the Přejeme si CLI cannot be found.');
  const cliPath = cliPathOf(projectsRoot);
  const listing = await runProgram(process.execPath, [cliPath, 'wishlists'], CLI_TIMEOUT_MILLISECONDS);
  if (!listing.ok) return notRead(`The Přejeme si CLI failed: ${failureOf(listing)}.`);
  let answer;
  try {
    answer = JSON.parse(listing.stdout);
  } catch (error) {
    return notRead(`The Přejeme si CLI printed no JSON: ${error.message}.`);
  }
  if (!Array.isArray(answer?.wishlists)) return notRead('The Přejeme si CLI listed no wishlists.');
  const offered = offeredWishlists(answer.wishlists, settings.people, baseUrl);
  const giftLinkReads = await mapWithLimit(offered, CONCURRENT_GIFT_READS, (wishlist) => readGiftLinks({ cliPath, shortId: wishlist.id, runProgram }));
  const wishlists = offered.map((wishlist, index) => ({ ...wishlist, giftLinks: giftLinkReads[index].links ?? null }));
  const failures = offered.flatMap((wishlist, index) => {
    const { reason } = giftLinkReads[index];
    return reason ? [`The gifts of ${wishlist.label} (${wishlist.id}) were not read: ${reason}.`] : [];
  });
  return save({ status: 'read', reason: null, readAt: localIso(now), wishlists, failures });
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
  for (const failure of record.failures) console.log(failure);
  process.exit(record.status === 'read' && record.failures.length === 0 ? 0 : 2);
}
