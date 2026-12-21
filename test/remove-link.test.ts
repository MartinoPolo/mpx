import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { removeLink } from '../src/remove-link.js';

void test('remove-link removes only a junction or symbolic link and refuses anything else', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mpx-remove-link-'));
  try {
    const target = path.join(root, 'target');
    mkdirSync(target);
    writeFileSync(path.join(target, 'kept.txt'), 'kept');
    const link = path.join(root, 'link');
    symlinkSync(target, link, 'junction');
    assert.match(removeLink(`${link}${path.sep}`), /target$/u);
    assert.equal(existsSync(link), false);
    assert.equal(readFileSync(path.join(target, 'kept.txt'), 'utf8'), 'kept');
    assert.throws(() => removeLink(target), /not a junction or symbolic link/u);
    assert.throws(() => removeLink(path.join(target, 'kept.txt')), /not a junction or symbolic link/u);
    assert.throws(() => removeLink(link), /does not exist/u);
    assert.equal(existsSync(path.join(target, 'kept.txt')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
