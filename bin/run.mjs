// Starts an MPX entry point from its bundle in dist/, or from src/ through tsx when the bundle is missing or older
// than the source. Opening one file instead of about a hundred matters where antivirus scans every open.
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [entry, ...entryArguments] = process.argv.slice(2);
if (!entry) throw new Error('Usage: node bin/run.mjs <entry> [arguments...]');

function isBundleCurrent(bundle) {
  const built = statSync(bundle, { throwIfNoEntry: false })?.mtimeMs;
  if (built === undefined) return false;
  const sources = readdirSync(path.join(root, 'src'), { recursive: true }).map(file => path.join(root, 'src', file));
  return [path.join(root, 'pnpm-lock.yaml'), ...sources].every(file => statSync(file).mtimeMs <= built);
}

const bundle = path.join(root, 'dist', `${entry}.mjs`);
const useBundle = isBundleCurrent(bundle);
const target = useBundle ? bundle : path.join(root, 'src', `${entry}.ts`);
if (!useBundle) (await import('tsx/esm/api')).register();
// Entry points recognize a direct start by comparing argv[1] with their own location.
process.argv = [process.argv[0], target, ...entryArguments];
await import(pathToFileURL(target).href);
