#!/usr/bin/env node
// Writes <day>/daily-brief.json, the document the Alfred control center serves, and checks it with the app's
// validator. Calendar, mail and Slack come from the gatherers' sources, the capture lines and move destinations from
// sources/triage.json, bookmarks from the bookmarks bridge, AI
// news from sources/news.json with the picks and summaries of sources/news-digest.json, the wife's requests from
// sources/wife.json, regrouped by the judgement's `wifeGroups`, with the wishlists of sources/wishlists.json, each request
// with a default suggestion (a gifts one with a gift per link she sent) until the judgement's `wife` key words it;
// sources/triage-judgement.json
// and <day>/daily-brief.judgement.json add the judgement, with the groups of neighbouring captures the app shows as one row; the brief is read, not narrated, so every chapter's narration
// is empty. The
// latest outcome the app wrote leaves out dismissed items and kept lines and brings back snoozed and undecided ones. Prints the items with their ids, every item and bookmark still
// without judgement with its default, the move destinations, the open health episode notes by path (never their
// contents), and a summary line counting what is unjudged, and keeps the same report in <day>/daily-brief.log. Unless
// --no-state, records the brief in <home>/state.json as the last one, so start.mjs begins the next window where this one
// ended. Exit code 2 when the document is invalid or could not be validated.
// Usage: daily-brief.mjs <day-directory> [--no-state]
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { validateBrief } from './alfred-app.mjs';
import { briefItemId } from './brief-id.mjs';
import { dismissalsOf, idsIn, latestOutcome } from './brief-outcome.mjs';
import { calendarSchedule } from './calendar-schedule.mjs';
import { giftTitleOf, normalizedLink } from './gift-links.mjs';
import {
  JUDGEMENT_FILE, NEWS_DIGEST_FILE, NEWS_FILE, NEWS_STORY_LIMIT, REPOS_FILE, TRIAGE_FILE, TRIAGE_JUDGEMENT_FILE, WIFE_FILE,
  WISHLISTS_FILE,
} from './daily-brief-files.mjs';
import { isInstant, localIso } from './local-time.mjs';
import { readNote } from './note-lines.mjs';
import { pipelineAlertState } from './pipeline-state.mjs';
import { plainText } from './wife-found.mjs';
import { regroupRequests } from './wife-groups.mjs';

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAIL_ADDRESS_PATTERN = /^[^\s@<>,]+@[^\s@<>,]+$/;
const SHORT_LENGTH = 60;
const ALERT_SENDERS = { sentry: 'Sentry', pipeline: 'Pipeline', monitoring: 'Monitoring' };
// Work Sentry mail never shows as an alert: the work gatherer counts it as a notification, and one it still reports is quiet.
const QUIET_WORK_ALERT_KINDS = ['sentry'];
const IMAP_REASON = 'Not read yet: its password needs your Windows Hello approval, so Unlock reads it at the desk.';
const MEDICAL_RECORDS_FOLDER = 'Medical records';
const FRONTMATTER_FENCE = /^---\s*$/;
// The app's vault writers: a move or delete takes the line out with the lines nested under it; done and progress
// change the checkbox, refused on a plain bullet.
const CHECKBOX_ACTIONS = ['done', 'progress'];
const SEEN = { kind: 'seen' };
const SNOOZE = { kind: 'snooze' };
// The judgement's value for an item whose default options or capture suggestion stand.
const ACCEPT_DEFAULT = 'default';
const OPTION_LABELS = { snooze: 'Snooze', seen: 'Dismiss', reply: 'Reply', event: 'Event', task: 'Task' };
const KEEP_LINE = { action: 'keep', destination: null, wording: null, priority: null, because: null, link: null };
// The wife chapter's checklist categories in the note's order, its decisions and how a gift for several people is made.
const WIFE_CATEGORIES = ['payment', 'print3d', 'print', 'wishlist', 'household', 'shopping', 'other'];
const WIFE_ACTIONS = ['checklist', 'done', 'gifts', 'seen'];
const WIFE_TOGETHER = ['each', 'shared'];
const DEFAULT_WIFE_PRIORITY = 3;
// Words of a request read without diacritics: printing, and a gift.
const PRINT_WORDS = /(?<![\p{L}])(?:vy)?tisk|(?<![\p{L}])print|(?<![\p{L}])kopi/u;
const GIFT_WORDS = /(?<![\p{L}])(?:dar(?:ek|ky|ecek|ku)|gift|vanoc|jezis|narozenin|wishlist|prani|chtela bych|libi se mi)/u;
const SHOP_HOST = /(?:^|\.)(?:alza|mall|czc|datart|notino|zalando|aboutyou|answear|amazon|aliexpress|temu|shein|ebay|etsy|ikea|decathlon|knihydobrovsky|kosmas|martinus|megaknihy|luxor|sportisimo|lego|[a-z0-9-]*(?:shop|obchod|hracky)[a-z0-9-]*)\.[a-z]{2,}(?:\.[a-z]{2,})?$/i;
const SHOP_PATH = /\/(?:dp|p|product|products|produkt|produkty|item|itm|zbozi)\//i;

const { positionals, values } = parseArgs({ allowPositionals: true, options: { 'no-state': { type: 'boolean' } } });
const [dayDirectory] = positionals;
if (!dayDirectory || !isAbsolute(dayDirectory)) {
  console.error('Usage: daily-brief.mjs <absolute day directory> [--no-state]');
  process.exit(1);
}
const day = basename(dayDirectory);
const problems = [];

async function readJson(path) {
  try {
    return JSON.parse((await readFile(path, 'utf8')).replace(/^﻿/, ''));
  } catch (error) {
    if (error.code !== 'ENOENT') problems.push(`${path} is unreadable: ${error.message}`);
    return undefined;
  }
}

