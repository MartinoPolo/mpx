import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const seedScript = resolve('content/skills/instructions-arena/scripts/seed.cjs');

const draft = {
  docs: [
    {
      id: 'guide',
      title: 'Guide',
      path: 'AGENTS.md',
      sections: [
        {
          id: 'guide-rules',
          title: 'Rules',
          lines: [
            ['guide.tests', 'Run the tests.', 'new', 'Why.', null, 0],
            ['guide.lint', 'Run the linter.', 'new', 'Why.'],
          ],
        },
      ],
    },
  ],
  proposals: {
    'p.lint': {
      doc: 'guide',
      kind: 'replace',
      line: 'guide.lint',
      confidence: 'high',
      why: 'The linter has a fix mode.',
      variants: [{ label: 'Fix', text: 'Run the linter with --fix.', author: 'claude' }],
    },
  },
};

async function seedRound(roundDraft: object): Promise<{ directory: string; run: () => Promise<string> }> {
  const directory = await mkdtemp(join(tmpdir(), 'arena-seed-'));
  await writeFile(join(directory, 'draft.json'), JSON.stringify(roundDraft));
  await writeFile(join(directory, 'sources.md'), '# Sources\n');
  const run = async () => (await exec(process.execPath, [seedScript, directory, join(directory, 'out')], { timeout: 30000 })).stdout;
  return { directory, run };
}

test('seed turns proposals into open suggestions based on their line', async () => {
  const { directory, run } = await seedRound(draft);
  try {
    const listed = (await run()).trim().split('\n');
    assert.deepEqual(listed, ['docs/guide', 'proposals/p.lint', 'content/sources']);
    const proposal = JSON.parse(await readFile(join(directory, 'out', 'proposals', 'p.lint.json'), 'utf8'));
    assert.equal(proposal.v, 2);
    assert.equal(proposal.status, 'open');
    assert.equal(proposal.base, 'Run the linter.');
    assert.equal(proposal.variants[0].author, 'claude');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('seed keeps a file marked plain', async () => {
  const { directory, run } = await seedRound({ docs: [{ ...draft.docs[0], plain: true }] });
  try {
    await run();
    const guide = JSON.parse(await readFile(join(directory, 'out', 'docs', 'guide.json'), 'utf8'));
    assert.equal(guide.plain, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('seed rejects a proposal on an unknown line', async () => {
  const { directory, run } = await seedRound({ ...draft, proposals: { 'p.gone': { ...draft.proposals['p.lint'], line: 'guide.gone' } } });
  try {
    await assert.rejects(run, /Unknown line in proposal p\.gone: guide\.gone/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
