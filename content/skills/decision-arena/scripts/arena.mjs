#!/usr/bin/env node
// A Decision Arena's files for the agent. The Alfred Control Center owns the arena contract and its validator, run from
// its checkout at $MPX_PROJECTS/alfred-control-center; this script builds arena.json from a compact description and
// leaves every contract rule to that validator.
//
//   write <arena folder> [description.json]
//       the description from the file, or from standard input without one; creates arena.json at revision 1 or
//       updates the existing one with the next revision, validates it, and keeps the previous file when invalid
//   responses <arena folder>
//       the owner's current answers from responses.json, with option labels and note ids
//   recycle <arena folder> --item <id> --path <file> --size <bytes> --modified <ISO time> --sha256 <hex>
//       moves an item's own file to the Recycle Bin when it is still marked for deletion and its size, modification
//       time and SHA-256 are unchanged since the owner authorized deleting it
//
// Exit code 0 on success, 2 on wrong usage, 1 on failure with the reason on standard error.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = [
  'Usage: arena.mjs write <arena folder> [description.json]',
  '       arena.mjs responses <arena folder>',
  '       arena.mjs recycle <arena folder> --item <id> --path <file> --size <bytes> --modified <ISO time> --sha256 <hex>',
].join('\n');
const USAGE_EXIT_CODE = 2;
const FAILURE_EXIT_CODE = 1;

const ARENA_FILE_NAME = 'arena.json';
const RESPONSES_FILE_NAME = 'responses.json';
const APP_FOLDER_NAME = 'alfred-control-center';
const VALIDATOR_TIMEOUT_MILLISECONDS = 120_000;
const RECYCLE_TIMEOUT_MILLISECONDS = 60_000;
const SLUG_LENGTH_LIMIT = 60;
const ARENA_LEVEL_ITEM_ID = '';

const DESCRIPTION_FIELDS = ['title', 'kind', 'context', 'instructions', 'items', 'replies', 'remove'];
const ARENA_FIELD_ORDER = ['revision', 'title', 'kind', 'context', 'instructions', 'items', 'replies'];
const ITEM_FIELD_ORDER = ['id', 'title', 'detail', 'media', 'options', 'recommendation', 'requiredNote', 'replies'];

class UsageError extends Error {}

