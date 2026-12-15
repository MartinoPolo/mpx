import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

interface Entry {
  destination: string;
  status: 'installed' | 'planned' | 'unchanged' | 'conflict';
  diagnostic?: string;
}

const definitions = new Map<string, { matcher?: string; timeout: number }>([
  ['PreToolUse', { matcher: '^(Bash|PowerShell|exec_command|shell_command|Write|Edit|MultiEdit|NotebookEdit|apply_patch)$', timeout: 40 }],
  ['PostToolUse', { matcher: '^(Write|Edit|MultiEdit|NotebookEdit|apply_patch)$', timeout: 6 }],
  ['SessionStart', { matcher: '^(startup|resume|clear|compact)$', timeout: 15 }],
  ['UserPromptSubmit', { timeout: 15 }],
  ['Stop', { timeout: 15 }],
]);

export async function statIfPresent(file: string) {
  return lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

export async function checkDirectory(directory: string): Promise<void> {
  const parent = path.dirname(directory);
  if (parent !== directory) await checkDirectory(parent);
  const info = await statIfPresent(directory);
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error('Expected physical directory: ' + directory);
}

async function currentFile(file: string) {
  await checkDirectory(path.dirname(file));
  const info = await statIfPresent(file);
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 2 * 1024 * 1024) {
    throw new Error('Expected a bounded, unlinked physical file');
  }
  return { bytes: await readFile(file), mode: info.mode & 0o777 };
}

async function bootstrap(root: string): Promise<string> {
  const loader = path.join(root, 'node_modules/tsx/dist/esm/api/index.mjs');
  const source = path.join(root, 'src/codex-hooks.ts');
  const config = path.join(root, 'tsconfig.json');
  for (const file of [loader, source, config]) {
    if (!(await statIfPresent(file))?.isFile()) throw new Error('Missing MPX hook dependency: ' + file);
  }
  const literal = (value: string) => value.replaceAll('\\', '/').replaceAll("'", "\\'");
  const gitBin = process.env.MPX_APPS && literal(path.join(process.env.MPX_APPS, 'Git/bin'));
  const gitPath = gitBin ? `  // Codex's core PATH resolves system bash before the installed Git Bash.
  if (process.platform === 'win32' && existsSync('${gitBin}/bash.exe')) {
    const key = Object.keys(process.env).find(name => name.toLowerCase() === 'path') ?? 'PATH';
    process.env[key] = \`${gitBin.replaceAll('`', '\\`').replaceAll('${', '\\${')};\${process.env[key] ?? ''}\`;
  }
` : '';
  return `// MPX-owned Codex transport; policy remains in the MPX checkout.
import { existsSync } from 'node:fs';
const expected = process.argv[2];
try {
${gitPath}  let input = '';
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 1024 * 1024) throw new Error('Hook input exceeds limit');
    input += chunk;
  }
  const event = JSON.parse(input);
  if (!event || typeof event !== 'object' || event.hook_event_name !== expected) throw new Error('Hook event mismatch');
  const { tsImport } = await import('${literal(pathToFileURL(loader).href)}');
  const { handleCodexHook } = await tsImport('${literal(pathToFileURL(source).href)}', { parentURL: import.meta.url, tsconfig: '${literal(config)}' });
  const result = await handleCodexHook(event);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
} catch {
  if (expected === 'PreToolUse') {
    process.stderr.write('MPX safeguard infrastructure failed; affected tool invocation blocked.\\n');
    process.exitCode = 2;
  } else {
    process.stderr.write('MPX hook unavailable; native operation continues.\\n');
  }
}
`;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Expected a Codex hook object');
  return value as Record<string, unknown>;
}

