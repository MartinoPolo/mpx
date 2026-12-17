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
const { decodeHtmlEntities, groupRequests, writeWifeSource } = await importScript('wife.mjs');
const { offeredWishlists, writeWishlistsSource } = await importScript('wishlists.mjs');
const { regroupRequests } = await importScript('wife-groups.mjs');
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
      found: { amount: '1 250 Kč', account: '2100123456/2010', variableSymbol: '4417', due: '2026-12-01', copies: null }, messages: payment.messages,
    });
    assert.equal(Date.parse(payment.sentAt), Date.parse('2026-11-29T08:00:00Z'));
    assert.deepEqual(payment.messages.map((entry: Json) => [entry.id, Date.parse(entry.sentAt), entry.text, entry.links, entry.files]), [
      ['m2', Date.parse('2026-11-29T08:00:00Z'), 'Zaplať prosím 1 250 Kč za kroužek na 2100123456/2010', [], []],
      ['m3', Date.parse('2026-11-29T08:02:00Z'), 'VS 4417, do úterka', [], []],
    ], 'each request keeps its messages');

    const printId = briefItemId('wife', CHAT_ID, 'm6');
    assert.deepEqual(print.files, [{ name: 'prihlaska.pdf', path: `wife/${printId}/prihlaska.pdf`, mimeType: 'application/pdf', size: 4 }]);
    assert.equal(await readFile(join(fixture.dayDirectory, 'wife', printId, 'prihlaska.pdf'), 'utf8'), '%PDF');
    assert.deepEqual([print.found.copies, print.found.due], [2, '2026-12-05']);
    assert.deepEqual(print.messages.map((entry: Json) => [entry.id, entry.files]), [['m6', ['prihlaska.pdf']], ['m7', []]], 'a message keeps the names of its saved files');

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

test('wishlists.mjs offers the active and draft lists I can edit whose recipient wife.json maps, with their address and gift links', async () => {
  await withFixture(async (fixture) => {
    await writeSettings(fixture);
    const calls: ProgramCall[] = [];
    const cliPath = join(fixture.home, 'projects', 'prejemesi', 'packages', 'cli', 'dist', 'bin.js');
    const giftsOf = { abc123: [{ name: 'Scarf', links: [{ url: 'https://www.shop.example/p/scarf?utm_source=x' }, { url: 'not a link' }] }, { name: 'Book', links: [] }] };
    const record = await writeWishlistsSource({
      dayDirectory: fixture.dayDirectory, retainedRoot: fixture.retainedRoot, projectsRoot: join(fixture.home, 'projects'), now: new Date('2026-11-30T06:00:00Z'),
      baseUrl: 'https://prejemesi.cz',
      runProgram: async (program: string, programArguments: string[]) => {
        calls.push({ program, programArguments });
        if (programArguments[1] === 'wishlists') return { ok: true, stdout: JSON.stringify({ wishlists: listedWishlists }), stderr: '', failure: null };
        const shortId = programArguments.at(-1) as keyof typeof giftsOf;
        if (!giftsOf[shortId]) return { ok: false, stdout: '', stderr: 'Not found.\n', failure: 'exit code 1' };
        return { ok: true, stdout: JSON.stringify({ result: { role: 'recipient', gifts: giftsOf[shortId] } }), stderr: '', failure: null };
      },
    });
    assert.equal(calls[0]?.program, process.execPath);
    assert.deepEqual(calls.map((call) => call.programArguments), [
      [cliPath, 'wishlists'], [cliPath, 'gifts', 'list', '--wishlist', 'abc123'], [cliPath, 'gifts', 'list', '--wishlist', 'def456'],
    ]);
    assert.deepEqual(record.wishlists, [
      {
        id: 'abc123', label: 'Christmas list', person: 'Wife', kind: 'occasion', occasion: 'christmas', eventDate: '2026-12-24T00:00:00.000Z', status: 'active',
        url: 'https://prejemesi.cz/w/abc123', giftLinks: ['https://www.shop.example/p/scarf?utm_source=x'],
      },
      { id: 'def456', label: 'Ongoing wishes', person: 'Ema', kind: 'permanent', occasion: 'permanent', eventDate: null, status: 'draft', url: 'https://prejemesi.cz/w/def456', giftLinks: null },
    ]);
    assert.deepEqual(record.failures, ['The gifts of Ongoing wishes (def456) were not read: Not found. (exit code 1).'], 'a list whose gifts were not read is a failure, not the whole source');
    assert.equal(record.status, 'read');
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
    assert.deepEqual(record, { status: 'not-read', reason: 'The Přejeme si CLI failed: Not logged in. (exit code 1).', readAt: null, wishlists: [], failures: [] });
  });
});

