import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { UserConfig } from './contracts.js';

const PI_STATUS_FILE = 'orca-agent-status.ts';
const PI_FILES = [
  PI_STATUS_FILE,
  'orca-prefill.ts',
  'orca-titlebar-spinner.ts',
] as const;
const PI_MARKER = Buffer.from('@orca-managed-pi-extension');
const EXTENSION_LIMIT = 4 * 1024 * 1024;

export type OrcaMirrorStatus =
  | 'unchanged'
  | 'would-create'
  | 'would-update'
  | 'created'
  | 'updated'
  | 'conflict'
  | 'skipped'
  | 'failed';

export interface OrcaMirrorEntry {
  source: string;
  destination: string;
  status: OrcaMirrorStatus;
  error?: string;
}

export interface OrcaMirrorResult {
  ok: boolean;
  preview: boolean;
  results: OrcaMirrorEntry[];
}

type Root = { physical: string };
type Snapshot = { exists: false } | { exists: true; bytes: Buffer };

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function accountRoot(configured: string): Promise<Root> {
  const entry = await lstat(configured);
  if (!entry.isDirectory() && !entry.isSymbolicLink()) throw new Error('account root is not a directory');
  const physical = await realpath(configured);
  if (!(await stat(physical)).isDirectory()) throw new Error('account root is not a directory');
  return { physical: path.normalize(physical) };
}

function child(root: Root, relative: string): string {
  const candidate = path.resolve(root.physical, relative);
  const relation = path.relative(root.physical, candidate);
  if (relation === '..' || relation.startsWith(`..${path.sep}`) || path.isAbsolute(relation)) {
    throw new Error('path leaves account root');
  }
  return candidate;
}

async function validateParents(root: Root, relative: string): Promise<'present' | 'missing'> {
  const parent = path.dirname(relative);
  if (parent === '.') return 'present';
  let current = root.physical;
  for (const part of parent.split(/[\\/]+/).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const entry = await lstat(current);
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('unsafe path ancestry');
    } catch (error) {
      if (missing(error)) return 'missing';
      throw error;
    }
  }
  return 'present';
}

function sameFileObservation(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs;
}

async function boundedFile(root: Root, relative: string, limit: number): Promise<Snapshot> {
  child(root, relative);
  if (await validateParents(root, relative) === 'missing') return { exists: false };
  const file = child(root, relative);
  let entry;
  try {
    entry = await lstat(file);
  } catch (error) {
    if (missing(error)) return { exists: false };
    throw error;
  }
  if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('path is not a regular file');

  const handle = await open(file, 'r');
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > limit || !sameFileObservation(entry, opened)) {
      throw new Error('file is unavailable, too large, or changed');
    }
    const bytes = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const observed = await handle.stat();
    const after = await lstat(file);
    if (offset > limit || offset !== opened.size || !observed.isFile() ||
      !after.isFile() || after.isSymbolicLink() ||
      !sameFileObservation(opened, observed) || !sameFileObservation(observed, after)) {
      throw new Error('path changed while reading');
    }
    return { exists: true, bytes: bytes.subarray(0, offset) };
  } finally {
    await handle.close();
  }
}

async function ensureExtensionDirectory(root: Root): Promise<void> {
  const directory = child(root, 'extensions');
  try {
    const entry = await lstat(directory);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('unsafe extensions directory');
    return;
  } catch (error) {
    if (!missing(error)) throw error;
  }
  await mkdir(directory);
  const created = await lstat(directory);
  if (!created.isDirectory() || created.isSymbolicLink()) throw new Error('unsafe extensions directory');
}

async function stillMatches(root: Root, relative: string, expected: Snapshot, limit: number): Promise<boolean> {
  const current = await boundedFile(root, relative, limit);
  if (!expected.exists || !current.exists) return expected.exists === current.exists;
  return expected.bytes.equals(current.bytes);
}

