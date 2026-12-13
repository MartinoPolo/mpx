import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClaudeHookInput, ClaudeHookResult } from './claude-hooks.js';
import { machineRootContext, STYLE_REINFORCEMENT } from './context.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function windowsShellContext(env: NodeJS.ProcessEnv, platform = process.platform): string | undefined {
  if (platform !== 'win32' || !env.SystemRoot) return;
  const shell = path.win32.join(env.SystemRoot, 'System32', 'cmd.exe');
  const cache = env.USERPROFILE && path.win32.join(env.USERPROFILE, 'AppData', 'Local', 'node', 'corepack');
  return [
    `Windows Codex sandbox: exec_command with shell=${JSON.stringify(shell)}, login=false works without PowerShell's registry initialization. Prefer this for Git, Node and local tools. If PowerShell fails at startup with exit 70 or error 1920, retry the same scoped task with this shell inside the sandbox before requesting host access.`,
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
    const ledger = await claudeLedgerContext(event);
    const additionalContext = [STYLE_REINFORCEMENT, ledger].filter(Boolean).join('\n\n');
    const stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: event.hook_event_name, additionalContext } });
    return { code: 0, stdout, stderr: '' };
  }
  if (event.hook_event_name !== 'SessionStart') {
    const { handleClaudeHook } = await import('./claude-hooks.js');
    return handleClaudeHook(normalizeCodexHook(event), contentRoot, env);
  }
  const result: ClaudeHookResult = { code: 0, stdout: '', stderr: '' };
  const context: string[] = [
    'For project decisions still needing the user at the end of a turn, finish with `# HITL`, then `## Questions` and a line per decision like `1. **Title** Context, question and recommendation.` Keep numbers unique across the thread. Carry unanswered items under `## Still open` as `1. **Title** (question)`. In that HITL section record resolutions as `Closed: 1 (reason)`. Omit empty sections. Exclude native approvals, casual follow-ups and questions you are presenting from another session.',
  ];
  const shell = windowsShellContext(env);
  if (shell) context.push(shell);
  try {
    const compact = await readFile(path.join(contentRoot, 'content/instructions/shared/COMPACT.md'), 'utf8');
    context.push(`Conversation compaction only: apply this guidance during native manual or automatic compaction. User-supplied compaction instructions take precedence; preserve native summary behavior. These instructions do not request a summary during ordinary work.\n\n${compact}`);
  } catch { result.stderr = 'MPX compaction guidance unavailable; continuing with native compaction.\n'; }
  const roots = machineRootContext(env);
  if (roots) context.push(roots);
  if (context.length) result.stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context.join('\n\n') } });
  return result;
}
