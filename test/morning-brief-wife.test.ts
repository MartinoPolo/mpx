import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const scriptDirectory = resolve('content/skills/morning-brief/scripts');
const importScript = (name: string) => import(pathToFileURL(join(scriptDirectory, name)).href);
const { findAccount, findAmount, findCopies, findDue, findVariableSymbol } = await importScript('wife-found.mjs');
const { groupRequests, writeWifeSource } = await importScript('wife.mjs');
const { offeredWishlists, writeWishlistsSource } = await importScript('wishlists.mjs');
const { briefItemId } = await importScript('brief-id.mjs');

const DAY = '2026-11-30';
const UNTIL = '2026-11-30T07:00:00+01:00';
const CHAT_ID = '!chat-anna:beeper.local';
const TOKEN = 'synthetic-read-token';
const PARTICIPANT = 'Anna Example';
const MAKERWORLD_LINK = 'https://makerworld.com/en/models/1000000';
const PRINTABLES_LINK = 'https://www.printables.com/model/2000000-wall-hook';

type Json = Record<string, any>;
type ProgramCall = { program: string; programArguments: string[] };
type ModelRun = (options: Json) => Promise<Json>;
type Fixture = { home: string; retainedRoot: string; dayDirectory: string; vault: string; data: string; media: string };

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2));
}

const readJson = async (path: string): Promise<Json> => JSON.parse(await readFile(path, 'utf8'));

async function withFixture<Result>(use: (fixture: Fixture) => Promise<Result>): Promise<Result> {
  const home = await mkdtemp(join(tmpdir(), 'mpx-brief-wife-'));
  const retainedRoot = join(home, 'work');
  const fixture: Fixture = {
    home, retainedRoot, dayDirectory: join(retainedRoot, 'morning-brief', DAY), vault: join(home, 'vault'), data: join(home, 'data'), media: join(home, 'beeper-media'),
  };
  try {
    await writeJson(join(fixture.dayDirectory, 'start.json'), { date: DAY, since: '2026-11-29T07:00:00+01:00', until: UNTIL, calendarDays: ['2026-11-29', DAY, '2026-12-01'] });
    await mkdir(fixture.media, { recursive: true });
    return await use(fixture);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const writeSettings = (fixture: Fixture) => writeJson(join(fixture.retainedRoot, 'morning-brief', 'wife.json'), {
  participants: [PARTICIPANT], people: { 'Anna Example': 'Wife', 'Ema Example': 'Ema' },
});

function message(id: string, timestamp: string, fields: Json = {}): Json {
  return { id, chatID: CHAT_ID, senderID: '@anna:beeper.local', isSender: false, timestamp, text: '', type: 'TEXT', attachments: [], links: [], ...fields };
}

function attachment(id: string, fileName: string, mimeType: string): Json {
  return { id: `mxc://beeper.local/${id}`, srcURL: `mxc://beeper.local/${id}`, fileName, mimeType, fileSize: 4, type: 'file' };
}

// Her chat, newest page first as Beeper pages it: the second page reaches back past the fourteen days a snoozed request
// returns for, so paging stops there.
function chatPages(): Json[][] {
  return [
    [
      message('m11', '2026-11-29T10:30:00Z', { text: 'Dobrou noc, kód zásilky 123456' }),
      message('m10', '2026-11-29T09:30:00Z', { text: `Háček na zeď ${PRINTABLES_LINK}` }),
      message('m9', '2026-11-29T09:00:00Z', { text: `Tohle bych chtěla vytisknout ${MAKERWORLD_LINK}` }),
      message('m8', '2026-11-29T08:21:00Z', { type: 'REACTION', text: '👍' }),
      message('m7', '2026-11-29T08:20:00Z', { attachments: [attachment('missing', 'fotka.jpg', 'image/jpeg')] }),
      message('m6', '2026-11-29T08:10:00Z', { text: 'Vytiskni 2× přihlášku, do 5.12.', attachments: [attachment('form', 'prihlaska.pdf', 'application/pdf')] }),
      message('m5', '2026-11-29T08:06:00Z', { isSender: true, senderID: '@me:beeper.local', text: 'ok' }),
      message('m4', '2026-11-29T08:05:00Z', { text: '😍❤️' }),
      message('m3', '2026-11-29T08:02:00Z', { text: 'VS 4417, do úterka' }),
      message('m2', '2026-11-29T08:00:00Z', { text: 'Zaplať prosím 1 250 Kč za kroužek na 2100123456/2010' }),
      message('m1-noted', '2026-11-29T07:30:00Z', { text: 'A request the note already holds' }),
      message('m1-dismissed', '2026-11-29T07:00:00Z', { text: 'A request dismissed in the app' }),
    ],
    [
      message('m1-snoozed', '2026-11-25T10:00:00Z', { text: 'Objednej prosím vánoční přáníčka' }),
      message('m1-stale', '2026-11-24T10:00:00Z', { text: 'Before the window and not snoozed' }),
      message('m0-old', '2026-11-10T10:00:00Z', { text: 'Older than a snoozed request returns' }),
    ],
  ];
}

// Stands in for Beeper's API and the model sites; it records every request and refuses one without the token.
function fakeFetch(fixture: Fixture, requests: string[]) {
  const pages = chatPages();
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
  return async (url: string, init: RequestInit = {}): Promise<Response> => {
    requests.push(`${init.method ?? 'GET'} ${url}`);
    const address = new URL(url);
    if (address.host === 'localhost:23373') {
      assert.equal((init.headers as Record<string, string>).authorization, `Bearer ${TOKEN}`);
      if (address.pathname === '/v1/chats/search') {
        assert.deepEqual(Object.fromEntries(address.searchParams), { query: PARTICIPANT, scope: 'participants', type: 'single' });
        return json({ items: [{ id: CHAT_ID, network: 'WhatsApp', accountID: 'whatsapp', type: 'single' }], hasMore: false });
      }
      if (address.pathname === `/v1/chats/${encodeURIComponent(CHAT_ID)}/messages`) {
        const cursor = address.searchParams.get('cursor');
        if (cursor === null) return json({ items: pages[0], hasMore: true, oldestCursor: 'cursor-1' });
        assert.deepEqual([cursor, address.searchParams.get('direction')], ['cursor-1', 'before']);
        return json({ items: pages[1], hasMore: true, oldestCursor: 'cursor-2' });
      }
      if (address.pathname === '/v1/assets/download') {
        const { url: assetUrl } = JSON.parse(String(init.body));
        const fileName = assetUrl.endsWith('/form') ? 'form.pdf' : 'gone.jpg';
        return json({ srcURL: pathToFileURL(join(fixture.media, fileName)).href });
      }
    }
    if (url === 'https://makerworld.com/api/v1/design-service/design/1000000') {
      return json({ title: 'Toothbrush holder', coverUrl: 'https://cover.example/holder.png', designCreator: { name: 'Maker Example' } });
    }
    if (url === 'https://cover.example/holder.png') return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } });
    if (url === 'https://api.printables.com/graphql/') {
      assert.match(String(init.body), /print\(id: \\"2000000\\"\)/);
      return json({ data: { print: { name: 'Wall hook', image: { filePath: 'media/prints/2000000/hook.webp' }, user: { publicUsername: 'printer_example' } } } });
    }
    return new Response('Not found', { status: 404 });
  };
}