const start = await readJson(join(dayDirectory, 'start.json'));
if (!DAY_PATTERN.test(day) || !Array.isArray(start?.calendarDays)) {
  console.error(`${dayDirectory} is not a day folder with a start.json; run start.mjs first.`);
  process.exit(1);
}
const personal = gathererResult(await readJson(join(dayDirectory, 'sources', 'personal.json')), 'personal');
const work = gathererResult(await readJson(join(dayDirectory, 'sources', 'work.json')), 'work');
// The document sits in <home>/work/morning-brief/<day>; the bookmarks bridge writes <home>/work/bookmarks.
const capture = await readJson(join(dayDirectory, '..', '..', 'bookmarks', 'capture.json'));
const judgement = (await readJson(join(dayDirectory, JUDGEMENT_FILE))) ?? {};
const triage = await readJson(join(dayDirectory, TRIAGE_FILE));
// The triage area's judgement holds `notes` and `groups`; an older one is the map of capture id to suggestion alone.
const triageJudgement = (await readJson(join(dayDirectory, TRIAGE_JUDGEMENT_FILE))) ?? {};
const isGroupedTriageJudgement = 'notes' in triageJudgement || 'groups' in triageJudgement;
// The session's judgement may replace a suggestion of the triage area, and its groups, when it gives them, all of them.
const noteSuggestions = { ...(isGroupedTriageJudgement ? triageJudgement.notes : triageJudgement), ...judgement.notes };
const captureGroupJudgements = judgement.groups ?? (isGroupedTriageJudgement ? triageJudgement.groups : undefined) ?? [];
const news = await readJson(join(dayDirectory, NEWS_FILE));
const newsDigest = await readJson(join(dayDirectory, NEWS_DIGEST_FILE));
const wifeSource = await readJson(join(dayDirectory, WIFE_FILE));
const wishlistsSource = await readJson(join(dayDirectory, WISHLISTS_FILE));
const repositories = (await readJson(join(dayDirectory, REPOS_FILE)))?.repositories;
const offeredWishlists = wishlistsSource?.status === 'read' && Array.isArray(wishlistsSource.wishlists) ? wishlistsSource.wishlists : [];
const vaultDirectory = process.env.MPX_OBSIDIAN_VAULT;
const noteLineCache = new Map();
const mailPeopleByItemId = new Map();
const capturedBookmarkIds = new Set((capture?.bookmarks ?? []).map((bookmark) => String(bookmark.id)));
// The app lists the bookmarks of the reading folder under News > Saved by itself, so the brief never judges them.
const READING_FOLDER = 'AI reading';
const isReadingFolderBookmark = (bookmark) => bookmark.subfolder === READING_FOLDER || String(bookmark.subfolder ?? '').startsWith(`${READING_FOLDER}/`);
const bookmarksToJudge = (capture?.bookmarks ?? []).filter((bookmark) => !isReadingFolderBookmark(bookmark));

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const link = (value) => (typeof value === 'string' && URL.canParse(value) ? value : null);
const shorten = (value) => (value.length > SHORT_LENGTH ? `${value.slice(0, SHORT_LENGTH - 1)}…` : value);
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const texts = (values) =>(Array.isArray(values) ? values.map(text).filter(Boolean) : []);

function gathererResult(record, name) {
  if (!record) return { data: undefined, status: 'not-read', reason: `The ${name} gatherer left no result.` };
  if (record.status !== 'ok') return { data: undefined, status: 'not-read', reason: record.reason ?? `The ${name} gatherer failed.` };
  return { data: record.data ?? {}, status: 'read', reason: null };
}

function triageSource() {
  const name = 'Obsidian triage';
  if (!Array.isArray(triage?.captures)) return { name, status: 'not-read', reason: 'No readable sources/triage.json; triage.mjs did not run or found no vault.' };
  return { name, status: 'read', reason: null };
}

function captureSource() {
  const name = 'Bookmarks bridge';
  if (!capture) return { name, status: 'not-read', reason: 'The bridge has written no capture.json.' };
  if (capture.error) return { name, status: 'not-read', reason: String(capture.error) };
  return { name, status: 'read', reason: null };
}

// The text of every list line of a vault note, as the app finds a task: without its marker and checkbox. A started
// line (`[/]`) is no capture: it is work in progress or a line handed to research. The app refuses to tick a plain
// bullet.
async function noteLines(notePath) {
  if (!noteLineCache.has(notePath)) {
    const entries = readNote(await readFile(join(vaultDirectory, notePath), 'utf8').catch(() => ''));
    const open = new Set();
    const started = new Set();
    const plain = new Set();
    for (const entry of entries) {
      if (entry.kind !== 'list' || !entry.text) continue;
      (entry.box === '/' ? started : open).add(entry.text);
      if (entry.box === null) plain.add(entry.text);
    }
    noteLineCache.set(notePath, { open, started, plain });
  }
  return noteLineCache.get(notePath);
}