async function atomicWrite(
  root: Root,
  relative: string,
  bytes: Buffer,
  expected: Snapshot,
  limit: number,
): Promise<void> {
  if (relative.startsWith(`extensions${path.sep}`) || relative.startsWith('extensions/')) {
    await ensureExtensionDirectory(root);
  }
  if (await validateParents(root, relative) !== 'present') throw new Error('destination parent is missing');
  const destination = child(root, relative);
  const temporary = path.join(path.dirname(destination), `.orca-mirror-${randomUUID()}.tmp`);
  let created = false;
  let moved = false;
  try {
    const handle = await open(temporary, 'wx');
    created = true;
    try { await handle.writeFile(bytes); }
    finally { await handle.close(); }
    if (!await stillMatches(root, relative, expected, limit)) {
      throw new Error('destination changed concurrently');
    }
    if (await validateParents(root, relative) !== 'present') throw new Error('destination path became unsafe');
    await rename(temporary, destination);
    moved = true;
  } finally {
    if (created && !moved) {
      try { await unlink(temporary); }
      catch (error) {
        if (!missing(error)) throw new Error('temporary file cleanup failed');
      }
    }
  }
}

function failed(source: string, destination: string, error: string): OrcaMirrorEntry {
  return { source, destination, status: 'failed', error };
}

async function mirrorPi(config: UserConfig, preview: boolean): Promise<OrcaMirrorEntry[]> {
  const sourceBase = config.accounts.personal.pi;
  const destinationBase = config.accounts.work.pi;
  let sourceRoot: Root;
  let destinationRoot: Root;
  try { sourceRoot = await accountRoot(sourceBase); }
  catch { return PI_FILES.map(name => failed(path.join(sourceBase, 'extensions', name), path.join(destinationBase, 'extensions', name), 'personal Pi account root is unavailable')); }
  try { destinationRoot = await accountRoot(destinationBase); }
  catch { return PI_FILES.map(name => failed(path.join(sourceBase, 'extensions', name), path.join(destinationBase, 'extensions', name), 'work Pi account root is unavailable')); }

  const results: OrcaMirrorEntry[] = [];
  for (const name of PI_FILES) {
    const source = path.join(sourceBase, 'extensions', name);
    const destination = path.join(destinationBase, 'extensions', name);
    try {
      const sourceSnapshot = await boundedFile(sourceRoot, path.join('extensions', name), EXTENSION_LIMIT);
      if (!sourceSnapshot.exists && name !== PI_STATUS_FILE) {
        results.push({ source, destination, status: 'skipped', error: 'optional Pi source extension is not installed; destination preserved' });
        continue;
      }
      if (!sourceSnapshot.exists || !sourceSnapshot.bytes.includes(PI_MARKER)) {
        results.push(failed(source, destination, 'managed Pi source extension is missing or invalid'));
        continue;
      }
      const target = await boundedFile(destinationRoot, path.join('extensions', name), EXTENSION_LIMIT);
      if (target.exists && !target.bytes.includes(PI_MARKER)) {
        results.push({ source, destination, status: 'conflict', error: 'destination Pi extension is user-owned' });
        continue;
      }
      if (target.exists && target.bytes.equals(sourceSnapshot.bytes)) {
        results.push({ source, destination, status: 'unchanged' });
        continue;
      }
      const kind = target.exists ? 'update' : 'create';
      if (!preview) await atomicWrite(destinationRoot, path.join('extensions', name), sourceSnapshot.bytes, target, EXTENSION_LIMIT);
      results.push({ source, destination, status: preview ? `would-${kind}` : `${kind}d` } as OrcaMirrorEntry);
    } catch {
      results.push(failed(source, destination, 'Pi extension could not be safely mirrored'));
    }
  }
  return results;
}

/** Mirrors Orca's Pi extensions from the personal to the work Pi root. Orca installs its Claude hooks
 * into every Claude launch profile root itself. Preview by default; writes only when preview is false. */
export async function mirrorOrcaHooks(
  config: UserConfig,
  options: { preview?: boolean } = {},
): Promise<OrcaMirrorResult> {
  const preview = options.preview !== false;
  const results = await mirrorPi(config, preview);
  return {
    ok: results.every(entry => entry.status !== 'failed' && entry.status !== 'conflict'),
    preview,
    results,
  };
}