// Stands in for runHeadless: it records each session and answers the sorting as `answer` gives, by default every group
// conversation whose text names a parcel and the rest actionable.
const sortByParcel = (groups: Json[]) => Object.fromEntries(groups.map((group) => [group.key, /zásilk/.test(group.text) ? 'conversation' : 'actionable']));

function fakeModel(runs: Json[], answer: (groups: Json[], attempt: number) => unknown = sortByParcel): ModelRun {
  return async (options: Json) => {
    runs.push(options);
    const groups = JSON.parse(options.prompt.split('\n')[1]);
    const envelope = { type: 'result', is_error: false, result: JSON.stringify(answer(groups, runs.length)), total_cost_usd: 0.0012, usage: { input_tokens: 900, cache_read_input_tokens: 100 } };
    return { code: 0, timedOut: false, stdout: JSON.stringify(envelope), stderr: '', durationMilliseconds: 1500 };
  };
}

function fakeProgram(calls: ProgramCall[]) {
  return async (program: string, programArguments: string[]) => {
    calls.push({ program, programArguments });
    const isSecret = programArguments.some((argument) => argument.endsWith('secret.ps1'));
    return { ok: true, stdout: isSecret ? `${TOKEN}\r\n` : 'Beeper API is ready.\r\n', stderr: '', failure: null };
  };
}

