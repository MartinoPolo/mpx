import path from 'node:path';
import { inspectStaticShell, type StaticShellCommand } from './shell.js';

export interface GitInvocation { operation: string; args: string[]; cwd?: string; prefix: readonly StaticShellCommand[] }
/** The Git operation a command runs, or undefined when it does not run Git. */
export function gitCall(call: StaticShellCommand): Omit<GitInvocation, 'prefix'> & { configured: boolean } | undefined {
  if (!/(?:^|[\\/])git(?:\.exe)?$/i.test(call.words[0]?.value ?? '')) return undefined;
  let directory = call.cwd; let cursor = 1; let configured = false;
  while (call.words[cursor]?.value.startsWith('-')) {
    const word = call.words[cursor++]!;
    if (word.value === '-C') {
      const target = call.words[cursor++];
      directory = !target || target.dynamic || !directory ? undefined : path.resolve(directory, target.value);
    } else if (['-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(word.value)) {
      cursor++; directory = undefined; configured = true;
    } else if (/^--(?:git-dir|work-tree|namespace|config-env)=/.test(word.value)) { directory = undefined; configured = true; }
    else if (!['--no-pager', '--paginate', '--literal-pathspecs', '--no-optional-locks'].includes(word.value)) directory = undefined;
  }
  return { operation: call.words[cursor]?.value ?? '', args: call.words.slice(cursor + 1).map(w => w.value), cwd: directory, configured };
}
export function gitInvocations(command: string, cwd: string): { invocations: GitInvocation[]; diagnostics: readonly string[] } {
  const inspected = inspectStaticShell(command, cwd);
  const invocations: GitInvocation[] = [];
  for (const [index, call] of inspected.commands.entries()) {
    const git = gitCall(call);
    if (git) invocations.push({ operation: git.operation, args: git.args, cwd: git.cwd, prefix: inspected.commands.slice(0, index) });
  }
  return { invocations, diagnostics: inspected.diagnostics };
}
const READ_ONLY_GIT = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'remote']);
const READ_ONLY_TOOLS = new Set(['echo', 'printf', 'pwd', 'true', 'test', '[', 'head', 'tail', 'grep', 'rg', 'wc', 'sort', 'uniq', 'cut', 'cat', 'ls', 'sleep']);
/** A command that changes neither files nor repository state. */
export function readOnlyCommand(call: StaticShellCommand): boolean {
  if (call.writesFile) return false;
  const tool = call.words[0]?.value ?? '';
  if (READ_ONLY_TOOLS.has(tool)) {
    const args = call.words.slice(1);
    if (args.some(word => /[<>]/u.test(word.value))) return false;
    // sort -o and uniq's second operand write files; rg --pre runs a command on every file.
    // GNU long options accept any unambiguous prefix, so --o already means --output.
    if (tool === 'sort' && args.some(word => /^(?:-[^-]*o|--o)/u.test(word.value))) return false;
    if (tool === 'uniq' && args.filter(word => word.value === '-' || !word.value.startsWith('-')).length > 1) return false;
    if (tool === 'rg' && args.some(word => /^--pre(?:=|$)|^--search-zip$|^-z$/u.test(word.value))) return false;
    return true;
  }
  const git = gitCall(call);
  // `-c` and an alternative Git directory can run configured commands even for read-only operations.
  if (!git || git.configured || !READ_ONLY_GIT.has(git.operation)) return false;
  if (git.args.some(arg => /^--output(?:=|$)|^--ext-diff$/u.test(arg))) return false;
  return git.operation !== 'remote' || git.args.every(a => ['-v', '--verbose'].includes(a));
}
