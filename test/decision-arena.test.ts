import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const arenaScript = resolve('content/skills/decision-arena/scripts/arena.mjs');

type Run = { exitCode: number; stdout: string; stderr: string };
type Fixture = { arenaFolder: string; projects: string; run: (commandArguments: string[], description?: unknown, environment?: Record<string, string>) => Promise<Run> };

// The app's checkout: its arena:validate rejects an arena titled "Rejected" and otherwise reports it valid.
async function writeFakeApp(projects: string): Promise<void> {
  const app = join(projects, 'alfred-control-center');
  await mkdir(app, { recursive: true });
  await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'fake-app', private: true, scripts: { 'arena:validate': 'node validate.mjs' } }));
  await writeFile(
    join(app, 'validate.mjs'),
    [
      `import { readFileSync } from 'node:fs';`,
      `const arena = JSON.parse(readFileSync(process.argv[2], 'utf8'));`,
      `if (arena.title === 'Rejected') { console.log('Invalid: arena.title is rejected.'); process.exit(1); }`,
      'console.log(`Valid: revision ${arena.revision}, ${arena.items.length} items.`);',
    ].join('\n'),
  );
}

async function withArena(use: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'mpx-decision-arena-'));
  const projects = join(root, 'projects');
  const arenaFolder = join(root, 'arena');
  const run = (commandArguments: string[], description?: unknown, environment: Record<string, string> = {}) =>
    new Promise<Run>((done) => {
      const child = execFile(process.execPath, [arenaScript, ...commandArguments], { env: { ...process.env, MPX_PROJECTS: projects, ...environment }, timeout: 60_000 }, (error, stdout, stderr) => {
        done({ exitCode: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout, stderr });
      });
      child.stdin?.end(description === undefined ? '' : JSON.stringify(description));
    });
  try {
    await writeFakeApp(projects);
    await use({ arenaFolder, projects, run });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const readArena = async (arenaFolder: string) => JSON.parse(await readFile(join(arenaFolder, 'arena.json'), 'utf8'));

const FIRST_DESCRIPTION = {
  title: 'Pick the intro take',
  kind: 'audio',
  items: [
    { title: 'Intro, take 1', media: 'one.wav', options: ['Keep', { label: 'Delete', deletes: true }], recommendation: { option: 'Keep', reason: 'Cleanest.' } },
    { id: 'two', title: 'Intro, take 2', media: 'two.wav', options: ['Keep', 'Redo'] },
  ],
};

test('write creates revision 1 with ids from titles and labels and prints the HITL link', async () => {
  await withArena(async ({ arenaFolder, run }) => {
    const result = await run(['write', arenaFolder], FIRST_DESCRIPTION);
    assert.equal(result.exitCode, 0, result.stderr);
    const arenaFile = join(arenaFolder, 'arena.json');
    assert.match(result.stdout, /Valid: revision 1, 2 items\./);
    assert.ok(result.stdout.includes(`Arena: ${arenaFile}`));
    assert.ok(result.stdout.includes(`HITL link: 🗳️ [Decision Arena: Pick the intro take](${arenaFile.replaceAll('\\', '/')})`));
    assert.deepEqual(await readArena(arenaFolder), {
      revision: 1,
      title: 'Pick the intro take',
      kind: 'audio',
      items: [
        {
          id: 'intro-take-1',
          title: 'Intro, take 1',
          media: 'one.wav',
          options: [{ id: 'keep', label: 'Keep' }, { id: 'delete', label: 'Delete', deletes: true }],
          recommendation: { option: 'keep', reason: 'Cleanest.' },
        },
        { id: 'two', title: 'Intro, take 2', media: 'two.wav', options: [{ id: 'keep', label: 'Keep' }, { id: 'redo', label: 'Redo' }] },
      ],
    });
  });
});

test('an update keeps item ids, answers notes where they were written, adds, changes and removes items', async () => {
  await withArena(async ({ arenaFolder, run }) => {
    assert.equal((await run(['write', arenaFolder], FIRST_DESCRIPTION)).exitCode, 0);
    const note = (id: string) => ({ id, kind: 'question', text: 'Why?', needsReply: true, createdAt: '2026-12-14T10:00:00.000Z' });
    const answer = (id: string, notes: unknown[]) => ({ id, choice: 'keep', state: 'answered', favourite: false, markedForDeletion: false, removedByAgent: false, notes, updatedAt: '2026-12-14T10:00:00.000Z' });
    await writeFile(
      join(arenaFolder, 'responses.json'),
      JSON.stringify({ arena: 'a', revision: 1, savedAt: '2026-12-14T10:00:00.000Z', notes: [note('n9')], items: [answer('intro-take-1', [note('n1')]), answer('gone', [])] }),
    );
    const result = await run(['write', arenaFolder], {
      replies: [{ to: 'n1', text: 'It breathes cleanest.' }, { to: 'n9', text: 'Take 3 is added.' }],
      items: [{ id: 'intro-take-1', detail: 'Recorded first.' }, { title: 'Intro, take 1', media: 'three.wav' }, { title: 'Gone' }],
      remove: ['two'],
    });
    assert.equal(result.exitCode, 0, result.stderr);
    const arena = await readArena(arenaFolder);
    assert.equal(arena.revision, 2);
    assert.deepEqual(arena.replies, [{ to: 'n9', text: 'Take 3 is added.' }]);
    assert.deepEqual(arena.items.map((item: { id: string }) => item.id), ['intro-take-1', 'intro-take-1-2', 'gone-2']);
    assert.deepEqual(arena.items[0], {
      ...FIRST_DESCRIPTION.items[0],
      id: 'intro-take-1',
      detail: 'Recorded first.',
      options: [{ id: 'keep', label: 'Keep' }, { id: 'delete', label: 'Delete', deletes: true }],
      recommendation: { option: 'keep', reason: 'Cleanest.' },
      replies: [{ to: 'n1', text: 'It breathes cleanest.' }],
    });

    const conflicting = await run(['write', arenaFolder], { items: [{ id: 'gone-2', title: 'Back' }], remove: ['gone-2'] });
    assert.equal(conflicting.exitCode, 1);
    assert.match(conflicting.stderr, /both removes and describes item gone-2/);
  });
});

test('a rejected revision keeps the previous arena.json, and a first rejected one writes nothing', async () => {
  await withArena(async ({ arenaFolder, run }) => {
    const first = await run(['write', arenaFolder], { ...FIRST_DESCRIPTION, title: 'Rejected' });
    assert.equal(first.exitCode, 1);
    assert.match(first.stderr, /Invalid: arena\.title is rejected\.\nWrote nothing/);
    assert.equal(await stat(join(arenaFolder, 'arena.json')).catch(() => null), null);

    assert.equal((await run(['write', arenaFolder], FIRST_DESCRIPTION)).exitCode, 0);
    const rejected = await run(['write', arenaFolder], { title: 'Rejected' });
    assert.equal(rejected.exitCode, 1);
    assert.match(rejected.stderr, /Kept revision 1/);
    const arena = await readArena(arenaFolder);
    assert.equal(arena.revision, 1);
    assert.equal(arena.title, 'Pick the intro take');
  });
});

test('write names a missing app checkout and an unknown description field without writing', async () => {
  await withArena(async ({ arenaFolder, projects, run }) => {
    const unknown = await run(['write', arenaFolder], { tittle: 'Typo' });
    assert.equal(unknown.exitCode, 1);
    assert.match(unknown.stderr, /Unknown description fields tittle/);

    await rm(join(projects, 'alfred-control-center'), { recursive: true });
    const missing = await run(['write', arenaFolder], FIRST_DESCRIPTION);
    assert.equal(missing.exitCode, 1);
    assert.match(missing.stderr, /No Alfred Control Center checkout at .*alfred-control-center/);
    assert.equal(await stat(join(arenaFolder, 'arena.json')).catch(() => null), null);
  });
});

test('responses lists each answer by its option label with its notes', async () => {
  await withArena(async ({ arenaFolder, run }) => {
    assert.equal((await run(['write', arenaFolder], FIRST_DESCRIPTION)).exitCode, 0);
    await writeFile(
      join(arenaFolder, 'responses.json'),
      JSON.stringify({
        arena: 'a',
        revision: 1,
        savedAt: '2026-12-14T10:00:00.000Z',
        notes: [],
        items: [
          { id: 'intro-take-1', choice: 'delete', state: 'overridden', favourite: false, markedForDeletion: true, removedByAgent: false, notes: [{ id: 'n1', kind: 'command', text: 'Cut it.', needsReply: false, createdAt: '2026-12-14T10:00:00.000Z' }], updatedAt: '2026-12-14T10:00:00.000Z' },
        ],
      }),
    );
    const result = await run(['responses', arenaFolder]);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /- intro-take-1 Intro, take 1: Delete \(overridden, marked for deletion, not authorized\)\n {2}command n1: Cut it\./);
  });
});