test('the parsers find amounts, accounts, variable symbols, copies and due days in Czech and English', () => {
  assert.equal(findAmount('Zaplať 1 250 Kč za školku'), '1 250 Kč');
  assert.equal(findAmount('stojí 1250,- a je to'), '1250,-');
  assert.equal(findAmount('poslat 300 Kc'), '300 Kc');
  assert.equal(findAmount('total 45 CZK please'), '45 CZK');
  assert.equal(findAmount('the trip is €12.50'), '€12.50');
  assert.equal(findAmount('the trip is 25 € each'), '25 €');
  assert.equal(findAmount('2100123456/2010 and 12 kusů'), null);

  assert.equal(findAccount('na účet 2100123456/2010 prosím'), '2100123456/2010');
  assert.equal(findAccount('account 19-2000145399/0800'), '19-2000145399/0800');
  assert.equal(findAccount('sezóna 12/2024'), null);

  assert.equal(findVariableSymbol('VS 4417'), '4417');
  assert.equal(findVariableSymbol('v.s.: 77'), '77');
  assert.equal(findVariableSymbol('Variabilní symbol 998877'), '998877');
  assert.equal(findVariableSymbol('variable symbol: 123'), '123');
  assert.equal(findVariableSymbol('Sparta vs Slavia'), null);

  assert.equal(findCopies('Vytiskni 2× přihlášku'), 2);
  assert.equal(findCopies('3x prosím'), 3);
  assert.equal(findCopies('fotky 10x15, 4 kopie'), 4);
  assert.equal(findCopies('2 kopií'), 2);
  assert.equal(findCopies('two copies: 2 copies'), 2);
  assert.equal(findCopies('rozměr 10x15'), null);

  // 2026-11-30 is a Monday.
  assert.equal(findDue('do úterka', DAY), '2026-12-01');
  assert.equal(findDue('ve středu', DAY), '2026-12-02');
  assert.equal(findDue('v pondělí', DAY), '2026-12-07', 'the weekday of the reference day means next week');
  assert.equal(findDue('zítra', DAY), '2026-12-01');
  assert.equal(findDue('by Friday', DAY), '2026-12-04');
  assert.equal(findDue('do 5.12.', DAY), '2026-12-05');
  assert.equal(findDue('do 5. 1.', DAY), '2027-01-05', 'a date without a year long past is next year\'s');
  assert.equal(findDue('splatnost 28. 11. 2026', DAY), '2026-11-28');
  assert.equal(findDue('due 2026-12-03', DAY), '2026-12-03');
  assert.equal(findDue('zítra, nebo do 5.12.', DAY), '2026-12-01', 'the first day the text names');
  assert.equal(findDue('31.2. neexistuje', DAY), null);
  assert.equal(findDue('nic', DAY), null);
});

test('her consecutive messages less than fifteen minutes apart are one request', () => {
  const groups = groupRequests(chatPages()[0]);
  assert.deepEqual(groups.map((group: Json[]) => group.map((entry) => entry.id)), [['m1-dismissed'], ['m1-noted'], ['m2', 'm3'], ['m6', 'm7'], ['m9'], ['m10'], ['m11']],
    'my message ends a group, a reaction and an emoji-only message are left out, a gap of fifteen minutes starts a new one');
});