test('a gifts list without JSON or a gifts array leaves that list\'s gift links unread, and list addresses default to Přejeme si', async () => {
  await withFixture(async (fixture) => {
    await writeSettings(fixture);
    const formerBaseUrl = process.env.PREJEMESI_URL;
    const readWishlists = () => writeWishlistsSource({
      dayDirectory: fixture.dayDirectory, retainedRoot: fixture.retainedRoot, projectsRoot: join(fixture.home, 'projects'),
      runProgram: async (_program: string, programArguments: string[]) => {
        if (programArguments[1] === 'wishlists') return { ok: true, stdout: JSON.stringify({ wishlists: listedWishlists }), stderr: '', failure: null };
        const stdout = programArguments.at(-1) === 'abc123' ? 'Signed out.' : JSON.stringify({ result: { role: 'recipient' } });
        return { ok: true, stdout, stderr: '', failure: null };
      },
    });
    try {
      delete process.env.PREJEMESI_URL;
      const record = await readWishlists();
      assert.deepEqual(record.wishlists.map((wishlist: Json) => [wishlist.id, wishlist.url, wishlist.giftLinks]), [
        ['abc123', 'https://prejemesi.cz/w/abc123', null], ['def456', 'https://prejemesi.cz/w/def456', null],
      ]);
      assert.equal(record.failures.length, 2);
      assert.match(record.failures[0], /^The gifts of Christmas list \(abc123\) were not read: it printed no JSON: /);
      assert.equal(record.failures[1], 'The gifts of Ongoing wishes (def456) were not read: its answer lists no gifts.');
      process.env.PREJEMESI_URL = 'http://localhost:5173';
      assert.equal((await readWishlists()).wishlists[0].url, 'http://localhost:5173/w/abc123', 'PREJEMESI_URL moves the addresses with the CLI');
    } finally {
      if (formerBaseUrl === undefined) delete process.env.PREJEMESI_URL;
      else process.env.PREJEMESI_URL = formerBaseUrl;
    }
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
    assert.deepEqual(gift.suggestion, {
      action: 'gifts', wording: 'A gift she likes', category: 'wishlist', priority: 3, due: null, wishlistIds: [], together: 'shared',
      gifts: [{ url: 'https://www.shop.example/p/123', title: 'shop.example', wishlistIds: [], together: 'shared', already: [] }],
    });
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

test('wife.mjs keeps the grouping of the latest earlier document, and no message of a request left out returns', async () => {
  await withFixture(async (fixture) => {
    await writeSettings(fixture);
    const shopLink = 'https://www.shop.example/p/scarf';
    const otherLink = 'https://www.shop.example/p/hat';
    const fetchFunction = networkFetch({ [PARTICIPANT]: [{ id: CHAT_ID, network: 'WhatsApp' }] }, {
      [CHAT_ID]: [
        message('e1', '2026-11-27T10:00:00Z', { text: shopLink }),
        message('e2', '2026-11-27T10:05:00Z', { text: 'Na seznam Ema' }),
        message('e3', '2026-11-27T10:08:00Z', { text: 'Udělejme společný rodinný seznam' }),
        message('f1', '2026-11-29T08:00:00Z', { text: otherLink }),
        message('f2', '2026-11-29T08:20:00Z', { text: 'Tyto dvě na seznam Ema' }),
        message('n1', '2026-11-29T09:30:00Z', { text: 'Kup mléko' }),
        message('n2', '2026-11-29T09:35:00Z', { text: 'A chleba' }),
        message('n3', '2026-11-29T09:40:00Z', { text: 'Zavolej babičce' }),
      ],
    });
    const earlierRequest = (messageIds: string[]) => ({ id: briefItemId('wife', CHAT_ID, messageIds[0]), chatId: CHAT_ID, messageIds });
    const [askedGift, familyList, joined, noted] = [['e1', 'e2'], ['e3'], ['f1', 'f2'], ['n1', 'n2']].map(earlierRequest);
    await writeJson(join(dirname(fixture.dayDirectory), '2026-11-29', 'daily-brief.json'), {
      chapters: { wife: { status: 'read', requests: [askedGift, familyList, joined, noted] } },
    });
    await writeJson(join(dirname(fixture.dayDirectory), '2026-11-28', 'daily-brief.json'), {
      chapters: { wife: { status: 'read', requests: [earlierRequest(['e1', 'e2', 'e3'])] } },
    });
    await mkdir(join(fixture.vault, '_Projekty', 'wife'), { recursive: true });
    await writeFile(join(fixture.vault, '_Projekty', 'wife', 'wife.md'), `# Wife\n\n## Shopping\n- [ ] Mléko a chleba ^${noted?.id}\n`);
    await writeJson(join(fixture.data, 'brief', '2026-11-29', 'outcome.json'), {
      dismissed: [{ id: familyList?.id, at: '2026-11-29T08:00:00.000Z' }], undecided: [askedGift?.id],
    });

    const record = await writeWifeSource({
      dayDirectory: fixture.dayDirectory, retainedRoot: fixture.retainedRoot, vaultDirectory: fixture.vault, dataDirectory: fixture.data,
      fetchFunction, runProgram: fakeProgram([]), runModel: fakeModel([]),
    });
    assert.deepEqual(record.requests.map((request: Json) => [request.id, request.messageIds, request.text]), [
      [askedGift?.id, ['e1', 'e2'], `${shopLink}\nNa seznam Ema`],
      [joined?.id, ['f1', 'f2'], `${otherLink}\nTyto dvě na seznam Ema`],
      [briefItemId('wife', CHAT_ID, 'n3'), ['n3'], 'Zavolej babičce'],
    ], 'the undecided request returns as the earlier document split it, the dismissed split-off ask and the noted messages never return, and a join stands');
    assert.deepEqual(record.requests[1].links, [otherLink]);
  });
});

test('gift links compare by host, path and query without tracking, and a gift is named after its link\'s slug', async () => {
  const { giftTitleOf, normalizedLink } = await importScript('gift-links.mjs');
  assert.equal(normalizedLink('https://WWW.Shop.example/p/Scarf/?utm_source=x&gclid=1&fbclid=2#top'), 'shop.example/p/Scarf');
  assert.equal(normalizedLink('http://shop.example/p/Scarf'), normalizedLink('https://www.shop.example/p/Scarf/'));
  assert.notEqual(normalizedLink('https://shop.example/p/scarf'), normalizedLink('https://shop.example/p/Scarf'), 'the path keeps its case');
  assert.notEqual(normalizedLink('https://shop.example/item?id=1'), normalizedLink('https://shop.example/item?id=2'), 'a product query keeps links apart');
  assert.equal(normalizedLink('https://shop.example/item?size=m&id=1&ref=feed'), 'shop.example/item?id=1&size=m', 'the rest of the query is sorted');
  assert.equal(
    normalizedLink('https://allegro.cz/produkt/lego-bluey-11216-bingo-74a9d617-5684-46fb-84ec-72b5be452255?offerId=1'),
    normalizedLink('https://allegro.cz/produkt/lego-bluey-11216-bingo-74a9d617-5684-46fb-84ec-72b5be452255?offerId=2&utm_medium=x'),
    'two offers of one product are one gift',
  );
  assert.equal(giftTitleOf('https://allegro.cz/produkt/lego-bluey-11216-bingo-74a9d617-5684-46fb-84ec-72b5be452255?offerId=1'), 'Lego bluey 11216 bingo');
  assert.equal(giftTitleOf('https://www.alza.cz/hracky/lego-duplo-10460-podlozka-d12722583.htm'), 'Lego duplo 10460 podlozka');
  assert.equal(giftTitleOf('https://www.decathlon.cz/p/boby-pro-velke/351828/m8861759'), 'Boby pro velke');
  assert.equal(giftTitleOf('https://www.agatinsvet.cz/ptacatka/'), 'Ptacatka');
  assert.equal(giftTitleOf('https://www.instagram.com/reel/DSaXfZeDGEA/'), 'instagram.com');
});

const GIFT_LINKS = {
  reel: 'https://www.instagram.com/reel/DSaXfZeDGEA/?bqrl=1',
  birds: 'https://www.agatinsvet.cz/ptacatka/?gad_source=1&gbraid=2',
  theatre: 'https://albi.cz/pohadkove-divadlo-kvido/',
  book: 'https://eshop.buchtavtroube.cz/neobycejne-rychla/',
};

async function writeGiftSources(fixture: Fixture): Promise<void> {
  await writeJson(join(fixture.dayDirectory, 'sources', 'wife.json'), {
    status: 'read', reason: null, readAt: '2026-11-30T06:58:00+01:00', window: { since: '2026-11-29T07:00:00+01:00', until: UNTIL },
    requests: [sourceRequest('wife-wishes', {
      text: `${Object.values(GIFT_LINKS).join('\n')}\nVšechno na seznam Ema kromě toho prvního\n${MAKERWORLD_LINK}`,
      links: [...Object.values(GIFT_LINKS), 'https://agatinsvet.cz/ptacatka?fbclid=3', MAKERWORLD_LINK],
    })],
    failures: [],
  });
  await writeJson(join(fixture.dayDirectory, 'sources', 'wishlists.json'), {
    status: 'read', reason: null, readAt: '2026-11-30T06:58:00+01:00',
    wishlists: [
      { id: 'abc123', label: 'Christmas list', person: 'Wife', kind: 'occasion', occasion: 'christmas', eventDate: null, status: 'active', url: 'https://prejemesi.cz/w/abc123', giftLinks: [] },
      {
        id: 'def456', label: 'Ongoing wishes', person: 'Ema', kind: 'permanent', occasion: 'permanent', eventDate: null, status: 'active', url: 'https://prejemesi.cz/w/def456',
        giftLinks: ['https://albi.cz/pohadkove-divadlo-kvido?utm_source=elsewhere'],
      },
      { id: 'ghi789', label: 'Unread list', person: 'Ema', kind: 'occasion', occasion: 'other', eventDate: null, status: 'active', url: 'https://prejemesi.cz/w/ghi789', giftLinks: null },
    ],
    failures: ['The gifts of Unread list (ghi789) were not read: Not found. (exit code 1).'],
  });
}

test('daily-brief.mjs gives a gifts request one gift per link she sent, never on a list that already holds it', async () => {
  await withFixture(async (fixture) => {
    await writeGiftSources(fixture);
    const unjudged = await runDocument(fixture);
    const chapter = unjudged.document.chapters.wife;
    assert.deepEqual(chapter.wishlists.map((wishlist: Json) => [wishlist.id, wishlist.url, 'giftLinks' in wishlist]), [
      ['abc123', 'https://prejemesi.cz/w/abc123', false], ['def456', 'https://prejemesi.cz/w/def456', false], ['ghi789', 'https://prejemesi.cz/w/ghi789', false],
    ], 'the document\'s wishlists carry their address, not their gift links');
    const [wishes] = chapter.requests;
    assert.equal('links' in wishes || 'messages' in wishes, false);
    assert.equal(wishes.suggestion.action, 'gifts');
    assert.deepEqual(wishes.suggestion.gifts, [
      { url: GIFT_LINKS.reel, title: 'instagram.com', wishlistIds: [], together: 'each', already: [] },
      { url: GIFT_LINKS.birds, title: 'Ptacatka', wishlistIds: [], together: 'each', already: [] },
      { url: GIFT_LINKS.theatre, title: 'Pohadkove divadlo kvido', wishlistIds: [], together: 'each', already: ['def456'] },
      { url: GIFT_LINKS.book, title: 'Neobycejne rychla', wishlistIds: [], together: 'each', already: [] },
    ], 'one gift per link, a link sent twice once, a 3D model link none');
    assert.match(unjudged.stdout, /Přejeme si wishlists: The gifts of Unread list \(ghi789\) were not read/);
    assert.match(unjudged.stdout, /Wife gifts \(link \[lists\] \[lists that already hold it\]\):\n {2}wife-wishes:\n {4}https:\/\/www\.instagram\.com\/reel\/DSaXfZeDGEA\/\?bqrl=1 {2}\[no list\]\n/);
    assert.match(unjudged.stdout, /albi\.cz\/pohadkove-divadlo-kvido\/ {2}\[no list\] {2}\[already on def456\]/);

    await writeJson(join(fixture.dayDirectory, 'daily-brief.judgement.json'), {
      wife: {
        'wife-wishes': {
          action: 'gifts', category: 'wishlist', wording: 'Add her wishes to the lists', wishlistIds: ['abc123'],
          gifts: [
            { url: GIFT_LINKS.reel, wishlistIds: [] },
            { url: 'https://agatinsvet.cz/ptacatka', title: 'Ptáčátka', wishlistIds: ['def456'], together: 'shared' },
            { url: GIFT_LINKS.theatre, title: 'Divadlo Kvído', wishlistIds: ['def456', 'abc123'] },
          ],
        },
      },
    });
    const judged = await runDocument(fixture);
    const { suggestion } = judged.document.chapters.wife.requests[0];
    assert.deepEqual(suggestion.gifts, [
      { url: GIFT_LINKS.reel, title: 'instagram.com', wishlistIds: [], together: 'each', already: [] },
      { url: GIFT_LINKS.birds, title: 'Ptáčátka', wishlistIds: ['def456'], together: 'shared', already: [] },
      { url: GIFT_LINKS.theatre, title: 'Divadlo Kvído', wishlistIds: ['abc123'], together: 'each', already: ['def456'] },
      { url: GIFT_LINKS.book, title: 'Neobycejne rychla', wishlistIds: [], together: 'each', already: [] },
    ], 'a judged link matches by host and path and keeps her link; an excluded link goes to no list');
    assert.deepEqual(suggestion.wishlistIds, ['def456', 'abc123'], 'the suggestion\'s lists are its gifts\'');
    assert.match(judged.stdout, /Wife request wife-wishes: https:\/\/albi\.cz\/pohadkove-divadlo-kvido\/ is already on def456; dropped from its gift's lists\./);
    assert.match(judged.stdout, /The wife judgement of wife-wishes gives no gift for https:\/\/eshop\.buchtavtroube\.cz\/neobycejne-rychla\/; it goes to no list\./);

    await writeJson(join(fixture.dayDirectory, 'daily-brief.judgement.json'), {
      wife: { 'wife-wishes': { action: 'gifts', wishlistIds: ['abc123'], gifts: [{ url: MAKERWORLD_LINK, wishlistIds: ['abc123'] }] } },
    });
    const invalid = await runDocument(fixture);
    assert.match(invalid.stdout, /The wife judgement of wife-wishes has invalid gifts: "https:\/\/makerworld\.com\/en\/models\/1000000" is not a gift link of the request; the default gifts stand\./);
    assert.deepEqual(invalid.document.chapters.wife.requests[0].suggestion.gifts.map((gift: Json) => gift.wishlistIds), [['abc123'], ['abc123'], ['abc123'], ['abc123']],
      'without valid judged gifts each link takes the suggestion\'s lists');
  });
});

test('daily-brief.mjs regroups her requests by the judgement\'s wifeGroups, splitting a separate ask off and joining a later reference back', async () => {
  await withFixture(async (fixture) => {
    const firstLink = 'https://www.shop.example/p/lego-first';
    const secondLink = 'https://www.shop.example/p/lego-second';
    const chatMessage = (id: string, sentAt: string, messageText: string, fields: Json = {}) => ({ id, sentAt, text: messageText, links: messageText.match(/https:\S+/g) ?? [], files: [], ...fields });
    const sourceOf = (messages: Json[], fields: Json = {}) => {
      const [first] = messages as [Json, ...Json[]];
      const id = briefItemId('wife', fields.chatId ?? CHAT_ID, first.id);
      return sourceRequest(id, {
        messageIds: messages.map((entry) => entry.id), sentAt: first.sentAt, text: messages.map((entry) => entry.text).join('\n'),
        links: messages.flatMap((entry) => entry.links), messages, ...fields,
      });
    };
    const earlyLink = sourceOf([chatMessage('a1', '2026-11-29T15:29:00+01:00', firstLink)]);
    const laterWords = sourceOf([chatMessage('b1', '2026-11-29T17:32:00+01:00', secondLink), chatMessage('b2', '2026-11-29T17:33:00+01:00', 'Na seznam Ema tyto dvě věci prosím')]);
    const burst = sourceOf([
      chatMessage('c1', '2026-11-29T18:00:00+01:00', `${firstLink}-again`),
      chatMessage('c2', '2026-11-29T18:01:00+01:00', 'Asi by se mi líbilo udělat společný rodinný seznam', { files: ['idea.pdf'] }),
      chatMessage('c3', '2026-11-29T18:02:00+01:00', 'Ještě tohle na můj seznam'),
    ]);
    burst.files = [{ name: 'idea.pdf', path: `wife/${burst.id}/idea.pdf`, mimeType: 'application/pdf', size: 4 }];
    await mkdir(join(fixture.dayDirectory, 'wife', burst.id), { recursive: true });
    await writeFile(join(fixture.dayDirectory, 'wife', burst.id, 'idea.pdf'), '%PDF');
    const otherChat = sourceOf([chatMessage('d1', '2026-11-29T19:00:00+01:00', 'Kup mléko')], { chatId: '!other-chat', network: 'Signal' });
    await writeJson(join(fixture.dayDirectory, 'sources', 'wife.json'), {
      status: 'read', reason: null, readAt: '2026-11-30T06:58:00+01:00', window: { since: '2026-11-29T07:00:00+01:00', until: UNTIL },
      requests: [earlyLink, laterWords, burst, otherChat], failures: [],
    });
    await writeJson(join(fixture.dayDirectory, 'daily-brief.judgement.json'), {
      wifeGroups: [['b2', 'a1', 'b1'], ['c2'], ['c1', 'd1'], ['zz9'], ['a1']],
      wife: { [earlyLink.id]: 'default', [otherChat.id]: 'default' },
    });

    const { stdout, document } = await runDocument(fixture);
    const familyListId = briefItemId('wife', CHAT_ID, 'c2');
    const requests = document.chapters.wife.requests;
    assert.deepEqual(requests.map((request: Json) => [request.id, request.messageIds, request.text]), [
      [earlyLink.id, ['a1', 'b1', 'b2'], `${firstLink}\n${secondLink}\nNa seznam Ema tyto dvě věci prosím`],
      [burst.id, ['c1', 'c3'], `${firstLink}-again\nJeště tohle na můj seznam`],
      [familyListId, ['c2'], 'Asi by se mi líbilo udělat společný rodinný seznam'],
      [otherChat.id, ['d1'], 'Kup mléko'],
    ], 'a joined request keeps its first message\'s id, a remainder its own, and the split-off ask gets one of its first message');
    assert.deepEqual(requests[0].suggestion.gifts.map((gift: Json) => gift.url), [firstLink, secondLink], 'the joined request has a gift per link of its messages');
    assert.deepEqual([requests[1].files, requests[2].files], [[], [{ name: 'idea.pdf', path: `wife/${familyListId}/idea.pdf`, mimeType: 'application/pdf', size: 4 }]]);
    assert.equal(await readFile(join(fixture.dayDirectory, 'wife', familyListId, 'idea.pdf'), 'utf8'), '%PDF', 'a file moves with its message');
    assert.ok(requests.every((request: Json) => !('messages' in request) && !('links' in request)));
    assert.match(stdout, /A wife group names messages of different chats; it is ignored\. \(\["c1","d1"\]\)/);
    assert.match(stdout, /A wife group names zz9, which is not a message of her requests; it is ignored\./);
    assert.match(stdout, /A wife group names a1, which an earlier group holds; it is ignored\./);
    assert.match(stdout, new RegExp(`Wife requests regrouped by wifeGroups \\(judge each for its new messages\\):\\n {2}${earlyLink.id} {2}a1, b1, b2: `));
    assert.match(stdout, new RegExp(`\\n {4}${familyListId} {2}Asi by se mi`), 'the split-off request is listed without judgement');
    assert.match(stdout, new RegExp(`\\n {4}${burst.id} {2}`), 'so is the remainder');
    assert.match(stdout, /Summary: 2 items and 0 bookmarks without judgement;/);
  });
});

test('wife.mjs decodes HTML character entities in her text, so her links and words are plain and a link is kept once', async () => {
  assert.equal(decodeHtmlEntities('a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39; &#x26; &#38; &AMP; &nope; &#x110000;'), 'a & b <c> "d" \'e\' & & & &nope; &#x110000;');
  assert.equal(decodeHtmlEntities('&#0; &#xD800; &#57343; &#x1F600;'), '&#0; &#xD800; &#57343; 😀', 'no NUL or lone surrogate is made');
  await withFixture(async (fixture) => {
    await writeSettings(fixture);
    const plainLink = 'https://www.shop.example/p/scarf?utm_source=a&utm_medium=b';
    const fetchFunction = networkFetch({ [PARTICIPANT]: [{ id: CHAT_ID, network: 'Facebook Messenger' }] }, {
      [CHAT_ID]: [message('h1', '2026-11-29T08:00:00Z', {
        text: `Tom &amp; Jerry &#39;šála&#39; ${plainLink.replace('&', '&amp;')}`, links: [{ url: plainLink.replace('&', '&amp;') }, { url: plainLink }],
      })],
    });
    const record = await writeWifeSource({
      dayDirectory: fixture.dayDirectory, retainedRoot: fixture.retainedRoot, vaultDirectory: fixture.vault, dataDirectory: fixture.data,
      fetchFunction, runProgram: fakeProgram([]), runModel: fakeModel([]),
    });
    const [request] = record.requests;
    assert.equal(request.text, `Tom & Jerry 'šála' ${plainLink}`);
    assert.deepEqual(request.links, [plainLink]);
    assert.deepEqual([request.messages[0].text, request.messages[0].links], [request.text, [plainLink]]);
  });
});

test('daily-brief.mjs leaves judged gifts off a suggestion that is not gifts, and a gift idea without a link keeps its own lists', async () => {
  await withFixture(async (fixture) => {
    const shopLink = 'https://www.shop.example/p/1';
    await writeJson(join(fixture.dayDirectory, 'sources', 'wife.json'), {
      status: 'read', reason: null, readAt: '2026-11-30T06:58:00+01:00', window: { since: '2026-11-29T07:00:00+01:00', until: UNTIL },
      requests: [sourceRequest('wife-pay', { text: `Zaplať ${shopLink}`, links: [shopLink] }), sourceRequest('wife-idea', { text: 'Ema by chtěla kolo' })],
      failures: [],
    });
    await writeJson(join(fixture.dayDirectory, 'sources', 'wishlists.json'), {
      status: 'read', reason: null, readAt: '2026-11-30T06:58:00+01:00', failures: [],
      wishlists: [{ id: 'abc123', label: 'Christmas list', person: 'Ema', kind: 'occasion', occasion: 'christmas', eventDate: null, status: 'active', url: 'https://prejemesi.cz/w/abc123', giftLinks: [] }],
    });
    await writeJson(join(fixture.dayDirectory, 'daily-brief.judgement.json'), {
      wife: {
        'wife-pay': { action: 'checklist', category: 'payment', gifts: [{ url: shopLink, wishlistIds: ['abc123'] }] },
        'wife-idea': { action: 'gifts', category: 'wishlist', wishlistIds: ['abc123'], together: 'shared' },
      },
    });
    const { stdout, document } = await runDocument(fixture);
    const [payment, idea] = document.chapters.wife.requests;
    assert.equal('gifts' in payment.suggestion, false);
    assert.match(stdout, /The wife judgement of wife-pay gives gifts to a checklist suggestion; they are left out\./);
    assert.deepEqual([idea.suggestion.action, idea.suggestion.wishlistIds, idea.suggestion.together, idea.suggestion.gifts], ['gifts', ['abc123'], 'shared', []]);
  });
});

test('regrouping refuses wifeGroups that are not a list, keeps whole the requests a group cannot rebuild, and copies a 3D model\'s cover', async () => {
  await withFixture(async (fixture) => {
    const chatMessage = (id: string, sentAt: string, messageText: string, links: string[] = []) => ({ id, sentAt, text: messageText, links, files: [] });
    const partial = sourceRequest('wife-partial', { messageIds: ['p1', 'p2'], text: 'Kup mléko\nA chleba', messages: [chatMessage('p1', '2026-11-29T09:00:00+01:00', 'Kup mléko')] });
    const other = sourceRequest('wife-other', { messageIds: ['o1'], text: 'Zavolej babičce', messages: [chatMessage('o1', '2026-11-29T09:00:00+01:00', 'Zavolej babičce')] });
    assert.deepEqual(await regroupRequests({ requests: [partial], wifeGroups: { group: ['p1'] }, dayDirectory: fixture.dayDirectory }), {
      requests: [partial], regroupedIds: [], problems: ['The judgement\'s wifeGroups are not a list; no request regrouped.'],
    });
    assert.deepEqual(await regroupRequests({ requests: [partial, other], wifeGroups: [['p1', 'o1']], dayDirectory: fixture.dayDirectory }), {
      requests: [partial, other], regroupedIds: [], problems: ['The messages of wife-partial, wife-other are not all known; regrouping left them as they were.'],
    }, 'a request without its messages\' data stays whole, and so does every request a group would share a message with');

    const cover = 'wife/wife-model-source/cover.png';
    const modelSource = sourceRequest('wife-model-source', {
      messageIds: ['k1', 'k2'], text: `Vytiskni ${MAKERWORLD_LINK}\nA kup mléko`, links: [MAKERWORLD_LINK],
      model: { source: 'makerworld', url: MAKERWORLD_LINK, title: 'Holder', creator: 'Maker Example', image: cover },
      messages: [chatMessage('k1', '2026-11-29T09:00:00+01:00', `Vytiskni ${MAKERWORLD_LINK}`, [MAKERWORLD_LINK]), chatMessage('k2', '2026-11-29T09:01:00+01:00', 'A kup mléko')],
    });
    await mkdir(join(fixture.dayDirectory, 'wife', 'wife-model-source'), { recursive: true });
    await writeFile(join(fixture.dayDirectory, cover), 'PNG');
    const split = await regroupRequests({ requests: [modelSource], wifeGroups: [['k2']], dayDirectory: fixture.dayDirectory });
    const [modelId, milkId] = ['k1', 'k2'].map((messageId) => briefItemId('wife', CHAT_ID, messageId));
    assert.deepEqual(split.requests.map((request: Json) => [request.id, request.model?.image ?? null]), [[modelId, `wife/${modelId}/cover.png`], [milkId, null]]);
    assert.equal(await readFile(join(fixture.dayDirectory, 'wife', modelId, 'cover.png'), 'utf8'), 'PNG', 'the cover moves with the model\'s message');
    assert.deepEqual(split.problems, []);
  });
});