test('recycle refuses a file that is not marked or changed since the authorization', async () => {
  await withArena(async ({ arenaFolder, run }) => {
    await mkdir(arenaFolder, { recursive: true });
    const media = join(arenaFolder, 'one.wav');
    await writeFile(media, 'placeholder');
    await writeFile(join(arenaFolder, 'two.wav'), 'placeholder');
    assert.equal((await run(['write', arenaFolder], FIRST_DESCRIPTION)).exitCode, 0);
    const { size, mtime } = await stat(media);
    const placeholderHash = createHash('sha256').update('placeholder').digest('hex');
    const recycle = (item: string, filePath: string, fileSize: number, sha256 = placeholderHash) =>
      run(['recycle', arenaFolder, '--item', item, '--path', filePath, '--size', String(fileSize), '--modified', mtime.toISOString(), '--sha256', sha256]);

    assert.match((await recycle('intro-take-1', media, size)).stderr, /not marked for deletion/);
    await writeFile(
      join(arenaFolder, 'responses.json'),
      JSON.stringify({ arena: 'a', revision: 1, savedAt: '2026-12-14T10:00:00.000Z', notes: [], items: [{ id: 'intro-take-1', choice: 'delete', state: 'overridden', favourite: false, markedForDeletion: true, removedByAgent: false, notes: [], updatedAt: '2026-12-14T10:00:00.000Z' }] }),
    );
    assert.match((await recycle('intro-take-1', join(arenaFolder, 'two.wav'), size)).stderr, /not item intro-take-1's own file/);
    const resized = await recycle('intro-take-1', media, size + 1);
    assert.equal(resized.exitCode, 1);
    assert.match(resized.stderr, /changed since the owner authorized deleting it \(now \d+ bytes/);
    const rehashed = await recycle('intro-take-1', media, size, createHash('sha256').update('other').digest('hex'));
    assert.equal(rehashed.exitCode, 1);
    assert.match(rehashed.stderr, new RegExp(`changed since the owner authorized deleting it \\(now SHA-256 ${placeholderHash}\\)`));
    assert.equal(await readFile(media, 'utf8'), 'placeholder');
    const withoutHash = await run(['recycle', arenaFolder, '--item', 'intro-take-1', '--path', media, '--size', String(size), '--modified', mtime.toISOString()]);
    assert.equal(withoutHash.exitCode, 2);
  });
});