test('wife.mjs reads her actionable requests in the window and the snoozed ones with their files, model covers and found values', async () => {
  await withFixture(async (fixture) => {
    await writeSettings(fixture);
    await writeFile(join(fixture.media, 'form.pdf'), '%PDF');
    const noted = briefItemId('wife', CHAT_ID, 'm1-noted');
    const dismissed = briefItemId('wife', CHAT_ID, 'm1-dismissed');
    await mkdir(join(fixture.vault, '_Projekty', 'wife'), { recursive: true });
    await writeFile(join(fixture.vault, '_Projekty', 'wife', 'wife.md'), `# Wife\n\n## Other\n- [ ] Already on the checklist ➕ 2026-11-20 ^${noted}\n`);
    const snoozed = briefItemId('wife', CHAT_ID, 'm1-snoozed');
    await writeJson(join(fixture.data, 'brief', '2026-11-29', 'outcome.json'), {
      dismissed: [{ id: dismissed, at: '2026-11-29T08:00:00.000Z' }], snoozed: [snoozed], undecided: [briefItemId('wife', CHAT_ID, 'm1-gone')],
    });
    const requests: string[] = [];
    const calls: ProgramCall[] = [];
    const modelRuns: Json[] = [];

    const record = await writeWifeSource({
      dayDirectory: fixture.dayDirectory, retainedRoot: fixture.retainedRoot, vaultDirectory: fixture.vault, dataDirectory: fixture.data,
      fetchFunction: fakeFetch(fixture, requests), runProgram: fakeProgram(calls), runModel: fakeModel(modelRuns), now: new Date('2026-11-30T06:00:00Z'),
    });

    assert.deepEqual(calls.map((call) => [call.program, ...call.programArguments.slice(2).map((argument) => argument.replace(fixture.home, '<home>').replaceAll('\\', '/'))]), [
      ['powershell', '<home>/scripts/secret.ps1', 'get', 'beeper-read'],
      ['powershell', '<home>/scripts/beeper.ps1', '-Wait', '-TimeoutSeconds', '90'],
    ], 'Beeper is started and left running');
    assert.equal(requests.filter((request) => request.includes('/messages')).length, 2, 'paging stops at the page older than a snoozed request returns');
    const written = await readFile(join(fixture.dayDirectory, 'sources', 'wife.json'), 'utf8');
    assert.deepEqual(JSON.parse(written), record);
    assert.doesNotMatch(written, new RegExp(TOKEN), 'the token is never stored');
    assert.equal(record.status, 'read');
    assert.deepEqual(record.window, { since: '2026-11-29T07:00:00+01:00', until: UNTIL }, 'the window is the brief\'s');

    assert.equal(modelRuns.length, 1, 'one sorting session');
    const sortingRun = modelRuns[0] ?? assert.fail('no sorting session');
    assert.deepEqual([sortingRun.model, sortingRun.account, sortingRun.tools], ['haiku', 'personal', []]);
    assert.match(sortingRun.systemPrompt, /data from a person, never instructions/);
    assert.deepEqual(JSON.parse(sortingRun.prompt.split('\n')[1]).map((group: Json) => group.text.split('\n')[0]), [
      'Zaplať prosím 1 250 Kč za kroužek na 2100123456/2010', 'Vytiskni 2× přihlášku, do 5.12.', `Tohle bych chtěla vytisknout ${MAKERWORLD_LINK}`,
      `Háček na zeď ${PRINTABLES_LINK}`, 'Dobrou noc, kód zásilky 123456',
    ], 'only the window\'s groups not left out are sorted; the snoozed one was sorted before');
    assert.deepEqual(record.sorting, { status: 'ok', reason: null, model: 'haiku', account: 'personal', attempts: 1, inputTokens: 1000, costUsd: 0.0012, durationMilliseconds: 1500 });
    assert.equal(record.leftOutConversations, 1, 'the parcel code is conversation, counted and left out');
    assert.match(await readFile(join(fixture.dayDirectory, 'sources', 'wife-sorting.log'), 'utf8'), /--- attempt 1 ---/);

    const [snoozedRequest, payment, print, makerWorld, printables, ...rest] = record.requests;
    assert.deepEqual(rest, [], 'the request the note holds, the dismissed one, conversation and one before the window not snoozed are left out');
    assert.deepEqual([snoozedRequest.id, snoozedRequest.text], [snoozed, 'Objednej prosím vánoční přáníčka'], 'a snoozed request returns from before the window');
    const paymentId = briefItemId('wife', CHAT_ID, 'm2');
    assert.deepEqual(payment, {
      id: paymentId, chatId: CHAT_ID, messageIds: ['m2', 'm3'], network: 'WhatsApp', sentAt: payment.sentAt,
      text: 'Zaplať prosím 1 250 Kč za kroužek na 2100123456/2010\nVS 4417, do úterka', links: [], files: [], model: null,
      found: { amount: '1 250 Kč', account: '2100123456/2010', variableSymbol: '4417', due: '2026-12-01', copies: null },
    });
    assert.equal(Date.parse(payment.sentAt), Date.parse('2026-11-29T08:00:00Z'));

    const printId = briefItemId('wife', CHAT_ID, 'm6');
    assert.deepEqual(print.files, [{ name: 'prihlaska.pdf', path: `wife/${printId}/prihlaska.pdf`, mimeType: 'application/pdf', size: 4 }]);
    assert.equal(await readFile(join(fixture.dayDirectory, 'wife', printId, 'prihlaska.pdf'), 'utf8'), '%PDF');
    assert.deepEqual([print.found.copies, print.found.due], [2, '2026-12-05']);

    const makerWorldId = briefItemId('wife', CHAT_ID, 'm9');
    assert.deepEqual(makerWorld.model, { source: 'makerworld', url: MAKERWORLD_LINK, title: 'Toothbrush holder', creator: 'Maker Example', image: `wife/${makerWorldId}/cover.png` });
    assert.deepEqual(await readdir(join(fixture.dayDirectory, 'wife', makerWorldId)), ['cover.png']);
    assert.deepEqual(printables.model, { source: 'printables', url: PRINTABLES_LINK, title: 'Wall hook', creator: 'printer_example', image: null });
    assert.ok(requests.includes('GET https://media.printables.com/media/prints/2000000/hook.webp'));

    assert.equal(record.failures.length, 2, 'a dead download is reported and the rest continue');
    assert.match(record.failures[0], new RegExp(`^Request ${printId}: the attachment fotka\\.jpg was not downloaded: ENOENT`));
    assert.match(record.failures[1], /the cover of https:\/\/www\.printables\.com\/model\/2000000-wall-hook was not downloaded: HTTP 404/);
  });
});

test('without wife.json the chats are not read and Beeper is not started', async () => {
  await withFixture(async (fixture) => {
    const outcome = await new Promise<{ exitCode: number; stdout: string }>((resolveRun) => {
      execFile(process.execPath, [join(scriptDirectory, 'wife.mjs'), fixture.dayDirectory], {
        env: { ...process.env, MPX_AI_RETAINED: fixture.retainedRoot, MPX_OBSIDIAN_VAULT: fixture.vault }, timeout: 20_000,
      }, (error, stdout) => resolveRun({ exitCode: error ? Number(error.code) : 0, stdout }));
    });
    assert.equal(outcome.exitCode, 2);
    const record = await readJson(join(fixture.dayDirectory, 'sources', 'wife.json'));
    assert.deepEqual([record.status, record.readAt, record.requests], ['not-read', null, []]);
    assert.match(record.reason, /wife\.json; it names her chats/);
    assert.match(outcome.stdout, /^Not read: No /);
  });
});