function mergeHooks(before: Buffer | undefined, script: string): string | undefined {
  let parsed: unknown = {};
  if (before) {
    try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(before)); }
    catch { throw new Error('Invalid Codex hooks JSON'); }
  }
  const settings = object(parsed);
  if (!Object.hasOwn(settings, 'hooks')) settings.hooks = {};
  const hooks = object(settings.hooks);
  const found = new Set<string>();
  const argumentsFor = (event: string) => `"${script}" ${event}`;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) throw new Error('Expected an array of Codex matcher groups');
    for (const value of groups) {
      const group = object(value);
      if (!Array.isArray(group.hooks)) throw new Error('Expected an array of Codex hook handlers');
      for (const handler of group.hooks) {
        const { type, command, commandWindows, async } = object(handler);
        if (![command, commandWindows].some(text => typeof text === 'string' && /mpx-runtime\.mjs/i.test(text))) continue;
        const expected = definitions.get(event);
        const suffix = ' ' + argumentsFor(event);
        // Keep a trusted command pinned to an earlier Windows Node installation.
        const existingWindows = typeof commandWindows === 'string' && commandWindows.endsWith(suffix)
          && /^(?:"[a-z]:\/[^"]*\/node\.exe"|[a-z]:\/[^\s"]*\/node\.exe)$/i.test(commandWindows.slice(0, -suffix.length));
        if (!expected || found.has(event) || type !== 'command' || async || group.matcher !== expected.matcher ||
            command !== 'node' + suffix || (commandWindows !== undefined && !existingWindows)) {
          throw new Error('Conflicting or duplicate MPX hook registration: ' + event);
        }
        found.add(event);
      }
    }
  }
  if (found.size === definitions.size) return;
  const node = realpathSync(process.execPath).replaceAll('\\', '/');
  for (const [event, { matcher, timeout }] of definitions) {
    if (found.has(event)) continue;
    const args = argumentsFor(event);
    const commandWindows = process.platform === 'win32' ? `${/\s/.test(node) ? `"${node}"` : node} ${args}` : undefined;
    const groups = (hooks[event] ??= []) as unknown[];
    groups.push({ matcher, hooks: [{ type: 'command', command: 'node ' + args, commandWindows, timeout }] });
  }
  return JSON.stringify(settings, null, 2) + '\n';
}

async function writeRegistration(file: string, before: Awaited<ReturnType<typeof currentFile>>, content: string) {
  await checkDirectory(path.dirname(file));
  if (!before) {
    await writeFile(file, content, { flag: 'wx' });
    return;
  }
  const temporary = file + '.mpx-' + randomUUID();
  await writeFile(temporary, content, { flag: 'wx', mode: before.mode });
  try {
    if (!(await currentFile(file))?.bytes.equals(before.bytes)) throw new Error('Codex hooks changed during sync');
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function syncCodexHooks(root: string, home: string, preview: boolean): Promise<{ ok: boolean; entries: Entry[] }> {
  const script: Entry = { destination: path.join(home, 'hooks/mpx-runtime.mjs'), status: 'planned' };
  const registration: Entry = { destination: path.join(home, 'hooks.json'), status: 'planned' };
  const entries = [script, registration];
  let active = script;
  try {
    if (!path.isAbsolute(root) || !path.isAbsolute(home) || /["\r\n$`%]/.test(home) || /[\r\n]/.test(root)) {
      throw new Error('Expected absolute paths suitable for Codex hook commands');
    }
    const source = await bootstrap(root);
    const installed = await currentFile(script.destination);
    if (installed) {
      const normalized = installed.bytes.toString('utf8').replaceAll('\r\n', '\n').replace(/file:\/\/(?=[a-z]:\/)/gi, 'file:///');
      if (normalized !== source) throw new Error('Existing Codex hook bootstrap differs from MPX');
      script.status = 'unchanged';
    }
    active = registration;
    const before = await currentFile(registration.destination);
    const next = mergeHooks(before?.bytes, script.destination.replaceAll('\\', '/'));
    if (!next) registration.status = 'unchanged';
    else registration.diagnostic = 'Review and trust the new MPX hooks in Codex with /hooks.';
    if (!preview) {
      if (!installed) {
        active = script;
        const directory = path.dirname(script.destination);
        await checkDirectory(directory);
        await mkdir(directory, { recursive: true });
        await writeRegistration(script.destination, undefined, source);
        script.status = 'installed';
      }
      if (next) {
        active = registration;
        await writeRegistration(registration.destination, before, next);
        registration.status = 'installed';
      }
    }
    return { ok: true, entries };
  } catch (error) {
    active.status = 'conflict';
    active.diagnostic = error instanceof Error ? error.message : String(error);
    return { ok: false, entries };
  }
}