const readJson = (file) => {
  const text = readFileSync(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not JSON: ${error.message}`);
  }
};

const readJsonIfPresent = (file) => (existsSync(file) ? readJson(file) : null);

function slugOf(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, SLUG_LENGTH_LIMIT)
    .replace(/^-+|-+$/g, '');
}

function claimUniqueId(base, takenIds) {
  let id = base;
  for (let suffix = 2; takenIds.has(id); suffix++) id = `${base}-${suffix}`;
  takenIds.add(id);
  return id;
}

// Fields in the contract's order, without the ones set to null (null removes an optional field) or left empty.
function ordered(fields, order) {
  const result = {};
  for (const key of [...order, ...Object.keys(fields).filter((key) => !order.includes(key))]) {
    const value = fields[key];
    if (value === null || value === undefined || (Array.isArray(value) && value.length === 0 && key === 'replies')) continue;
    result[key] = value;
  }
  return result;
}

function optionOf(option, index) {
  const described = typeof option === 'string' ? { label: option } : option;
  return { id: described?.id ?? (slugOf(described?.label) || `option-${index + 1}`), ...described };
}

// A recommendation may name its option by id or by label.
function recommendationOf(recommendation, options) {
  if (recommendation === null || typeof recommendation !== 'object') return recommendation;
  const named = String(recommendation.option ?? '');
  const option = options.find((candidate) => candidate.id === named) ?? options.find((candidate) => String(candidate.label).toLowerCase() === named.toLowerCase());
  return { ...recommendation, option: option?.id ?? recommendation.option };
}

function itemOf(described, existing) {
  const merged = { ...existing, ...described };
  if (described.options !== undefined) merged.options = Array.isArray(described.options) ? described.options.map(optionOf) : described.options;
  merged.options ??= [];
  if (merged.recommendation !== undefined) merged.recommendation = recommendationOf(merged.recommendation, Array.isArray(merged.options) ? merged.options : []);
  merged.replies = [...(existing?.replies ?? []), ...(described.replies ?? [])];
  return ordered(merged, ITEM_FIELD_ORDER);
}

// The item a note belongs to in responses.json, ARENA_LEVEL_ITEM_ID for a note on the whole arena.
function noteOwnerOf(noteId, responses) {
  if (responses === null) throw new Error(`No ${RESPONSES_FILE_NAME} yet to find note ${noteId} in: give the reply's "item", or "" for the whole arena.`);
  const owners = [
    ...((responses.notes ?? []).some((note) => note.id === noteId) ? [ARENA_LEVEL_ITEM_ID] : []),
    ...(responses.items ?? []).filter((item) => (item.notes ?? []).some((note) => note.id === noteId)).map((item) => item.id),
  ];
  if (owners.length === 0) throw new Error(`No note ${noteId} in ${RESPONSES_FILE_NAME}.`);
  if (owners.length > 1) throw new Error(`Note ${noteId} is on several items (${owners.join(', ')}): give the reply's "item".`);
  return owners[0];
}

function nextArena(existing, description, responses) {
  if (description === null || typeof description !== 'object' || Array.isArray(description)) throw new Error('The description must be a JSON object.');
  const unknownFields = Object.keys(description).filter((key) => !DESCRIPTION_FIELDS.includes(key));
  if (unknownFields.length > 0) throw new Error(`Unknown description fields ${unknownFields.join(', ')}; it takes ${DESCRIPTION_FIELDS.join(', ')}.`);
  if (existing !== null && !Number.isInteger(existing.revision)) throw new Error('The existing arena.json has no whole-number revision.');

  const existingItems = existing?.items ?? [];
  const removedIds = new Set(description.remove ?? []);
  for (const id of removedIds) {
    if (!existingItems.some((item) => item.id === id)) throw new Error(`No item ${id} to remove.`);
    if ((description.items ?? []).some((item) => item.id === id)) throw new Error(`The description both removes and describes item ${id}.`);
  }
  // An answered item stays in responses.json after its removal, so its id is never given to a new item.
  const takenIds = new Set([...existingItems, ...(responses?.items ?? [])].map((item) => item.id));
  const items = existingItems.filter((item) => !removedIds.has(item.id));
  for (const described of description.items ?? []) {
    const index = described.id === undefined ? -1 : items.findIndex((item) => item.id === described.id);
    if (index !== -1) {
      items[index] = itemOf(described, items[index]);
      continue;
    }
    const id = described.id ?? claimUniqueId(slugOf(described.title) || `item-${items.length + 1}`, takenIds);
    takenIds.add(id);
    items.push(itemOf({ ...described, id }, undefined));
  }

  const arenaReplies = [...(existing?.replies ?? [])];
  for (const reply of description.replies ?? []) {
    const ownerId = reply.item ?? noteOwnerOf(reply.to, responses);
    const contractReply = { to: reply.to, text: reply.text };
    if (ownerId === ARENA_LEVEL_ITEM_ID) {
      arenaReplies.push(contractReply);
      continue;
    }
    const index = items.findIndex((item) => item.id === ownerId);
    if (index === -1) throw new Error(`Note ${reply.to} is on item ${ownerId}, which the arena no longer lists: reply on the whole arena with "item": "".`);
    items[index] = { ...items[index], replies: [...(items[index].replies ?? []), contractReply] };
  }

  const fields = Object.fromEntries(Object.entries(description).filter(([key]) => ARENA_FIELD_ORDER.includes(key)));
  return ordered({ ...existing, ...fields, revision: (existing?.revision ?? 0) + 1, items, replies: arenaReplies }, ARENA_FIELD_ORDER);
}

function appFolder() {
  if (!process.env.MPX_PROJECTS) throw new Error(`MPX_PROJECTS is not set; the arena validator lives in its ${APP_FOLDER_NAME} checkout.`);
  const folder = path.join(process.env.MPX_PROJECTS, APP_FOLDER_NAME);
  if (!existsSync(path.join(folder, 'package.json'))) throw new Error(`No Alfred Control Center checkout at ${folder}; it owns the arena contract and its validator.`);
  return folder;
}

function validate(folder, arenaFile) {
  // Run from the app's folder: corepack picks the pnpm version of the working directory's package.json.
  const run = spawnSync(`pnpm --silent --dir "${folder}" run arena:validate "${arenaFile}"`, { cwd: folder, shell: true, encoding: 'utf8', timeout: VALIDATOR_TIMEOUT_MILLISECONDS, windowsHide: true });
  if (run.error?.code === 'ETIMEDOUT') return { valid: false, report: `pnpm arena:validate timed out after ${VALIDATOR_TIMEOUT_MILLISECONDS / 1000} s` };
  // pnpm echoes each script it runs with a leading '$' or '>'; the validator's own lines are the ones worth reading.
  const linesOf = (text) => (text ?? '').split(/\r?\n/).filter((line) => line.trim() !== '' && !/^[$>] /.test(line));
  if (run.status === 0) return { valid: true, report: linesOf(run.stdout).at(-1) ?? 'Valid.' };
  // The validator reports on standard output; pnpm adds its own failure lines on standard error.
  const report = linesOf(run.stdout).join('\n') || linesOf(run.stderr).join('\n') || run.error?.message || `pnpm arena:validate failed with exit code ${run.status}`;
  return { valid: false, report };
}

function replaceFile(file, text) {
  const temporaryFile = `${file}.${process.pid}.tmp`;
  writeFileSync(temporaryFile, text);
  renameSync(temporaryFile, file);
}

function hitlLinkOf(title, arenaFile) {
  const target = arenaFile.replaceAll('\\', '/');
  return `🗳️ [Decision Arena: ${String(title).replace(/[[\]]/g, '')}](${/[\s()<>]/.test(target) ? `<${target}>` : target})`;
}

function readDescription(descriptionFile) {
  const text = readFileSync(descriptionFile ?? 0, 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`The description is not JSON: ${error.message}`);
  }
}