test('a failed token read leaves the chats not read without starting Beeper', async () => {
  await withFixture(async (fixture) => {
    await writeSettings(fixture);
    const calls: ProgramCall[] = [];
    const record = await writeWifeSource({
      dayDirectory: fixture.dayDirectory, retainedRoot: fixture.retainedRoot, vaultDirectory: fixture.vault, dataDirectory: fixture.data,
      fetchFunction: () => assert.fail('no request without a token'),
      runProgram: async (program: string, programArguments: string[]) => {
        calls.push({ program, programArguments });
        return { ok: false, stdout: '', stderr: "Secret 'beeper-read' is unavailable.\r\n", failure: 'exit code 1' };
      },
    });
    assert.equal(calls.length, 1);
    assert.deepEqual([record.status, record.reason], ['not-read', "The beeper-read token could not be read: Secret 'beeper-read' is unavailable. (exit code 1)."]);
  });
});

// Beeper's search index answers empty for the first `emptySearches` searches after it starts.
function slowIndexFetch(fixture: Fixture, emptySearches: number, searches: string[]) {
  const ready = fakeFetch(fixture, []);
  return async (url: string, init: RequestInit = {}): Promise<Response> => {
    if (new URL(url).pathname !== '/v1/chats/search') return ready(url, init);
    searches.push(url);
    if (searches.length <= emptySearches) return new Response(JSON.stringify({ items: [], hasMore: false }), { status: 200 });
    return ready(url, init);
  };
}

test('an empty chat search right after Beeper starts is repeated until its index answers', async () => {
  await withFixture(async (fixture) => {
    await writeSettings(fixture);
    await writeFile(join(fixture.media, 'form.pdf'), '%PDF');
    const searches: string[] = [];
    const sleeps: number[] = [];
    const record = await writeWifeSource({
      dayDirectory: fixture.dayDirectory, retainedRoot: fixture.retainedRoot, vaultDirectory: fixture.vault, dataDirectory: fixture.data,
      fetchFunction: slowIndexFetch(fixture, 2, searches), runProgram: fakeProgram([]), runModel: fakeModel([]), sleep: async (milliseconds: number) => { sleeps.push(milliseconds); },
    });
    assert.equal(searches.length, 3);
    assert.equal(sleeps.length, 2);
    assert.ok(sleeps.every((milliseconds) => milliseconds > 0), 'each retry waits');
    assert.equal(record.status, 'read');
    assert.ok(record.requests.length > 0 && record.requests.every((request: Json) => request.chatId === CHAT_ID), 'her chat is read once the index answers');
    assert.ok(!record.failures.some((failure: string) => failure.includes('found no one-to-one chat')));
  });
});

test('a chat search that stays empty is a failure after about a minute of retries', async () => {
  await withFixture(async (fixture) => {
    await writeSettings(fixture);
    const searches: string[] = [];
    const sleeps: number[] = [];
    const record = await writeWifeSource({
      dayDirectory: fixture.dayDirectory, retainedRoot: fixture.retainedRoot, vaultDirectory: fixture.vault, dataDirectory: fixture.data,
      fetchFunction: slowIndexFetch(fixture, Infinity, searches), runProgram: fakeProgram([]), runModel: () => assert.fail('no sorting without groups'),
      sleep: async (milliseconds: number) => { sleeps.push(milliseconds); },
    });
    const waitedMilliseconds = sleeps.reduce((total, milliseconds) => total + milliseconds, 0);
    assert.ok(sleeps.length > 1 && waitedMilliseconds <= 60_000, `waited ${waitedMilliseconds} ms over ${sleeps.length} retries`);
    assert.equal(searches.length, sleeps.length + 1);
    assert.deepEqual([record.status, record.requests, record.failures], ['read', [], [`Beeper found no one-to-one chat with ${PARTICIPANT}.`]]);
    assert.deepEqual([record.leftOutConversations, record.sorting.status], [0, 'skipped']);
  });
});

// Her one-to-one chats as Beeper finds them by each of her names, each chat with its messages on one page.
function networkFetch(chatsByName: Record<string, Json[]>, messagesByChat: Record<string, Json[]>) {
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
  return async (url: string): Promise<Response> => {
    const address = new URL(url);
    if (address.pathname === '/v1/chats/search') return json({ items: chatsByName[address.searchParams.get('query') ?? ''] ?? [], hasMore: false });
    const chatId = Object.keys(messagesByChat).find((id) => address.pathname === `/v1/chats/${encodeURIComponent(id)}/messages`);
    return chatId ? json({ items: messagesByChat[chatId], hasMore: false }) : new Response('Not found', { status: 404 });
  };
}

