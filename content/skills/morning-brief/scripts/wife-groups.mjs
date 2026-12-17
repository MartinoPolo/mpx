// The wife's messages regrouped into requests other than her fifteen-minute bursts: the judgement's `wifeGroups` split a
// separate ask off a burst or join a later message to the links it refers back to, and wife.mjs keeps the grouping of
// the latest earlier document. A listed group of one chat's messages becomes one request; the unlisted messages of each
// request it took from stay one request.
import { copyFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { briefItemId } from './brief-id.mjs';
import { localDate } from './local-time.mjs';
import { findValues } from './wife-found.mjs';

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const REQUEST_FILES_FOLDER = 'wife';

export const requestFilePath = (requestId, name) => `${REQUEST_FILES_FOLDER}/${requestId}/${name}`;
export const wifeRequestId = (chatId, firstMessageId) => briefItemId('wife', chatId, firstMessageId);

export function uniqueFileName(name, usedNames) {
  let candidate = name;
  for (let number = 2; usedNames.has(candidate.toLowerCase()); number++) {
    candidate = `${basename(name, extname(name))} (${number})${extname(name)}`;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

export const messageKey = (chatId, messageId) => `${chatId}\n${messageId}`;

/**
 * `groups` and `listedGroups` are `{ chatId, messageIds }`. Each listed group takes its messages out of the groups,
 * becoming one group of those present; a group that lost messages keeps the rest. Returns `{ chatId, messageIds,
 * sources, changed }`: `sources` the indexes of the groups its messages came from, `changed` false for a group as it was.
 */
export function regroupMessageIds(groups, listedGroups) {
  const listedIndexByMessage = new Map();
  listedGroups.forEach(({ chatId, messageIds }, listedIndex) => {
    for (const messageId of messageIds) listedIndexByMessage.set(messageKey(chatId, messageId), listedIndex);
  });
  const taken = listedGroups.map(({ chatId }) => ({ chatId, messageIds: [], sources: new Set() }));
  const regrouped = [];
  groups.forEach(({ chatId, messageIds }, groupIndex) => {
    const remainder = [];
    for (const messageId of messageIds) {
      const listedIndex = listedIndexByMessage.get(messageKey(chatId, messageId));
      if (listedIndex === undefined) {
        remainder.push(messageId);
      } else {
        taken[listedIndex].messageIds.push(messageId);
        taken[listedIndex].sources.add(groupIndex);
      }
    }
    if (remainder.length > 0) regrouped.push({ chatId, messageIds: remainder, sources: [groupIndex], changed: remainder.length < messageIds.length });
  });
  for (const { chatId, messageIds, sources } of taken) {
    if (messageIds.length === 0) continue;
    const [onlySource] = sources;
    const changed = sources.size > 1 || messageIds.length < groups[onlySource].messageIds.length;
    regrouped.push({ chatId, messageIds, sources: [...sources], changed });
  }
  return regrouped;
}

/** The wife requests (`id`, `chatId`, `messageIds`) of the latest document before `dayDirectory`'s day that read her chats. */
export async function earlierWifeRequests(dayDirectory) {
  const day = basename(dayDirectory);
  const briefsDirectory = dirname(dayDirectory);
  const earlierDays = (await readdir(briefsDirectory).catch(() => [])).filter((name) => DAY_PATTERN.test(name) && name < day).sort().reverse();
  for (const earlierDay of earlierDays) {
    const document = await readFile(join(briefsDirectory, earlierDay, 'daily-brief.json'), 'utf8')
      .then((content) => JSON.parse(content.replace(/^﻿/, ''))).catch(() => undefined);
    const wife = document?.chapters?.wife;
    if (wife?.status !== 'read' || !Array.isArray(wife.requests)) continue;
    return wife.requests.filter((request) => typeof request?.chatId === 'string' && Array.isArray(request.messageIds));
  }
  return [];
}

// Why a judgement group cannot stand, or the chat whose messages it names. `chatIdsByMessage` maps a message id to the
// chats that hold it.
function listedGroupChat(messageIds, chatIdsByMessage, groupedKeys) {
  if (!Array.isArray(messageIds) || messageIds.length === 0 || !messageIds.every((id) => typeof id === 'string' && id)) {
    return { refusal: 'is not a list of message ids' };
  }
  if (new Set(messageIds).size < messageIds.length) return { refusal: 'names a message twice' };
  const unknownId = messageIds.find((id) => !chatIdsByMessage.has(id));
  if (unknownId !== undefined) return { refusal: `names ${unknownId}, which is not a message of her requests` };
  const chatIds = [...chatIdsByMessage.get(messageIds[0])].filter((chatId) => messageIds.every((id) => chatIdsByMessage.get(id).has(chatId)));
  if (chatIds.length === 0) return { refusal: 'names messages of different chats' };
  if (chatIds.length > 1) return { refusal: 'names messages that several chats hold' };
  const [chatId] = chatIds;
  const regroupedId = messageIds.find((id) => groupedKeys.has(messageKey(chatId, id)));
  if (regroupedId !== undefined) return { refusal: `names ${regroupedId}, which an earlier group holds` };
  return { chatId };
}

async function copyDayFile(dayDirectory, fromPath, toPath) {
  if (fromPath === toPath) return;
  await mkdir(dirname(join(dayDirectory, toPath)), { recursive: true });
  await copyFile(join(dayDirectory, fromPath), join(dayDirectory, toPath));
}

// One request of `entries` (`{ message, request, order }`, a message of her source request, that request and the
// message's place in the source), its files and a 3D model's cover copied into the new request's folder. Messages of one
// time keep the source's order, as wife.mjs orders them, so both find the same first message and request id.
async function requestOfMessages(chatId, entries, dayDirectory, problems) {
  const ordered = [...entries].sort((left, right) => Date.parse(left.message.sentAt) - Date.parse(right.message.sentAt) || left.order - right.order);
  const messages = ordered.map(({ message }) => message);
  const id = wifeRequestId(chatId, messages[0].id);
  const requestText = messages.map((message) => message.text).filter(Boolean).join('\n');
  const links = [...new Set(messages.flatMap((message) => message.links ?? []))];
  const usedNames = new Set();
  const files = [];
  for (const { message, request } of ordered) {
    for (const fileName of message.files ?? []) {
      const sourceFile = request.files.find((file) => file.name === fileName);
      if (!sourceFile) continue;
      const name = uniqueFileName(fileName, usedNames);
      const path = requestFilePath(id, name);
      try {
        await copyDayFile(dayDirectory, sourceFile.path, path);
        files.push({ ...sourceFile, name, path });
      } catch (error) {
        problems.push(`Regrouped request ${id}: the file ${sourceFile.path} was not copied: ${error.message}`);
      }
    }
  }
  const modelRequest = ordered.map(({ request }) => request).find((request) => request.model && links.includes(request.model.url));
  let model = modelRequest ? { ...modelRequest.model } : null;
  if (model?.image) {
    const path = requestFilePath(id, uniqueFileName(basename(model.image), usedNames));
    try {
      await copyDayFile(dayDirectory, model.image, path);
      model.image = path;
    } catch (error) {
      problems.push(`Regrouped request ${id}: the cover ${model.image} was not copied: ${error.message}`);
      model = { ...model, image: null };
    }
  }
  return {
    id,
    chatId,
    messageIds: messages.map((message) => message.id),
    network: ordered[0].request.network,
    sentAt: messages[0].sentAt,
    text: requestText,
    links,
    files,
    model,
    found: findValues(requestText, localDate(new Date(messages[0].sentAt))),
    messages,
  };
}

/**
 * Her source `requests` regrouped by the judgement's `wifeGroups` (lists of message ids of one chat), the files of a
 * regrouped request copied under `dayDirectory`. Returns `{ requests, regroupedIds, problems }`: the requests by the time
 * she sent them, the ids of those whose messages changed, and each group refused, which changes nothing.
 */
export async function regroupRequests({ requests, wifeGroups, dayDirectory }) {
  const problems = [];
  if (wifeGroups === undefined) return { requests, regroupedIds: [], problems };
  if (!Array.isArray(wifeGroups)) return { requests, regroupedIds: [], problems: ['The judgement\'s wifeGroups are not a list; no request regrouped.'] };
  const entriesByKey = new Map();
  const chatIdsByMessage = new Map();
  for (const request of requests) {
    for (const message of Array.isArray(request.messages) ? request.messages : []) {
      entriesByKey.set(messageKey(request.chatId, message.id), { message, request, order: entriesByKey.size });
      chatIdsByMessage.set(message.id, (chatIdsByMessage.get(message.id) ?? new Set()).add(request.chatId));
    }
  }
  const groupedKeys = new Set();
  const listedGroups = [];
  for (const messageIds of wifeGroups) {
    const { refusal, chatId } = listedGroupChat(messageIds, chatIdsByMessage, groupedKeys);
    if (refusal) {
      problems.push(`A wife group ${refusal}; it is ignored. (${JSON.stringify(messageIds)})`);
      continue;
    }
    for (const id of messageIds) groupedKeys.add(messageKey(chatId, id));
    listedGroups.push({ chatId, messageIds });
  }
  const regrouped = regroupMessageIds(requests.map((request) => ({ chatId: request.chatId, messageIds: request.messageIds })), listedGroups);
  const changedGroups = regrouped.filter(({ changed }) => changed);
  // A group with a message of unknown data cannot be rebuilt, so the requests it took from stay whole, and so does every
  // request another group shares a source with, so no message lands in two requests.
  const wholeSources = new Set(changedGroups.filter(({ chatId, messageIds }) => messageIds.some((messageId) => !entriesByKey.has(messageKey(chatId, messageId))))
    .flatMap(({ sources }) => sources));
  let sizeBefore;
  do {
    sizeBefore = wholeSources.size;
    for (const { sources } of changedGroups) {
      if (sources.some((index) => wholeSources.has(index))) for (const index of sources) wholeSources.add(index);
    }
  } while (wholeSources.size > sizeBefore);
  if (wholeSources.size > 0) {
    const wholeIds = [...wholeSources].sort((left, right) => left - right).map((index) => requests[index].id);
    problems.push(`The messages of ${wholeIds.join(', ')} are not all known; regrouping left them as they were.`);
  }
  const regroupedRequests = [...wholeSources].map((index) => requests[index]);
  const regroupedIds = [];
  for (const { chatId, messageIds, sources, changed } of regrouped) {
    if (!changed) {
      regroupedRequests.push(requests[sources[0]]);
      continue;
    }
    if (sources.some((index) => wholeSources.has(index))) continue;
    const entries = messageIds.map((messageId) => entriesByKey.get(messageKey(chatId, messageId)));
    const request = await requestOfMessages(chatId, entries, dayDirectory, problems);
    regroupedRequests.push(request);
    regroupedIds.push(request.id);
  }
  const uniqueRequests = [...new Map(regroupedRequests.map((request) => [request.id, request])).values()];
  uniqueRequests.sort((left, right) => Date.parse(left.sentAt) - Date.parse(right.sentAt));
  return { requests: uniqueRequests, regroupedIds, problems };
}