function write(commandArguments) {
  const [folder, descriptionFile, ...rest] = commandArguments;
  if (folder === undefined || rest.length > 0) throw new UsageError();
  const app = appFolder();
  const arenaFolder = path.resolve(folder);
  const arenaFile = path.join(arenaFolder, ARENA_FILE_NAME);
  const previousText = existsSync(arenaFile) ? readFileSync(arenaFile, 'utf8') : null;
  const existing = previousText === null ? null : readJson(arenaFile);
  const arena = nextArena(existing, readDescription(descriptionFile), readJsonIfPresent(path.join(arenaFolder, RESPONSES_FILE_NAME)));
  mkdirSync(arenaFolder, { recursive: true });
  replaceFile(arenaFile, `${JSON.stringify(arena, null, 2)}\n`);
  const validation = validate(app, arenaFile);
  if (!validation.valid) {
    if (previousText === null) rmSync(arenaFile, { force: true });
    else replaceFile(arenaFile, previousText);
    throw new Error(`${validation.report}\n${previousText === null ? 'Wrote nothing' : `Kept revision ${existing.revision}`}; fix the description and run again.`);
  }
  console.log(validation.report);
  console.log(`Arena: ${arenaFile}`);
  console.log(`HITL link: ${hitlLinkOf(arena.title, arenaFile)}`);
}

function noteLine(note) {
  return `  ${note.kind} ${note.id}${note.needsReply ? ', needs reply' : ''}: ${note.text}`;
}

function showResponses(commandArguments) {
  const [folder, ...rest] = commandArguments;
  if (folder === undefined || rest.length > 0) throw new UsageError();
  const arenaFolder = path.resolve(folder);
  const responsesFile = path.join(arenaFolder, RESPONSES_FILE_NAME);
  const responses = readJsonIfPresent(responsesFile);
  if (responses === null) {
    console.log(`No answers saved yet: ${responsesFile} does not exist.`);
    return;
  }
  const arena = readJson(path.join(arenaFolder, ARENA_FILE_NAME));
  console.log(`${responsesFile}: answers to revision ${responses.revision} of ${arena.revision}, saved ${responses.savedAt}.`);
  for (const response of responses.items ?? []) {
    const item = (arena.items ?? []).find((candidate) => candidate.id === response.id);
    const choice = response.choice === null ? 'no answer' : (item?.options ?? []).find((option) => option.id === response.choice)?.label ?? response.choice;
    const marks = [response.state, response.favourite && 'favourite', response.markedForDeletion && 'marked for deletion, not authorized', response.removedByAgent && 'removed by agent'].filter(Boolean);
    console.log(`- ${response.id} ${item?.title ?? ''}: ${choice} (${marks.join(', ')})`);
    for (const note of response.notes ?? []) console.log(noteLine(note));
  }
  if ((responses.notes ?? []).length > 0) {
    console.log('- The whole arena');
    for (const note of responses.notes) console.log(noteLine(note));
  }
}