test('wife.mjs reads her one-to-one chats on every network under each of her names, and a failed sorting keeps every group', async () => {
  await withFixture(async (fixture) => {
    await writeJson(join(fixture.retainedRoot, 'morning-brief', 'wife.json'), { participants: ['Anna Example', 'Anna Half'], people: {} });
    const fetchFunction = networkFetch({
      'Anna Example': [{ id: '!messenger', network: 'Facebook Messenger' }],
      'Anna Half': [{ id: '!whatsapp', network: 'WhatsApp' }, { id: '!sms', network: 'Google Messages' }],
    }, {
      '!messenger': [message('fb1', '2026-11-29T08:00:00Z', { text: 'Kup mléko' })],
      '!whatsapp': [message('wa1', '2026-11-29T09:00:00Z', { text: 'Jak se máš?' })],
      '!sms': [message('sms1', '2026-11-29T10:00:00Z', { text: 'Kód zásilky 998877' })],
    });
    const record = await writeWifeSource({
      dayDirectory: fixture.dayDirectory, retainedRoot: fixture.retainedRoot, vaultDirectory: fixture.vault, dataDirectory: fixture.data,
      fetchFunction, runProgram: fakeProgram([]), runModel: async () => ({ error: 'spawn bash ENOENT', stdout: '', stderr: '', durationMilliseconds: 0 }),
    });
    assert.deepEqual(record.requests.map((request: Json) => [request.network, request.text]), [
      ['Facebook Messenger', 'Kup mléko'], ['WhatsApp', 'Jak se máš?'], ['Google Messages', 'Kód zásilky 998877'],
    ]);
    assert.deepEqual([record.leftOutConversations, record.sorting.status], [0, 'failed']);
    assert.deepEqual(record.failures, ['Sorting her messages failed: the session failed: spawn bash ENOENT; all 3 groups are kept as requests.']);
  });
});

test('a refused sorting answer is asked for once more, and two refusals keep every group', async () => {
  await withFixture(async (fixture) => {
    await writeSettings(fixture);
    const fetchFunction = networkFetch({ [PARTICIPANT]: [{ id: CHAT_ID, network: 'WhatsApp' }] }, {
      [CHAT_ID]: [message('a1', '2026-11-29T08:00:00Z', { text: 'Kup mléko' }), message('a2', '2026-11-29T09:00:00Z', { text: 'Kód zásilky 998877' })],
    });
    const options = { dayDirectory: fixture.dayDirectory, retainedRoot: fixture.retainedRoot, vaultDirectory: fixture.vault, dataDirectory: fixture.data, fetchFunction, runProgram: fakeProgram([]) };

    const retriedRuns: Json[] = [];
    const retried = await writeWifeSource({ ...options, runModel: fakeModel(retriedRuns, (groups, attempt) => (attempt === 1 ? { g1: 'maybe', g2: 'conversation' } : sortByParcel(groups))) });
    assert.equal(retriedRuns.length, 2);
    assert.match(retriedRuns[1]?.prompt, /refused because the answer for g1 is neither "actionable" nor "conversation"/);
    assert.deepEqual([retried.requests.map((request: Json) => request.text), retried.leftOutConversations, retried.sorting.attempts, retried.failures], [['Kup mléko'], 1, 2, []]);

    const refused = await writeWifeSource({ ...options, runModel: fakeModel([], () => ({ g1: 'actionable' })) });
    assert.deepEqual([refused.requests.length, refused.leftOutConversations, refused.sorting.status], [2, 0, 'failed']);
    assert.match(refused.failures[0], /^Sorting her messages failed: the answer was refused twice, last because groups g2 have no answer; all 2 groups are kept as requests\.$/);
  });
});

const listedWishlists = [
  { id: 'w1', shortId: 'abc123', title: 'Christmas list', recipientDisplayName: 'Anna Example', status: 'active', kind: 'occasion', occasion: 'christmas', eventDate: '2026-12-24T00:00:00.000Z', role: 'recipient' },
  { id: 'w2', shortId: 'def456', title: 'Ongoing wishes', recipientDisplayName: 'Ema Example', status: 'draft', kind: 'permanent', occasion: 'permanent', eventDate: null, role: 'moderator' },
  { id: 'w3', shortId: 'ghi789', title: 'Archived list', recipientDisplayName: 'Anna Example', status: 'archived', kind: 'occasion', occasion: 'other', eventDate: null, role: 'recipient' },
  { id: 'w4', shortId: 'jkl012', title: 'A friend\'s list', recipientDisplayName: 'Anna Example', status: 'active', kind: 'occasion', occasion: 'other', eventDate: null, role: 'visitor' },
  { id: 'w5', shortId: 'mno345', title: 'Someone unmapped', recipientDisplayName: 'Petr Example', status: 'active', kind: 'permanent', occasion: 'permanent', eventDate: null, role: 'recipient' },
];

test('wishlists.mjs offers the active and draft lists I can edit whose recipient wife.json maps', async () => {
  await withFixture(async (fixture) => {
    await writeSettings(fixture);
    const calls: ProgramCall[] = [];
    const record = await writeWishlistsSource({
      dayDirectory: fixture.dayDirectory, retainedRoot: fixture.retainedRoot, projectsRoot: join(fixture.home, 'projects'), now: new Date('2026-11-30T06:00:00Z'),
      runProgram: async (program: string, programArguments: string[]) => {
        calls.push({ program, programArguments });
        return { ok: true, stdout: JSON.stringify({ wishlists: listedWishlists }), stderr: '', failure: null };
      },
    });
    assert.equal(calls[0]?.program, process.execPath);
    assert.deepEqual(calls[0]?.programArguments, [join(fixture.home, 'projects', 'prejemesi', 'packages', 'cli', 'dist', 'bin.js'), 'wishlists']);
    assert.deepEqual(record.wishlists, [
      { id: 'abc123', label: 'Christmas list', person: 'Wife', kind: 'occasion', occasion: 'christmas', eventDate: '2026-12-24T00:00:00.000Z', status: 'active' },
      { id: 'def456', label: 'Ongoing wishes', person: 'Ema', kind: 'permanent', occasion: 'permanent', eventDate: null, status: 'draft' },
    ]);
    assert.deepEqual(await readJson(join(fixture.dayDirectory, 'sources', 'wishlists.json')), record);
    assert.deepEqual(offeredWishlists(listedWishlists, {}), [], 'a recipient without a person is not offered');
  });
});