// As the app reads an episode note: open while its frontmatter has `illness` and `ended` is empty or missing.
function isOpenEpisode(noteText) {
  const lines = noteText.replace(/^﻿/, '').split(/\r?\n/);
  const closingIndex = FRONTMATTER_FENCE.test(lines[0]) ? lines.findIndex((line, index) => index > 0 && FRONTMATTER_FENCE.test(line)) : -1;
  if (closingIndex === -1) return false;
  const fields = new Map();
  for (const line of lines.slice(1, closingIndex)) {
    const key = line.match(/^([^\s:#][^:]*):/)?.[1]?.trim();
    if (key !== undefined && !fields.has(key)) fields.set(key, line.replace(/^[^:]*:/, '').trim().replace(/^(["'])(.*)\1$/, '$2').trim());
  }
  return fields.has('illness') && !fields.get('ended');
}

// The vault paths of the open episode notes directly in Medical records/, the conditions the hints are keyed by.
async function openEpisodePaths() {
  if (!vaultDirectory) return [];
  const folder = join(vaultDirectory, MEDICAL_RECORDS_FOLDER);
  const noteNames = (await readdir(folder, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md')).map((entry) => entry.name).sort();
  const paths = [];
  for (const noteName of noteNames) {
    if (isOpenEpisode(await readFile(join(folder, noteName), 'utf8').catch(() => ''))) paths.push(`${MEDICAL_RECORDS_FOLDER}/${noteName}`);
  }
  return paths;
}

function healthHints(episodePaths) {
  return (Array.isArray(judgement.hints) ? judgement.hints : []).filter((hint) => {
    if (episodePaths.includes(hint?.conditionId)) return true;
    problems.push(`A hint names ${hint?.conditionId}, which is not an open episode note; left out.`);
    return false;
  });
}

async function isNoteLineOpen(notePath, lineText) {
  return !vaultDirectory || (await noteLines(notePath)).open.has(lineText);
}

// Whether a capture line already read is a plain bullet, which the app refuses to tick; false without a vault.
function isPlainBullet({ notePath, lineText }) {
  return Boolean(noteLineCache.get(notePath)?.plain.has(lineText));
}

function calendarChapter() {
  const schedule = calendarSchedule({
    personal: personal.data, work: work.data, dates: start.calendarDays, assignments: judgement.calendars, calendarNames: judgement.calendarNames, problems,
  });
  return { narration: [], ...schedule };
}

function threadIdOf(mail) {
  return text(mail.url).match(/#[^/]+\/([^/?#]+)$/)?.[1] ?? text(mail.id);
}

function mailMessage(mail, { options, ...message }) {
  const threadId = threadIdOf(mail);
  if (!threadId || !isInstant(message.receivedAt)) {
    problems.push(`Mail "${message.subject}" has no thread id or no received time with a zone; left out.`);
    return undefined;
  }
  const messageId = text(mail.messageId) || null;
  const short = shorten(`${message.from}: ${message.subject}`);
  return { id: briefItemId('mail', threadId), short, link: link(mail.url), options, threadId, messageId, ...message };
}

// A gathered `Name <address>` or bare address.
function mailPerson(entry) {
  const value = text(entry);
  const named = value.match(/^(.*?)\s*<([^<>]+)>$/);
  const address = (named ? named[2] : value).trim();
  return MAIL_ADDRESS_PATTERN.test(address) ? { name: named ? named[1].trim() : '', address } : undefined;
}

const recipientLine = ({ name, address }) => (name ? `${name} <${address}>` : address);

// The sender of the message a reply answers, then its other recipients, as the gatherer read them.
function mailPeople(mail) {
  const fromAddress = text(mail.fromAddress);
  const sender = MAIL_ADDRESS_PATTERN.test(fromAddress) ? { name: text(mail.from), address: fromAddress } : undefined;
  return { sender, everyone: [sender, ...texts(mail.otherRecipients).map(mailPerson)].filter(Boolean) };
}

// The judgement names a reply's recipients; the app sends only to addresses, so each is written Name <address>.
function addressedReply(option, item, people) {
  if (option.kind !== 'reply') return option;
  const entries = text(option.to).split(',').map((entry) => entry.trim()).filter(Boolean);
  if (entries.length === 0) {
    if (people.sender) return { ...option, to: recipientLine(people.sender) };
    problems.push(`A reply to "${item.short}" names no recipient, and the mail has no sender address.`);
    return option;
  }
  const to = entries.map((entry) => {
    if (mailPerson(entry)) return entry;
    const person = people.everyone.find((candidate) => candidate.name.toLowerCase() === entry.toLowerCase());
    if (person) return recipientLine(person);
    problems.push(`A reply to "${item.short}" names "${entry}" without an address; the app refuses it until To has one.`);
    return entry;
  });
  return { ...option, to: to.join(', ') };
}

function quietMail({ from, received, subject }) {
  if (!isInstant(received)) return undefined;
  return { from: text(from) || 'Unknown sender', receivedAt: received, subject: text(subject) || '(no subject)' };
}

// The app names the affected repository and offers a fix session from the alert's kind and project.
function alertOf(alert) {
  const project = text(alert.project);
  return Object.hasOwn(ALERT_SENDERS, alert.kind) && project ? { kind: alert.kind, project } : null;
}

// A failed-pipeline alert shows only while its forge still reports the failure, linking the failed pipeline.
async function connectorMailbox(id, label, result, quietAlertKinds = []) {
  const data = result.data ?? {};
  const primaryCalendar = (data.calendars ?? []).find((calendar) => calendar.primary)?.id;
  const items = [];
  const quiet = [];
  for (const mail of data.mail ?? []) {
    if (mail.class !== 'act') {
      quiet.push(quietMail(mail));
      continue;
    }
    const from = text(mail.from) || 'Unknown sender';
    const subject = text(mail.subject) || '(no subject)';
    const snippet = text(mail.snippet) || text(mail.summary) || subject;
    const item = mailMessage(mail, { from, receivedAt: text(mail.received), subject, snippet, alert: null, options: [SNOOZE] });
    if (item) mailPeopleByItemId.set(item.id, mailPeople(mail));
    items.push(item);
  }
  const alerts = await Promise.all((data.alerts ?? []).map(async (alert) => {
    const isShown = !alert.resolved && !quietAlertKinds.includes(alert.kind);
    return { alert, isShown, pipeline: isShown && alert.kind === 'pipeline' ? await pipelineAlertState(alert, repositories) : null };
  }));
  for (const { alert, isShown, pipeline } of alerts) {
    const from = ALERT_SENDERS[alert.kind] ?? 'Alert';
    const subject = text(alert.title) || 'Alert';
    const receivedAt = text(alert.last) || text(alert.first);
    if (!isShown) {
      quiet.push(quietMail({ from, received: receivedAt, subject }));
      continue;
    }
    if (pipeline?.outcome === 'passing') {
      quiet.push(quietMail({ from, received: receivedAt, subject: `${subject} (now ${pipeline.state})` }));
      continue;
    }
    if (pipeline?.outcome === 'unchecked') problems.push(`Pipeline alert "${shorten(subject)}" was not checked with its forge: ${pipeline.reason}; it links the mail.`);
    const isStillFailing = pipeline?.outcome === 'failing';
    const snippet = [text(alert.project), alert.count > 1 ? `${alert.count} times` : '', isStillFailing ? 'still failing' : ''].filter(Boolean).join(', ') || subject;
    const item = mailMessage(alert, { from, receivedAt, subject, snippet, alert: alertOf(alert), options: [SEEN] });
    if (item && isStillFailing) item.link = link(pipeline.link) ?? item.link;
    items.push(item);
  }
  quiet.push(...(data.quiet ?? []).map(quietMail));
  return {
    id,
    label,
    provider: 'gmail',
    account: text(data.account) || primaryCalendar || label,
    transport: 'connector',
    canSend: true,
    status: result.status,
    reason: result.reason,
    items: items.filter(Boolean),
    quiet: quiet.filter(Boolean),
  };
}

function imapMailbox(mailbox) {
  return {
    id: mailbox.id,
    label: mailbox.label,
    provider: mailbox.provider,
    account: mailbox.account,
    transport: 'imap',
    canSend: false,
    status: 'not-read',
    reason: IMAP_REASON,
    items: [],
    quiet: [],
  };
}

async function mailChapter(imapMailboxes) {
  const mailboxes = [
    await connectorMailbox('personal', 'Personal', personal), await connectorMailbox('work', 'Work', work, QUIET_WORK_ALERT_KINDS), ...imapMailboxes,
  ];
  return { narration: [], mailboxes };
}

function slackPost(message) {
  const channel = text(message.channel) || 'Slack';
  const author = text(message.author) || 'Unknown';
  // Slack's own permalink, never one built from the channel and timestamp.
  const permalink = link(message.url);
  if (!permalink || !isInstant(message.when)) {
    problems.push(`Slack message from ${author} in ${channel} has no permalink or no posted time with a zone; left out.`);
    return undefined;
  }
  return { channel, author, postedAt: message.when, text: text(message.text) || text(message.summary) || '(no text)', permalink };
}

function slackChapter() {
  const slack = work.data?.slack ?? {};
  const items = [];
  const handled = [];
  const messages = [...(slack.directed ?? []).map((message) => [message, true]), ...(slack.interesting ?? []).map((message) => [message, false])];
  for (const [message, isDirected] of messages) {
    const post = slackPost(message);
    if (!post) continue;
    if (isDirected && message.answered) {
      handled.push(post);
      continue;
    }
    const reactions = (Array.isArray(message.reactions) ? message.reactions : [])
      .map((reaction) => ({ emoji: text(reaction?.emoji), users: texts(reaction?.users) }))
      .filter((reaction) => reaction.emoji);
    items.push({
      id: briefItemId('slack', post.permalink),
      short: shorten(`${post.author}: ${text(message.summary) || post.text}`),
      link: post.permalink,
      options: [isDirected ? SNOOZE : SEEN],
      ...post,
      repliers: texts(message.repliers),
      reactions,
    });
  }
  const skippedCount = Number.isInteger(slack.skipped) && slack.skipped >= 0 ? slack.skipped : 0;
  return { narration: [], items, handled, skippedCount };
}

// The captures triage.mjs listed whose line still stands in its note, each with its heading path and nested lines.
async function captureChapter() {
  const notes = [];
  for (const capture of triage?.captures ?? []) {
    const notePath = text(capture.notePath);
    const lineText = text(capture.line);
    if (!notePath || !lineText) continue;
    if (!(await isNoteLineOpen(notePath, lineText))) {
      problems.push((await noteLines(notePath)).started.has(lineText)
        ? `"${shorten(lineText)}" was started ([/]) in ${notePath} after triage.mjs ran; left out.`
        : `"${shorten(lineText)}" is no longer a list line of ${notePath}; left out.`);
      continue;
    }
    const heading = texts(capture.heading);
    const nested = (Array.isArray(capture.nested) ? capture.nested : [])
      .filter((line) => Number.isInteger(line?.depth) && line.depth > 0 && text(line.text))
      .map((line) => ({ depth: line.depth, text: text(line.text) }));
    notes.push({ id: briefItemId('note', notePath, lineText), notePath, lineText, heading, nested, suggestion: KEEP_LINE });
  }
  const bookmarks = [];
  for (const bookmark of bookmarksToJudge) {
    const bookmarkId = String(bookmark.id);
    const bookmarkJudgement = judgement.bookmarks?.[bookmarkId];
    if (!bookmarkJudgement) continue;
    bookmarks.push({
      id: briefItemId('bookmark', bookmarkId),
      bookmarkId,
      kind: bookmarkJudgement.kind,
      suggestion: bookmarkJudgement.suggestion,
      csfd: bookmarkJudgement.csfd ?? null,
    });
  }
  return { narration: [], notes, bookmarks, wishlists: judgement.wishlists ?? offeredWishlists.map(({ id, label }) => ({ id, label })) };
}

// Each news source as a document source: a dead one is a problem, one waiting for access is only listed.
function newsSources() {
  return (news?.sources ?? []).map(({ name, status, reason }) => {
    if (status === 'dead') problems.push(`News source ${name} is dead: ${reason}.`);
    return status === 'read'
      ? { name: `AI news: ${name}`, status: 'read', reason: null }
      : { name: `AI news: ${name}`, status: 'not-read', reason: text(reason) || 'Not read.' };
  });
}

// The digest's picks, each a link with its summary; without a digest the top-scored candidate of each source but the
// release feeds, the first leading, all without a summary.
function newsPicks(candidates) {
  if (newsDigest?.status === 'ok') return [[newsDigest.lead, 'lead'], ...(newsDigest.stories ?? []).map((pick) => [pick, 'story'])];
  problems.push(`${newsDigest ? `The news digest failed (${newsDigest.reason})` : 'No news digest was written'}; the news chapter has its picks without summaries.`);
  const pickedSources = new Set();
  const [lead, ...stories] = candidates.filter((candidate) => candidate.kind !== 'release')
    .sort((left, right) => (right.score ?? -1) - (left.score ?? -1))
    .filter((candidate) => !pickedSources.has(candidate.source) && pickedSources.add(candidate.source))
    .slice(0, 1 + NEWS_STORY_LIMIT);
  return [[lead, 'lead'], ...stories.map((candidate) => [candidate, 'story'])];
}

const countOrNull = (value) => (Number.isInteger(value) && value >= 0 ? value : null);

function newsChapter() {
  const candidates = Array.isArray(news.candidates) ? news.candidates : [];
  const candidatesByLink = new Map(candidates.map((candidate) => [candidate.link, candidate]));
  const items = [];
  for (const [pick, kind] of newsPicks(candidates)) {
    if (!pick) continue;
    const candidate = candidatesByLink.get(pick.link);
    if (!candidate) {
      problems.push(`The news digest picks ${pick.link}, which is not a candidate; left out.`);
      continue;
    }
    const id = briefItemId('news', candidate.link);
    if (items.some((item) => item.id === id)) continue;
    items.push({
      id,
      kind,
      title: text(candidate.title),
      summary: text(pick.summary) || null,
      source: text(candidate.source),
      link: candidate.link,
      publishedAt: isInstant(candidate.publishedAt) ? candidate.publishedAt : null,
      score: countOrNull(candidate.score),
      commentCount: countOrNull(candidate.commentCount),
    });
  }
  return { narration: [], items };
}

const wifeStatus = () => (wifeSource?.status === 'read' ? 'read' : 'not-read');
const wifeReason = () => (wifeStatus() === 'read' ? null : text(wifeSource?.reason) || 'wife.mjs left no reason.');
function wishlistsSourceListing() {
  const isRead = wishlistsSource.status === 'read';
  return { name: 'Přejeme si wishlists', status: isRead ? 'read' : 'not-read', reason: isRead ? null : text(wishlistsSource.reason) || 'Not read.' };
}

const firstLineOf = (request) => request.text.split('\n')[0].trim() || request.files[0]?.name || 'Attachment';
const isModelLink = (url) => /^https?:\/\/(?:www\.)?(?:makerworld|printables)\.com\//i.test(url);
// The links she sent that can be gifts: every valid link but a 3D model's.
const shopLinksOf = (links) => links.filter((url) => URL.canParse(url) && !isModelLink(url));

function isShopLink(url) {
  const { hostname, pathname } = new URL(url);
  return SHOP_HOST.test(hostname) || SHOP_PATH.test(pathname);
}

// The checklist category a request's found values, files and links point to, before the session judges it.
function defaultWifeCategory(request) {
  if (request.model) return 'print3d';
  const plain = plainText(request.text);
  const printable = request.files.some((file) => file.mimeType === 'application/pdf' || file.mimeType.startsWith('image/'));
  if (printable && (PRINT_WORDS.test(plain) || request.found.copies)) return 'print';
  if (request.found.amount || request.found.account) return 'payment';
  const links = shopLinksOf(request.links);
  if (links.some(isShopLink) || (links.length > 0 && GIFT_WORDS.test(plain))) return 'wishlist';
  return 'other';
}

// A payment, print or 3D print goes to the checklist, a shop or gift link to the wishlists, the rest is seen.
function defaultWifeSuggestion(request, wishlistIds) {
  const category = defaultWifeCategory(request);
  const action = category === 'wishlist' ? 'gifts' : category === 'other' ? 'seen' : 'checklist';
  const suggestion = { action, wording: firstLineOf(request), category, priority: DEFAULT_WIFE_PRIORITY, due: request.found.due ?? null, wishlistIds: [], together: 'each' };
  return withGifts(request.id, suggestion, undefined, wishlistIds, request.links);
}

// The chapter's wishlists whose gifts already hold `url`.
function wishlistsHolding(url) {
  const normalized = normalizedLink(url);
  return offeredWishlists.filter((wishlist) => Array.isArray(wishlist.giftLinks) && wishlist.giftLinks.some((giftLink) => normalizedLink(giftLink) === normalized))
    .map((wishlist) => wishlist.id);
}

// The links of a request that can be gifts, once each.
function giftLinksOf(requestLinks) {
  const links = shopLinksOf(requestLinks);
  return links.filter((url, index) => links.findIndex((other) => normalizedLink(other) === normalizedLink(url)) === index);
}

// The judgement's gifts by their link's normalized form, or null when there are none or they are invalid (reported).
function judgedGiftsByLink(requestId, judgedGifts, links, wishlistIds) {
  if (judgedGifts === undefined) return null;
  const refuse = (reason) => {
    problems.push(`The wife judgement of ${requestId} has invalid gifts: ${reason}; the default gifts stand.`);
    return null;
  };
  if (!Array.isArray(judgedGifts)) return refuse('they are not a list');
  const giftsByLink = new Map();
  for (const gift of judgedGifts) {
    if (typeof gift !== 'object' || gift === null || Array.isArray(gift)) return refuse(`${JSON.stringify(gift)} is not an object`);
    const url = typeof gift.url === 'string' ? links.find((link) => normalizedLink(link) === normalizedLink(gift.url)) : undefined;
    if (url === undefined) return refuse(`${JSON.stringify(gift.url)} is not a gift link of the request`);
    if (giftsByLink.has(normalizedLink(url))) return refuse(`${url} has two entries`);
    if (gift.title !== undefined && text(gift.title) === '') return refuse(`the title of ${url} is empty`);
    if (!Array.isArray(gift.wishlistIds) || !gift.wishlistIds.every((id) => wishlistIds.has(id))) {
      return refuse(`the wishlistIds of ${url} ${JSON.stringify(gift.wishlistIds)} are not the chapter's wishlists`);
    }
    if (gift.together !== undefined && !WIFE_TOGETHER.includes(gift.together)) return refuse(`the together of ${url} is ${JSON.stringify(gift.together)}`);
    giftsByLink.set(normalizedLink(url), { title: text(gift.title) || undefined, wishlistIds: [...new Set(gift.wishlistIds)], together: gift.together });
  }
  return giftsByLink;
}

// A gifts suggestion gets one gift per link she sent, each with the lists the judgement gives it (else the
// suggestion's), never one that already holds it, and its wishlistIds become theirs; another action has no gifts.
function withGifts(requestId, { gifts: _formerGifts, ...suggestion }, judgedGifts, wishlistIds, requestLinks) {
  if (suggestion.action !== 'gifts') {
    if (judgedGifts !== undefined) problems.push(`The wife judgement of ${requestId} gives gifts to a ${suggestion.action} suggestion; they are left out.`);
    return suggestion;
  }
  const links = giftLinksOf(requestLinks);
  const giftsByLink = judgedGiftsByLink(requestId, judgedGifts, links, wishlistIds);
  const gifts = links.map((url) => {
    const judged = giftsByLink?.get(normalizedLink(url));
    if (giftsByLink && !judged) problems.push(`The wife judgement of ${requestId} gives no gift for ${url}; it goes to no list.`);
    const already = wishlistsHolding(url);
    const chosenIds = judged ? judged.wishlistIds : giftsByLink ? [] : suggestion.wishlistIds;
    const heldIds = chosenIds.filter((id) => already.includes(id));
    if (heldIds.length > 0) problems.push(`Wife request ${requestId}: ${url} is already on ${heldIds.join(', ')}; dropped from its gift's lists.`);
    return { url, title: judged?.title ?? giftTitleOf(url), wishlistIds: chosenIds.filter((id) => !already.includes(id)), together: judged?.together ?? suggestion.together, already };
  });
  // A gift idea without a link keeps the suggestion's lists.
  if (gifts.length === 0) return { ...suggestion, gifts };
  return { ...suggestion, wishlistIds: [...new Set(gifts.flatMap((gift) => gift.wishlistIds))], gifts };
}

// The judgement's fields over the default suggestion; an invalid field keeps the default and is reported.
function judgedWifeSuggestion(request, judged, wishlistIds, requestLinks) {
  if (judged === undefined || judged === ACCEPT_DEFAULT) return request.suggestion;
  if (typeof judged !== 'object' || judged === null || Array.isArray(judged)) {
    problems.push(`The wife judgement of ${request.id} is neither an object nor "${ACCEPT_DEFAULT}"; its default stands.`);
    return request.suggestion;
  }
  const fieldChecks = {
    action: (value) => WIFE_ACTIONS.includes(value),
    wording: (value) => typeof value === 'string' && value.trim() !== '',
    category: (value) => WIFE_CATEGORIES.includes(value),
    priority: (value) => Number.isInteger(value) && value >= 1 && value <= 5,
    due: (value) => value === null || (typeof value === 'string' && DAY_PATTERN.test(value) && !Number.isNaN(Date.parse(value))),
    wishlistIds: (value) => Array.isArray(value) && value.every((id) => wishlistIds.has(id)),
    together: (value) => WIFE_TOGETHER.includes(value),
  };
  const suggestion = { ...request.suggestion };
  for (const [field, isValid] of Object.entries(fieldChecks)) {
    if (judged[field] === undefined) continue;
    if (isValid(judged[field])) suggestion[field] = typeof judged[field] === 'string' ? judged[field].trim() : judged[field];
    else problems.push(`The wife judgement of ${request.id} has an invalid ${field} ${JSON.stringify(judged[field])}; its default stands.`);
  }
  return withGifts(request.id, suggestion, judged.gifts, wishlistIds, requestLinks);
}

// The wife's requests wife.mjs read, regrouped as the judgement's `wifeGroups` list, each an item with its default
// suggestion, and the wishlists a gift can go to: `{ chapter, linksById, regroupedIds }`. The contract requires request
// text, so a message of attachments only gets a placeholder like Slack's; her links and messages stay out of the
// document, the links in `linksById` for the judged gifts.
async function wifeChapter() {
  for (const failure of Array.isArray(wifeSource.failures) ? wifeSource.failures : []) problems.push(`Wife chats: ${failure}`);
  for (const failure of Array.isArray(wishlistsSource?.failures) ? wishlistsSource.failures : []) problems.push(`Přejeme si wishlists: ${failure}`);
  const sourceRequests = wifeStatus() === 'read' && Array.isArray(wifeSource.requests) ? wifeSource.requests : [];
  const regrouping = await regroupRequests({ requests: sourceRequests, wifeGroups: judgement.wifeGroups, dayDirectory });
  problems.push(...regrouping.problems);
  const wishlistIds = new Set(offeredWishlists.map((wishlist) => wishlist.id));
  const linksById = new Map();
  const requests = regrouping.requests.map(({ links, messages: _messages, ...request }) => {
    const requestLinks = Array.isArray(links) ? links : [];
    linksById.set(request.id, requestLinks);
    return {
      id: request.id, short: shorten(firstLineOf(request)), link: null, options: [], ...request, text: request.text || '(attachment only)',
      suggestion: defaultWifeSuggestion({ ...request, links: requestLinks }, wishlistIds),
    };
  });
  const chapter = {
    narration: [],
    status: wifeStatus(),
    reason: wifeReason(),
    readAt: wifeStatus() === 'read' && isInstant(wifeSource.readAt) ? wifeSource.readAt : null,
    requests,
    wishlists: offeredWishlists.map(({ giftLinks: _giftLinks, ...wishlist }) => wishlist),
  };
  return { chapter, linksById, regroupedIds: regrouping.regroupedIds };
}

function itemLists(document) {
  const chapters = document?.chapters ?? {};
  return [
    ...(chapters.mail?.mailboxes ?? []).map((mailbox) => [`mail ${mailbox.id}`, mailbox.items]),
    ['slack', chapters.slack?.items],
    ['capture notes', chapters.capture?.notes],
    ['capture bookmarks', chapters.capture?.bookmarks],
    ['wife', chapters.wife?.requests],
  ].filter(([, items]) => Array.isArray(items));
}

// Two entries from one source reference are one item; the app refuses a chapter that repeats an id.
function dropRepeatedItems(document) {
  for (const [listName, items] of itemLists(document)) {
    const seenIds = new Set();
    for (let index = 0; index < items.length; index++) {
      if (!seenIds.has(items[index].id)) {
        seenIds.add(items[index].id);
        continue;
      }
      problems.push(`${listName}: "${items[index].short ?? items[index].lineText}" repeats the source of an earlier item; left out.`);
      items.splice(index--, 1);
    }
  }
}

async function isStillCurrent(listName, item) {
  if (listName === 'capture notes') return isNoteLineOpen(item.notePath, item.lineText);
  if (listName === 'capture bookmarks') return capturedBookmarkIds.has(item.bookmarkId);
  // wife.mjs reads her snoozed and undecided requests again, so one returns with today's files.
  if (listName === 'wife') return false;
  return true;
}

// A mail thread whose message arrived after its dismissal returns; any other dismissed item stays out, as its id names
// one message.
function hasNewsSince(item, dismissedAt) {
  return dismissedAt !== null && isInstant(item.receivedAt) && Date.parse(item.receivedAt) > Date.parse(dismissedAt);
}

// Dismissed items and kept lines are left out; snoozed and undecided items of the outcome's document come back.
async function applyOutcome(document, { outcomeDay, outcome }) {
  const dismissals = dismissalsOf(outcome);
  const keptIds = new Set(idsIn(outcome.kept));
  const returning = new Set([...idsIn(outcome.snoozed), ...idsIn(outcome.undecided)]);
  const earlierDocument = outcomeDay === day ? undefined : await readJson(join(dayDirectory, '..', outcomeDay, 'daily-brief.json'));
  const earlierLists = new Map(itemLists(earlierDocument));
  const returnedIds = new Set();
  let leftOutCount = 0;
  let renewedCount = 0;
  for (const [listName, items] of itemLists(document)) {
    for (let index = items.length - 1; index >= 0; index--) {
      const { id } = items[index];
      if (dismissals.has(id) && hasNewsSince(items[index], dismissals.get(id))) {
        renewedCount++;
      } else if (dismissals.has(id) || keptIds.has(id)) {
        items.splice(index, 1);
        leftOutCount++;
      }
    }
    const presentIds = new Set(items.map((item) => item.id));
    for (const item of earlierLists.get(listName) ?? []) {
      if (!returning.has(item.id) || presentIds.has(item.id) || !(await isStillCurrent(listName, item))) continue;
      items.push(item);
      returnedIds.add(item.id);
    }
  }
  const report = `Outcome of ${outcomeDay}: ${leftOutCount} dismissed or kept items left out, ${returnedIds.size} snoozed or undecided items returned, `
    + `${renewedCount} dismissed mails back with a newer message.`
    + (Object.keys(outcome.feedback ?? {}).length > 0 ? `\nChapter feedback to respect: ${JSON.stringify(outcome.feedback)}` : '');
  return { report, returnedIds };
}

// The problems the app's writers would meet when the suggestion of a capture, or of a group of `lines`, is accepted.
function checkNoteSuggestion({ action, destination }, lines, destinations) {
  const [first] = lines;
  const label = lines.length > 1 ? `The group "${shorten(first.lineText)}" and ${plural(lines.length - 1, 'more line')}` : `"${shorten(first.lineText)}"`;
  if (CHECKBOX_ACTIONS.includes(action) && lines.some(isPlainBullet)) {
    problems.push(`${label} ${lines.length > 1 ? 'has a line without a checkbox' : 'has no checkbox'}; the app refuses ${action} on it, so suggest delete or keep.`);
  }
  if (action !== 'move' || !vaultDirectory || !triage) return;
  const offered = destinations.find((candidate) => candidate.notePath === destination?.notePath);
  if (!offered?.headings.includes(destination?.heading)) {
    problems.push(`${label} moves to ${destination?.notePath} under "${destination?.heading}", which is not among the move destinations.`);
  }
}

// `wifeLinksById` holds each wife request's links, which the document leaves out, for its judged gifts.
function applyJudgement(document, destinations, wifeLinksById) {
  const knownIds = new Set();
  const wishlistIds = new Set((document.chapters.wife?.wishlists ?? []).map((wishlist) => wishlist.id));
  for (const [listName, items] of itemLists(document)) {
    for (const item of items) {
      knownIds.add(item.id);
      const people = mailPeopleByItemId.get(item.id);
      const options = judgement.options?.[item.id];
      if (Array.isArray(options)) item.options = options.map((option) => (people ? addressedReply(option, item, people) : option));
      else if (options !== undefined && options !== ACCEPT_DEFAULT) problems.push(`The options of ${item.id} are neither a list nor "${ACCEPT_DEFAULT}"; its default stands.`);
      const suggestion = noteSuggestions[item.id];
      if (suggestion && suggestion !== ACCEPT_DEFAULT) item.suggestion = suggestion;
      if (listName === 'capture notes') checkNoteSuggestion(item.suggestion, [item], destinations);
      if (listName === 'wife') item.suggestion = judgedWifeSuggestion(item, judgement.wife?.[item.id], wishlistIds, wifeLinksById.get(item.id) ?? []);
      const offersReply = item.options?.some((option) => option.kind === 'reply');
      if (listName.startsWith('mail') && offersReply && !item.messageId) {
        problems.push(`Mail "${item.short}" has no messageId; its reply draft would start a new mail instead of replying.`);
      }
    }
  }
  const unknownIds = [...Object.keys(judgement.options ?? {}), ...Object.keys(noteSuggestions), ...Object.keys(judgement.wife ?? {})].filter((id) => !knownIds.has(id));
  if (unknownIds.length) problems.push(`The judgement names items the document does not have: ${unknownIds.join(', ')}.`);
}

// Why the app would refuse a group of `captureIds`, whose notes are `members`, or null: it joins two or more
// neighbouring captures of one note under one heading, each in one group only.
function captureGroupRefusal(captureIds, members, notes, groupedIds) {
  if (captureIds.length < 2) return 'names fewer than two captures';
  const missingIndex = members.findIndex((member) => member === undefined);
  if (missingIndex !== -1) return `names ${captureIds[missingIndex]}, which is not a capture of the document`;
  const regroupedId = captureIds.find((id) => groupedIds.has(id));
  if (regroupedId !== undefined) return `names ${regroupedId}, which an earlier group holds`;
  const [first] = members;
  const firstIndex = notes.indexOf(first);
  if (members.some((member, index) => notes[firstIndex + index] !== member)) return 'names captures that are not neighbours in their order';
  const placeOf = (note) => JSON.stringify([note.notePath, note.heading]);
  if (members.some((member) => placeOf(member) !== placeOf(first))) return 'names lines of different notes or headings';
  return null;
}

// The judgement's groups of neighbouring captures, each one row in the app with the first line's suggestion unless it
// gives its own; a group the app would refuse is a problem, and its captures stay rows of their own.
function captureGroups(notes, destinations) {
  if (!Array.isArray(captureGroupJudgements)) {
    problems.push('The capture groups of the judgement are not a list; no group made.');
    return [];
  }
  const groupedIds = new Set();
  const groups = [];
  for (const groupJudgement of captureGroupJudgements) {
    const captureIds = Array.isArray(groupJudgement?.captures) ? groupJudgement.captures.map(String) : [];
    const members = captureIds.map((id) => notes.find((note) => note.id === id));
    const refusal = captureGroupRefusal(captureIds, members, notes, groupedIds);
    if (refusal !== null) {
      problems.push(`A capture group ${refusal}; its captures stay separate.`);
      continue;
    }
    const [first] = members;
    const suggestion = groupJudgement.suggestion && groupJudgement.suggestion !== ACCEPT_DEFAULT ? groupJudgement.suggestion : first.suggestion;
    checkNoteSuggestion(suggestion, members, destinations);
    for (const id of captureIds) groupedIds.add(id);
    groups.push({ id: briefItemId('note-group', first.notePath, ...members.map((member) => member.lineText)), noteIds: captureIds, suggestion });
  }
  return groups;
}

const imapMailboxes = (judgement.mailboxes ?? []).map(imapMailbox);
const episodePaths = await openEpisodePaths();
const wife = wifeSource ? await wifeChapter() : null;
const document = {
  schemaVersion: 1,
  day,
  builtAt: localIso(new Date()),
  window: { start: start.since, end: start.until },
  sources: [
    { name: 'Personal Gmail and Calendar', status: personal.status, reason: personal.reason },
    { name: 'Work Slack, Gmail and Calendar', status: work.status, reason: work.reason },
    ...imapMailboxes.map((mailbox) => ({ name: `${mailbox.label} mail`, status: mailbox.status, reason: mailbox.reason })),
    triageSource(),
    captureSource(),
    ...newsSources(),
    ...(wifeSource ? [{ name: 'Wife chats', status: wifeStatus(), reason: wifeReason() }] : []),
    ...(wishlistsSource ? [wishlistsSourceListing()] : []),
  ],
  chapters: {
    calendar: calendarChapter(),
    ...(wife ? { wife: wife.chapter } : {}),
    mail: await mailChapter(imapMailboxes),
    slack: slackChapter(),
    capture: await captureChapter(),
    projects: { narration: [] },
    plan: { narration: [], reminders: judgement.reminders ?? [] },
    ...(news ? { news: newsChapter() } : {}),
    health: { narration: [], hints: healthHints(episodePaths) },
  },
};
dropRepeatedItems(document);
const latest = await latestOutcome(day, readJson);
const { report: outcomeReport, returnedIds } = latest ? await applyOutcome(document, latest) : { report: 'No outcome from the app yet.', returnedIds: new Set() };
const destinations = Array.isArray(triage?.destinations) ? triage.destinations : [];
applyJudgement(document, destinations, wife?.linksById ?? new Map());
const groups = captureGroups(document.chapters.capture.notes, destinations);
// Written only when there are groups, so a document without any stays valid for an app that does not know them.
if (groups.length > 0) document.chapters.capture.groups = groups;

const documentPath = join(dayDirectory, 'daily-brief.json');
// The app may read the document at any moment; it never sees half of one.
await writeFile(`${documentPath}.partial`, `${JSON.stringify(document, null, 2)}\n`);
await rename(`${documentPath}.partial`, documentPath);
if (!values['no-state']) await recordLastBrief();

// The next window starts where this brief's ended; a rebuild of an earlier day never moves it back.
async function recordLastBrief() {
  const statePath = join(dayDirectory, '..', 'state.json');
  const recorded = Date.parse((await readJson(statePath))?.lastSuccess);
  if (recorded > Date.parse(start.until)) return;
  await writeFile(statePath, `${JSON.stringify({ lastSuccess: start.until, lastBrief: dayDirectory }, null, 2)}\n`);
}

// The wife chats' conversation that sorting left out and what the sorting cost, for the brief's report.
function wifeSortingReport() {
  const sorting = wifeSource.sorting ?? {};
  const cost = typeof sorting.costUsd === 'number' ? `, $${sorting.costUsd}` : '';
  return `Wife chats: ${plural(wifeSource.leftOutConversations ?? 0, 'conversation group')} left out (sorting ${sorting.status ?? 'not run'}${cost}).`;
}

function itemLabel(item) {
  if (!item.lineText) return item.short ?? item.bookmarkId;
  const heading = item.heading?.length ? `  [under ${item.heading.join(' > ')}]` : '';
  return `${item.lineText}${heading}${isPlainBullet(item) ? '  [plain bullet: no done or progress]' : ''}`;
}
const noteTextById = new Map(document.chapters.capture.notes.map((note) => [note.id, note.lineText]));
const groupLines = groups.map(({ id, noteIds, suggestion }) => `  ${id}  ${suggestion.action}: ${noteIds.map((noteId) => `${noteId} ${noteTextById.get(noteId)}`).join(' | ')}`);
const itemLines = itemLists(document).flatMap(([listName, items]) => items.map((item) => `  ${item.id}  ${listName}: ${itemLabel(item)}`));
const wifeRequests = document.chapters.wife?.requests ?? [];
const wifeGiftLines = wifeRequests.filter((request) => request.suggestion.gifts?.length > 0).flatMap((request) => [
  `  ${request.id}:`,
  ...request.suggestion.gifts.map((gift) => `    ${gift.url}  [${gift.wishlistIds.join(', ') || 'no list'}]${gift.already.length > 0 ? `  [already on ${gift.already.join(', ')}]` : ''}`),
]);
const regroupedWifeIds = new Set(wife?.regroupedIds ?? []);
const regroupedLines = wifeRequests.filter((request) => regroupedWifeIds.has(request.id)).map((request) => `  ${request.id}  ${request.messageIds.join(', ')}: ${request.short}`);
// A bookmark is judged once it is in the document; a returned item keeps the judgement of the day it came from.
const judgedIds = new Set([...Object.keys(judgement.options ?? {}), ...Object.keys(noteSuggestions), ...Object.keys(judgement.wife ?? {}), ...returnedIds]);
const unjudgedLists = itemLists(document).filter(([listName]) => listName !== 'capture bookmarks')
  .map(([listName, items]) => [listName, items.filter((item) => !judgedIds.has(item.id))])
  .filter(([, items]) => items.length > 0);
const unjudgedItemCount = unjudgedLists.reduce((count, [, items]) => count + items.length, 0);
// What "default" in the judgement accepts: a capture's suggested action, a wife request's action and category, or an
// item's options in order.
function defaultLabel(item) {
  if (item.suggestion?.category) return `${item.suggestion.action}, ${item.suggestion.category}`;
  if (item.suggestion) return item.suggestion.action;
  return (item.options ?? []).map((option) => OPTION_LABELS[option.kind] ?? option.label ?? option.kind).join(', ');
}
const unjudgedItemLines = unjudgedLists.flatMap(([listName, items]) => [`  ${listName}:`, ...items.map((item) => `    ${item.id}  ${itemLabel(item)}  [default: ${defaultLabel(item)}]`)]);
const documentBookmarkIds = new Set(document.chapters.capture.bookmarks.map((bookmark) => bookmark.bookmarkId));
const keptArticleIds = new Set(idsIn(latest?.outcome.keptBookmarks).map(String));
// A judged bookmark the outcome left out (kept or dismissed earlier) is not missing its judgement.
const unjudgedBookmarks = bookmarksToJudge
  .filter((bookmark) => !documentBookmarkIds.has(String(bookmark.id)) && !keptArticleIds.has(String(bookmark.id))
    && !judgement.bookmarks?.[String(bookmark.id)])
  .map((bookmark) => `  ${bookmark.id}  ${bookmark.title}  ${bookmark.url}`);
const validation = validateBrief(documentPath, 'daily');
const destinationLines = destinations.map(({ notePath, headings }) => `  ${notePath}: ${headings.join(' | ') || 'no headings'}`);
const hintedPaths = new Set(document.chapters.health.hints.map((hint) => hint.conditionId));
const episodeLines = episodePaths.map((notePath) => `  ${notePath}${hintedPaths.has(notePath) ? '' : '  [no hint]'}`);
const report = [
  `Wrote ${documentPath}`,
  outcomeReport,
  ...(wifeStatus() === 'read' ? [wifeSortingReport()] : []),
  `Items:\n${itemLines.join('\n') || '  none'}`,
  `Capture groups (one row in the app, its captures in order):\n${groupLines.join('\n') || '  none'}`,
  ...(document.chapters.wife ? [
    `Wife gifts (link [lists] [lists that already hold it]):\n${wifeGiftLines.join('\n') || '  none'}`,
    `Wife requests regrouped by wifeGroups (judge each for its new messages):\n${regroupedLines.join('\n') || '  none'}`,
  ] : []),
  ...(document.chapters.news ? [`News:\n${document.chapters.news.items.map((item) => `  ${item.id}  ${item.kind}: ${item.title} (${item.source})`).join('\n') || '  none'}`] : []),
  `Items without judgement (judge each in daily-brief.judgement.json, or "${ACCEPT_DEFAULT}" to accept the default shown):\n${unjudgedItemLines.join('\n') || '  none'}`,
  `Bookmarks without judgement:\n${unjudgedBookmarks.join('\n') || '  none'}`,
  `Move destinations (note: headings):\n${destinationLines.join('\n') || '  none'}`,
  `Open health episodes (read each note, one hint per path):\n${episodeLines.join('\n') || '  none'}`,
  `Problems:\n${problems.map((problem) => `  ${problem}`).join('\n') || '  none'}`,
  validation.report,
  `Summary: ${plural(unjudgedItemCount, 'item')} and ${plural(unjudgedBookmarks.length, 'bookmark')} without judgement; `
    + `the document is ${validation.valid ? 'valid' : 'not valid'}.`,
].join('\n');
await writeFile(join(dayDirectory, 'daily-brief.log'), `${report}\n`);
console.log(report);
process.exit(validation.valid ? 0 : 2);