function resolveMediaPath(arenaFolder, media) {
  if (/^file:/i.test(media)) return fileURLToPath(media);
  const gitBashDrive = /^\/([a-z])\/(.*)$/i.exec(media);
  if (gitBashDrive) return path.win32.join(`${gitBashDrive[1]}:\\`, gitBashDrive[2]);
  return path.resolve(arenaFolder, media);
}

const samePath = (first, second) => (process.platform === 'win32' ? path.resolve(first).toLowerCase() === path.resolve(second).toLowerCase() : path.resolve(first) === path.resolve(second));

async function sha256Of(filePath) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

async function recycle(commandArguments) {
  const { positionals, values } = parseArgs({
    args: commandArguments,
    allowPositionals: true,
    options: { item: { type: 'string' }, path: { type: 'string' }, size: { type: 'string' }, modified: { type: 'string' }, sha256: { type: 'string' } },
  });
  if (positionals.length !== 1 || [values.item, values.path, values.size, values.modified, values.sha256].includes(undefined)) throw new UsageError();
  const arenaFolder = path.resolve(positionals[0]);
  const arena = readJson(path.join(arenaFolder, ARENA_FILE_NAME));
  const item = (arena.items ?? []).find((candidate) => candidate.id === values.item);
  if (item === undefined) throw new Error(`The arena lists no item ${values.item}.`);
  const filePath = path.resolve(values.path);
  if (typeof item.media !== 'string' || !samePath(resolveMediaPath(arenaFolder, item.media), filePath)) {
    throw new Error(`${filePath} is not item ${item.id}'s own file; only that file can be deleted.`);
  }
  const response = (readJsonIfPresent(path.join(arenaFolder, RESPONSES_FILE_NAME))?.items ?? []).find((candidate) => candidate.id === item.id);
  if (response?.markedForDeletion !== true) throw new Error(`Item ${item.id} is not marked for deletion in ${RESPONSES_FILE_NAME} now; nothing deleted.`);
  const stats = statSync(filePath, { throwIfNoEntry: false });
  if (!stats?.isFile()) throw new Error(`${filePath} is no longer a file; nothing deleted.`);
  const modified = stats.mtime.toISOString();
  if (String(stats.size) !== values.size || modified !== values.modified) {
    throw new Error(`${filePath} changed since the owner authorized deleting it (now ${stats.size} bytes, modified ${modified}); nothing deleted.`);
  }
  const sha256 = await sha256Of(filePath);
  if (sha256 !== values.sha256.toLowerCase()) {
    throw new Error(`${filePath} changed since the owner authorized deleting it (now SHA-256 ${sha256}); nothing deleted.`);
  }
  if (process.platform !== 'win32') throw new Error('Moving to the Recycle Bin needs Windows; nothing deleted.');
  const move = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:ARENA_RECYCLE_PATH, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
    ],
    { env: { ...process.env, ARENA_RECYCLE_PATH: filePath }, encoding: 'utf8', timeout: RECYCLE_TIMEOUT_MILLISECONDS, windowsHide: true },
  );
  if (move.status !== 0 || existsSync(filePath)) throw new Error(`Could not move ${filePath} to the Recycle Bin: ${(move.stderr ?? '').trim() || move.error?.message || `exit code ${move.status}`}`);
  console.log(`Moved to the Recycle Bin: ${filePath}`);
}

const COMMANDS = { write, responses: showResponses, recycle };

async function main(commandArguments) {
  const [commandName, ...rest] = commandArguments;
  const command = COMMANDS[commandName];
  try {
    if (command === undefined) throw new UsageError();
    await command(rest);
    return 0;
  } catch (error) {
    if (error instanceof UsageError || error?.code?.startsWith?.('ERR_PARSE_ARGS')) {
      console.error(USAGE);
      return USAGE_EXIT_CODE;
    }
    console.error(error instanceof Error ? error.message : String(error));
    return FAILURE_EXIT_CODE;
  }
}

process.exitCode = await main(process.argv.slice(2));