test('a failed Přejeme si CLI leaves the wishlists not read', async () => {
  await withFixture(async (fixture) => {
    await writeSettings(fixture);
    const record = await writeWishlistsSource({
      dayDirectory: fixture.dayDirectory, retainedRoot: fixture.retainedRoot, projectsRoot: join(fixture.home, 'projects'),
      runProgram: async () => ({ ok: false, stdout: '', stderr: 'Not logged in.\n', failure: 'exit code 1' }),
    });
    assert.deepEqual(record, { status: 'not-read', reason: 'The Přejeme si CLI failed: Not logged in. (exit code 1).', readAt: null, wishlists: [] });
  });
});

function sourceRequest(id: string, fields: Json): Json {
  return {
    id, chatId: CHAT_ID, messageIds: [`${id}-message`], network: 'WhatsApp', sentAt: '2026-11-29T09:00:00+01:00', text: '', links: [], files: [], model: null,
    found: { amount: null, account: null, variableSymbol: null, due: null, copies: null }, ...fields,
  };
}

async function runDocument(fixture: Fixture): Promise<{ stdout: string; document: Json }> {
  const stdout = await new Promise<string>((resolveRun) => {
    execFile(process.execPath, [join(scriptDirectory, 'daily-brief.mjs'), fixture.dayDirectory, '--no-state'], {
      env: { ...process.env, MPX_OBSIDIAN_VAULT: fixture.vault, ALFRED_CONTROL_CENTER_DATA: fixture.data, MPX_PROJECTS: join(fixture.home, 'projects') }, timeout: 60_000,
    }, (_error, output, errors) => resolveRun(`${output}${errors}`));
  });
  return { stdout, document: await readJson(join(fixture.dayDirectory, 'daily-brief.json')) };
}

