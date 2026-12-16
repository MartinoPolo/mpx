import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClaudeHookInput, ClaudeHookResult } from './claude-hooks.js';
import { machineRootContext } from './context.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function windowsShellContext(env: NodeJS.ProcessEnv, platform = process.platform): string | undefined {
  if (platform !== 'win32' || !env.SystemRoot) return;
  const shell = path.win32.join(env.SystemRoot, 'System32', 'cmd.exe');
  const cache = env.USERPROFILE && path.win32.join(env.USERPROFILE, 'AppData', 'Local', 'node', 'corepack');
  return [
    `Windows: use exec_command with shell=${JSON.stringify(shell)}, login=false for Git, Node and local tools or after PowerShell registry errors. Specify shell="pwsh" explicitly for PowerShell so safeguards parse assignments correctly.`,
    cache && !env.COREPACK_HOME && existsSync(path.join(cache, 'v1', 'pnpm'))
      ? 'The existing pnpm cache is available to cmd.exe via set "COREPACK_HOME=%USERPROFILE%\\AppData\\Local\\node\\corepack" && pnpm.cmd run <script>.'
      : '',
  ].filter(Boolean).join(' ');
}

/** Codex uses command for patches and cmd/workdir for raw unified-exec arguments. */
export function normalizeCodexHook(event: ClaudeHookInput): ClaudeHookInput {
  const input = { ...(event.tool_input ?? {}) };
  let name = event.tool_name;
  if (['exec_command', 'shell_command'].includes(name ?? '')) {
    const shell = typeof input.shell === 'string' ? path.win32.basename(input.shell) : '';
    name = /^(?:pwsh|powershell)(?:\.exe)?$/i.test(shell) ? 'PowerShell' : 'Bash';
  }
  if (['apply_patch', 'ApplyPatch'].includes(name ?? '')) {
    input.patch ??= input.command ?? input.input;
  } else if (['Bash', 'bash', 'PowerShell', 'powershell'].includes(name ?? '')) {
    input.command ??= input.cmd;
  }
  const directory = input.workdir ?? input.cwd;
  return { ...event, tool_name: name, tool_input: input, cwd: typeof directory === 'string' ? path.resolve(event.cwd ?? process.cwd(), directory) : event.cwd };
}

export async function handleCodexHook(event: ClaudeHookInput, contentRoot = root, env = process.env): Promise<ClaudeHookResult> {
  if (event.hook_event_name === 'UserPromptSubmit') {
    const { claudeLedgerContext } = await import('./hitl-ledger.js');
    const ledger = await claudeLedgerContext({ session_id: event.session_id });
    if (!ledger) return { code: 0, stdout: '', stderr: '' };
    const additionalContext = ledger;
    const stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: event.hook_event_name, additionalContext } });
    return { code: 0, stdout, stderr: '' };
  }
  if (event.hook_event_name !== 'SessionStart') {
    const { handleClaudeHook } = await import('./claude-hooks.js');
    // The questions file beside a native transcript belongs to Claude's status line.
    const input = event.hook_event_name === 'Stop' ? { ...event, transcript_path: undefined } : normalizeCodexHook(event);
    return handleClaudeHook(input, contentRoot, env);
  }
  const result: ClaudeHookResult = { code: 0, stdout: '', stderr: '' };
  const context: string[] = [];
  try {
    context.push((await readFile(path.join(contentRoot, 'content/instructions/shared/RESPONSE.md'), 'utf8')).trim());
  } catch { result.stderr = 'MPX response guidance unavailable.\n'; }
  const shell = windowsShellContext(env);
  if (shell) context.push(shell);
  context.push('During native compaction preserve active instructions, unresolved numbered questions verbatim, pending jobs and handles, key decisions and reasons, failed approaches, critical files and verified next steps. Follow user compaction instructions first.');
  const roots = machineRootContext(env);
  if (roots) context.push(roots);
  if (context.length) result.stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context.join('\n\n') } });
  return result;
}
