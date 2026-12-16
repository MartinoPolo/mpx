import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, readlink, rename, symlink, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { UserConfig } from './contracts.js';
import { checkDirectory, statIfPresent, syncCodexHooks } from './codex-registration.js';

type Status = 'unchanged' | 'planned' | 'installed' | 'conflict';
interface Entry {
  destination: string;
  source?: string;
  status: Status;
  diagnostic?: string;
}

function samePath(left: string, right: string) {
  return path.relative(left, right) === '';
}

export async function codexEnrolled(root: string, config?: UserConfig, userHome = homedir()) {
  if (config?.accounts.personal.codex || config?.accounts.work.codex) return true;
  const instructions = path.join(userHome, '.codex/AGENTS.md');
  if (!(await statIfPresent(instructions))?.isSymbolicLink()) return false;
  const target = path.resolve(path.dirname(instructions), await readlink(instructions));
  return ['pi', 'codex'].some(harness => samePath(target, path.join(root, 'dist', harness, 'instructions/shared/AGENTS.md')));
}

async function inspect(root: string, destination: string, source?: string): Promise<Entry> {
  const entry: Entry = { destination, source, status: 'planned' };
  const existing = await statIfPresent(destination);
  if (!existing) return entry;
  const name = path.basename(destination);
  if (existing.isSymbolicLink()) {
    const target = path.resolve(path.dirname(destination), await readlink(destination));
    if (source && samePath(target, source)) return { ...entry, status: 'unchanged' };
    if (!source && name.endsWith('.toml') && samePath(target, path.join(root, 'dist/codex/agents', name))) return entry;
    const legacy = name === 'AGENTS.md'
      ? [path.join(root, 'dist/pi/instructions/shared/AGENTS.md')]
      : ['development', 'personal'].map(pack => path.join(root, 'dist/packs', pack, 'pi/skills', name));
    if (legacy.some(file => samePath(file, target))) return entry;
  } else if (existing.isFile() && existing.size < 1024 * 1024 && name.endsWith('.toml')) {
    const header = (await readFile(destination, 'utf8')).split(/\r?\n/, 1)[0];
    if (header === '# MPX-owned Codex adapter generated from the Pi build.') return entry;
  }
  return { ...entry, status: 'conflict', diagnostic: 'preserved an unmanaged entry' };
}

async function install(root: string, entry: Entry) {
  const { destination, source } = entry;
  const directory = path.dirname(destination);
  await checkDirectory(directory);
  await mkdir(directory, { recursive: true });
  const previous = await inspect(root, destination, source);
  if (previous.status !== 'planned') throw new Error(`entry changed during sync: ${destination}`);
  const backup = destination + '.mpx-' + randomUUID();
  const exists = await statIfPresent(destination);
  if (exists) await rename(destination, backup);
  try {
    if (source) {
      const directoryLink = (await lstat(source)).isDirectory();
      await symlink(source, destination, directoryLink ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
    }
  } catch (error) {
    if (exists) await rename(backup, destination);
    throw error;
  }
  if (exists) await unlink(backup);
  entry.status = 'installed';
}

export async function syncCodex(
  root: string, config: UserConfig | undefined, preview = true, userHome = homedir(),
) {
  const output = path.join(root, 'dist/codex');
  const skills = path.join(userHome, '.agents/skills');
  const homes = new Set([path.join(userHome, '.codex')]);
  for (const account of ['personal', 'work'] as const) {
    const home = config?.accounts[account].codex;
    if (home && ![...homes].some(known => samePath(known, home))) homes.add(home);
  }
  const entries: Entry[] = [];
  async function add(directory: string, sourceFolder: string, names: string[], obsolete: string[]) {
    if (names.length) await checkDirectory(path.join(output, sourceFolder));
    await checkDirectory(directory);
    for (const name of names) {
      const source = path.join(output, sourceFolder, name);
      const info = await lstat(source);
      if (info.isSymbolicLink() || (sourceFolder === 'skills' ? !info.isDirectory() : !info.isFile())) {
        throw new Error(`invalid Codex projection: ${source}`);
      }
      entries.push(await inspect(root, path.join(directory, name), source));
    }
    for (const name of obsolete) {
      if (names.includes(name)) continue;
      const destination = path.join(directory, name);
      if (!await statIfPresent(destination)) continue;
      const entry = await inspect(root, destination);
      if (entry.status === 'planned') entries.push(entry);
    }
  }
  await checkDirectory(output);
  const skillNames = (await readdir(path.join(output, 'skills'))).filter(name => /^mpx-[a-z0-9-]+$/.test(name));
  if (!skillNames.length) throw new Error('incomplete Codex build');
  await add(skills, 'skills', skillNames, ['mpx-board-setup', 'mpx-handoff']);
  for (const home of homes) {
    await add(home, 'instructions/shared', ['AGENTS.md'], []);
    const agents = path.join(home, 'agents');
    await checkDirectory(agents);
    if (await statIfPresent(agents)) {
      const retired = (await readdir(agents)).filter(name => /^mpx-[a-z0-9-]+\.toml$/.test(name));
      await add(agents, 'agents', [], retired);
    }
  }
  const hooks = await Promise.all([...homes].map(home => syncCodexHooks(root, home, true)));
  const ok = entries.every(entry => entry.status !== 'conflict');
  if (ok && hooks.every(result => result.ok) && !preview) {
    for (const entry of entries) if (entry.status === 'planned') await install(root, entry);
    for (const home of homes) entries.push(...(await syncCodexHooks(root, home, false)).entries);
  } else {
    entries.push(...hooks.flatMap(result => result.entries));
  }
  return { ok: entries.every(entry => entry.status !== 'conflict'), entries };
}
