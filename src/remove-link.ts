import { lstatSync, readlinkSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';

const USAGE = 'Usage: remove-link <path>...\nRemoves junctions and symbolic links without touching their targets; refuses anything else.';

function nativePath(value: string): string {
  const gitBash = process.platform === 'win32' ? /^\/([A-Za-z])(?:\/(.*))?$/u.exec(value) : null;
  const native = gitBash ? `${gitBash[1]}:/${gitBash[2] ?? ''}` : value;
  // A trailing separator makes the file system resolve the link and inspect its target instead.
  return native.length > path.parse(native).root.length ? native.replace(/[\\/]+$/u, '') : native;
}

/** Removes one junction or symbolic link, never its target, and returns what it pointed to. */
export function removeLink(value: string): string {
  const link = nativePath(value);
  let stats;
  try {
    stats = lstatSync(link);
  } catch {
    throw new Error(`${value} does not exist.`);
  }
  // Node reports both junctions and symbolic links as symbolic links; other reparse points are refused.
  if (!stats.isSymbolicLink()) throw new Error(`${value} is not a junction or symbolic link; remove-link removes only links.`);
  const target = readlinkSync(link);
  // Windows removes a directory link with RemoveDirectory and a file link with DeleteFile; both drop only the link.
  try {
    rmdirSync(link);
  } catch {
    unlinkSync(link);
  }
  if (lstatSync(link, { throwIfNoEntry: false })) throw new Error(`${value} is still present after removal.`);
  return target;
}

if (import.meta.main) {
  const paths = process.argv.slice(2);
  if (paths.length === 0 || paths.some(value => value === '-h' || value === '--help')) {
    console.error(USAGE);
    process.exit(paths.length === 0 ? 2 : 0);
  }
  let failed = false;
  for (const value of paths) {
    try {
      console.log(`Removed link ${value} (target kept: ${removeLink(value)})`);
    } catch (error) {
      failed = true;
      console.error(`remove-link: ${(error as Error).message}`);
    }
  }
  process.exit(failed ? 1 : 0);
}
