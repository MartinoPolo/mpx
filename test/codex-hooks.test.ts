import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { handleCodexHook, normalizeCodexHook, windowsShellContext } from '../src/codex-hooks.js';
import { editedPaths } from '../src/safeguards/tools.js';

test('Windows Codex sessions expose a sandbox shell without changing permission decisions', async () => {
  const env = { SystemRoot: 'C:\\Windows', COREPACK_HOME: 'managed' };
  const context = windowsShellContext(env, 'win32');
  assert.ok(context && context.includes(JSON.stringify('C:\\Windows\\System32\\cmd.exe')));
  assert.doesNotMatch(context, /COREPACK_HOME/);
  assert.equal(windowsShellContext(env, 'linux'), undefined);
  const result = await handleCodexHook({ hook_event_name: 'SessionStart' }, resolve('.'), env);
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.additionalContext.includes('cmd.exe'), process.platform === 'win32');
});

test('Codex canonical patch input blocks Windows NUL and finds edited paths', async () => {
  const patch = '*** Begin Patch\n*** Add File: nested/NUL\n+hello\n*** End Patch';
  const event = { hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: patch } };
  assert.equal(normalizeCodexHook(event).tool_input?.patch, patch);
  const normalized = normalizeCodexHook(event);
  assert.deepEqual(editedPaths({ name: normalized.tool_name!, input: normalized.tool_input!, cwd: process.cwd() }), ['nested/NUL']);
  assert.equal(JSON.parse((await handleCodexHook(event)).stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('Codex unified exec uses its actual working directory and the current shared policy', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mpx-codex-'));
  try {
    await mkdir(join(cwd, '.git'));
    await writeFile(join(cwd, 'package.json'), '{"packageManager":"pnpm@11"}');
    for (const tool_name of ['Bash', 'exec_command', 'shell_command']) {
      for (const command of ['npm install', 'git add . && git commit -m check', 'git clean -fd', 'Remove-Item src -Recurse -Force']) {
        const result = await handleCodexHook({ hook_event_name: 'PreToolUse', cwd: tmpdir(), tool_name, tool_input: { cmd: command, workdir: cwd } });
        assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'deny', `${tool_name}: ${command}`);
      }
      assert.equal((await handleCodexHook({ hook_event_name: 'PreToolUse', cwd, tool_name, tool_input: { command: 'git status --short' } })).stdout, '');
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('Codex honors explicit PowerShell shells without guessing the dialect of dynamic commands', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mpx-codex-shell-'));
  try {
    await writeFile(join(cwd, 'package.json'), '{"packageManager":"pnpm@11"}');
    const inspect = (cmd: string, shell?: string, tool_name = 'exec_command') =>
      handleCodexHook({ hook_event_name: 'PreToolUse', tool_name, tool_input: { cmd, shell }, cwd });
    const assignments = [
      '$result.result.terminals[0].PSObject.Properties.Name',
      '$window.Current.Name',
      '$env:Path = "$env:MPX_APPS\\Git\\bin;$env:Path"\npnpm.cmd test',
      "$target = Join-Path $env:MPX_APPS 'codex-cli'",
      "$file = Join-Path $env:USERPROFILE '.codex/config.toml'\nGet-Content -LiteralPath $file",
    ];
    for (const command of assignments) {
      for (const shell of ['pwsh', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'PowerShell.EXE']) {
        assert.doesNotMatch((await inspect(command, shell)).stdout, /"permissionDecision":"deny"/, command);
      }
      assert.doesNotMatch((await inspect(command, 'pwsh', 'shell_command')).stdout, /"permissionDecision":"deny"/, command);
      for (const shell of [undefined, '/usr/bin/bash', 'cmd.exe', 'other-pwsh.exe']) {
        assert.match((await inspect(command, shell)).stdout, /executable is dynamic/, command);
      }
      assert.match((await inspect(command, 'pwsh', 'Bash')).stdout, /executable is dynamic/, command);
    }
    for (const command of [
      "$target = Join-Path $env:MPX_APPS 'codex-cli'; & $target",
      '$target = & $env:TOOL',
      '& $window.Current.Name',
      '. $window.Current.Name',
      '$window.Delete()',
      '$window.Current.Name; git clean -fd',
      '$target = $(Remove-Item -Recurse -Force src)',
      '$env:Path = Remove-Item -Recurse -Force src',
      '$env:Path = "$env:MPX_APPS\\Git\\bin;$env:Path"\ngit clean -fd',
      'npm install',
    ]) {
      const result = await inspect(command, 'pwsh');
      assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'deny', command);
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('Codex keeps concise handoff and response guidance out of ordinary prompt reminders', async () => {
  const result = await handleCodexHook({ hook_event_name: 'SessionStart' }, resolve('.'), { MPX_PROJECTS: 'C:/fixture' });
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /key decisions/);
  const policy = (await readFile('content/instructions/shared/RESPONSE.md', 'utf8')).trim();
  assert.equal(context.split(policy).length, 2);
  assert.doesNotMatch(context, /## Still open/);
  assert.match(context, /C:\/fixture/);
  assert.doesNotMatch(context, /draft PR|Tool preference/);
  const style = await handleCodexHook({ hook_event_name: 'UserPromptSubmit' });
  assert.equal(style.stdout, '');
});