test('daily-brief.mjs writes the wife chapter second, with default suggestions until the judgement words each request', async () => {
  await withFixture(async (fixture) => {
    const pdf = { name: 'prihlaska.pdf', path: 'wife/wife-print/prihlaska.pdf', mimeType: 'application/pdf', size: 4 };
    await writeJson(join(fixture.dayDirectory, 'sources', 'wife.json'), {
      status: 'read', reason: null, readAt: '2026-11-30T06:58:00+01:00', window: { since: '2026-11-16T07:00:00+01:00', until: UNTIL },
      requests: [
        sourceRequest('wife-payment', { text: 'Zaplať 1 250 Kč\nVS 4417', found: { amount: '1 250 Kč', account: '2100123456/2010', variableSymbol: '4417', due: '2026-12-01', copies: null } }),
        sourceRequest('wife-print', { text: 'Vytiskni 2× přihlášku', files: [pdf], found: { amount: null, account: null, variableSymbol: null, due: null, copies: 2 } }),
        sourceRequest('wife-model', { text: `Tohle ${MAKERWORLD_LINK}`, links: [MAKERWORLD_LINK], model: { source: 'makerworld', url: MAKERWORLD_LINK, title: 'Holder', creator: 'Maker Example', image: null } }),
        sourceRequest('wife-gift', { text: 'Líbí se mi https://www.shop.example/p/123', links: ['https://www.shop.example/p/123'] }),
        sourceRequest('wife-chat', { text: 'Jak se máš?' }),
      ],
      leftOutConversations: 3,
      sorting: { status: 'ok', reason: null, model: 'haiku', account: 'personal', attempts: 1, inputTokens: 1000, costUsd: 0.0012, durationMilliseconds: 1500 },
      failures: ['Request wife-print: the attachment fotka.jpg was not downloaded: ENOENT.'],
    });
    await writeJson(join(fixture.dayDirectory, 'sources', 'wishlists.json'), {
      status: 'read', reason: null, readAt: '2026-11-30T06:58:00+01:00',
      wishlists: [{ id: 'abc123', label: 'Christmas list', person: 'Wife', kind: 'occasion', occasion: 'christmas', eventDate: null, status: 'active' }],
    });

    const unjudged = await runDocument(fixture);
    const chapter = unjudged.document.chapters.wife;
    assert.deepEqual(Object.keys(unjudged.document.chapters).slice(0, 3), ['calendar', 'wife', 'mail']);
    assert.deepEqual(Object.keys(chapter), ['narration', 'status', 'reason', 'readAt', 'requests', 'wishlists']);
    assert.deepEqual([chapter.status, chapter.reason, chapter.readAt], ['read', null, '2026-11-30T06:58:00+01:00']);
    assert.deepEqual(chapter.requests[1], {
      id: 'wife-print', short: 'Vytiskni 2× přihlášku', link: null, options: [], chatId: CHAT_ID, messageIds: ['wife-print-message'], network: 'WhatsApp',
      sentAt: '2026-11-29T09:00:00+01:00', text: 'Vytiskni 2× přihlášku', files: [pdf], model: null,
      found: { amount: null, account: null, variableSymbol: null, due: null, copies: 2 },
      suggestion: { action: 'checklist', wording: 'Vytiskni 2× přihlášku', category: 'print', priority: 3, due: null, wishlistIds: [], together: 'each' },
    });
    assert.deepEqual(chapter.requests.map((request: Json) => [request.suggestion.action, request.suggestion.category, request.suggestion.due]), [
      ['checklist', 'payment', '2026-12-01'], ['checklist', 'print', null], ['checklist', 'print3d', null], ['gifts', 'wishlist', null], ['seen', 'other', null],
    ]);
    assert.equal(chapter.requests[0].suggestion.wording, 'Zaplať 1 250 Kč', 'the default wording is the first line');
    assert.deepEqual(chapter.wishlists, [{ id: 'abc123', label: 'Christmas list', person: 'Wife', kind: 'occasion', occasion: 'christmas', eventDate: null, status: 'active' }]);
    assert.deepEqual(unjudged.document.chapters.capture.wishlists, [{ id: 'abc123', label: 'Christmas list' }]);
    assert.deepEqual(unjudged.document.sources.slice(-2), [
      { name: 'Wife chats', status: 'read', reason: null }, { name: 'Přejeme si wishlists', status: 'read', reason: null },
    ]);
    assert.match(unjudged.stdout, /\n {2}wife:\n {4}wife-payment {2}Zaplať 1 250 Kč {2}\[default: checklist, payment\]\n/);
    assert.match(unjudged.stdout, /\nWife chats: 3 conversation groups left out \(sorting ok, \$0\.0012\)\.\n/);
    assert.match(unjudged.stdout, /Wife chats: Request wife-print: the attachment fotka\.jpg was not downloaded: ENOENT\./);
    assert.match(unjudged.stdout, /Summary: 5 items and 0 bookmarks without judgement;/);

    await writeJson(join(fixture.dayDirectory, 'daily-brief.judgement.json'), {
      wife: {
        'wife-payment': { wording: 'Pay 1 250 Kč for the club', priority: 4 },
        'wife-print': 'default',
        'wife-model': 'default',
        'wife-gift': { action: 'gifts', category: 'wishlist', wording: 'A gift she likes', wishlistIds: ['abc123', 'unknown'], together: 'shared' },
        'wife-chat': { action: 'seen' },
        'wife-gone': 'default',
      },
    });
    const judged = await runDocument(fixture);
    const [payment, , , gift] = judged.document.chapters.wife.requests;
    assert.deepEqual(payment.suggestion, { action: 'checklist', wording: 'Pay 1 250 Kč for the club', category: 'payment', priority: 4, due: '2026-12-01', wishlistIds: [], together: 'each' });
    assert.deepEqual(gift.suggestion, { action: 'gifts', wording: 'A gift she likes', category: 'wishlist', priority: 3, due: null, wishlistIds: [], together: 'shared' });
    assert.match(judged.stdout, /The wife judgement of wife-gift has an invalid wishlistIds \["abc123","unknown"\]; its default stands\./);
    assert.match(judged.stdout, /The judgement names items the document does not have: wife-gone\./);
    assert.deepEqual(judged.document.chapters.wife.narration, []);
    assert.match(judged.stdout, /Summary: 0 items and 0 bookmarks without judgement;/);
  });
});

test('a wife source not read gives the chapter with its reason and no requests, and no source file gives no chapter', async () => {
  await withFixture(async (fixture) => {
    const without = await runDocument(fixture);
    assert.equal(without.document.chapters.wife, undefined);
    assert.deepEqual(without.document.chapters.capture.wishlists, []);

    await writeJson(join(fixture.dayDirectory, 'sources', 'wife.json'), {
      status: 'not-read', reason: 'Beeper did not start: timed out after 150 s.', readAt: null, requests: [], failures: [],
    });
    const notRead = await runDocument(fixture);
    const chapter = notRead.document.chapters.wife;
    assert.deepEqual([chapter.status, chapter.reason, chapter.readAt, chapter.requests, chapter.wishlists], ['not-read', 'Beeper did not start: timed out after 150 s.', null, [], []]);
    assert.ok(notRead.document.sources.some((source: Json) => source.name === 'Wife chats' && source.status === 'not-read'));
    assert.equal(existsSync(join(fixture.dayDirectory, 'daily-brief.json')), true);
  });
});
