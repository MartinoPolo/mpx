import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { evaluateTool } from '../src/safeguards/tools.js';
import { handleClaudeHook, POST_COMPACTION_RESTART } from '../src/claude-hooks.js';

test('shared interception blocks NUL, dangerous commands, manager mismatches and uninspected commit mutations', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mpx-tools-'));
  const options = { isTrusted: () => false };
  try {
    await mkdir(join(cwd, '.git'));
    await writeFile(join(cwd, 'package.json'), '{"packageManager":"pnpm@11.15.1"}');
    for (const name of ['write', 'edit', 'Write', 'Edit', 'NotebookEdit']) {
      assert.equal((await evaluateTool({ name, input: { path: 'NUL' }, cwd }, options)).decision, 'block');
    }
    assert.equal((await evaluateTool({ name: 'apply_patch', input: { patch: '*** Begin Patch\n*** Add File: nested/NUL\n+hello\n*** End Patch' }, cwd }, options)).decision, 'block');
    for (const command of ['rm -rf src', 'npm install', 'git add . && git commit --no-verify -m test', 'git commit -am test']) {
      assert.equal((await evaluateTool({ name: 'bash', input: { command }, cwd }, options)).decision, 'block', command);
    }
    assert.equal((await evaluateTool({ name: 'bash', input: { command: 'git commit -m test' }, cwd }, { ...options, siblingCommands: ['git add .'] })).decision, 'block');
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('quiet shell syntax retains destructive, package-manager and index-mutation blocks', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mpx-shell-protections-'));
  try {
    await writeFile(join(cwd, 'package.json'), '{"packageManager":"pnpm@11"}');
    const options = { isTrusted: () => false };
    for (const command of [
      'pnpm run check > check.log 2>&1',
      'git status --short > status.log 2>&1',
      'pnpm run check | tail -n 20',
      'rg pattern src | head -n 20',
    ]) {
      assert.deepEqual(await evaluateTool({ name: 'bash', input: { command }, cwd }, options), { decision: 'allow', diagnostics: [] }, command);
    }
    for (const command of [
      'rm -rf src > delete.log 2>&1',
      'git push --force origin main > push.log 2>&1',
      'git clean -fd | tail -n 20',
      'pnpm run check 2>NUL',
      'pnpm run check &>NUL',
      'printf x > /dev/sda',
      'npm install > install.log 2>&1',
      'npm install | tail -n 20',
      'git add . > add.log 2>&1 && git commit -m check > commit.log 2>&1',
      'bash -c "$TASK"',
      'echo $(rm -rf src)',
    ]) {
      assert.equal((await evaluateTool({ name: 'bash', input: { command }, cwd }, options)).decision, 'block', command);
    }
    const unknown = await evaluateTool({ name: 'bash', input: { command: 'cd "$TARGET" && pnpm run check' }, cwd }, options);
    assert.equal(unknown.decision, 'warn');
    assert.match(unknown.diagnostics.join('\n'), /dynamic or unresolved/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('PowerShell tool commands keep automatic constants inspectable and preserve single quotes', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mpx-powershell-'));
  const options = { isTrusted: () => false };
  try {
    for (const command of [
      'Remove-Item -Recurse -Force -Confirm:$false -LiteralPath node_modules/.vite',
      "Remove-Item -Recurse -Force -Confirm:$false -LiteralPath 'dist','coverage'",
      'Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath node_modules/.vite',
      'Remove-Item dist -Recurse -Force -ea 0 -OutVariable removed',
      "Write-Output 'it''s fine'",
    ]) {
      assert.equal((await evaluateTool({ name: 'PowerShell', input: { command }, cwd }, options)).decision, 'allow', command);
    }
    for (const command of [
      'Remove-Item -Recurse -Force -Confirm:$false src',
      'Remove-Item -Recurse -Force $env:TARGET',
      "Remove-Item -Recurse -Force 'node_modules','src'",
      'Remove-Item -Recurse -Force -ErrorAction SilentlyContinue src',
    ]) {
      assert.equal((await evaluateTool({ name: 'PowerShell', input: { command }, cwd }, options)).decision, 'block', command);
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('PowerShell assignments are values, and a variable resolves only from one literal assignment before its use', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mpx-powershell-'));
  const options = { isTrusted: () => false };
  const evaluate = (command: string) => evaluateTool({ name: 'PowerShell', input: { command }, cwd }, options);
  try {
    for (const command of [
      "$f = 'C:\\x'; Get-Item $f",
      "$f='C:\\x'; Get-Item $f",
      '$p = "$env:TEMP\\x"; Get-Item $p',
      "$root = 'node_modules/.vite'; Remove-Item -Recurse -Force $root",
      "$exe = 'C:\\tools\\tool.exe'; & $exe --version",
      '$head = $(git rev-parse HEAD); Write-Output $head',
      '$os = Get-CimInstance Win32_OperatingSystem',
      '$env:Path = "$env:MPX_APPS\\Git\\bin;$env:Path"\nGet-Command git',
      "$target = Join-Path $env:MPX_APPS 'codex-cli'",
      "$file = Join-Path $env:USERPROFILE '.codex/config.toml'\nGet-Content -LiteralPath $file",
    ]) {
      assert.equal((await evaluate(command)).decision, 'allow', command);
    }
    for (const [command, reason] of [
      ['& $exe --version', /executable is dynamic.*literal name/],
      ['$exe = Get-Command tool; & $exe', /executable is dynamic/],
      ["$f = 'src'; Remove-Item -Recurse -Force $f", /forced recursive deletion/],
      ["$f = 'node_modules'; $f = 'src'; Remove-Item -Recurse -Force $f", /forced recursive deletion/],
      ["$f = 'node_modules'; Set-Variable f 'src'; Remove-Item -Recurse -Force $f", /forced recursive deletion/],
      ["Remove-Item -Recurse -Force $f; $f = 'node_modules'", /forced recursive deletion/],
      ["if ($c) { $f = 'node_modules' }; Remove-Item -Recurse -Force $f", /forced recursive deletion/],
      ['$x = Remove-Item -Recurse -Force src', /forced recursive deletion/],
      ['$env:Path = Remove-Item -Recurse -Force src', /forced recursive deletion/],
      ['$env:Path=Remove-Item -Recurse -Force src', /forced recursive deletion/],
      ['$env:TOOL = Get-Command git; & $env:TOOL', /executable is dynamic/],
      ["& $env:TOOL = 'argument'", /executable is dynamic/],
      ["Write-Output ok; & $tool = 'argument'", /executable is dynamic/],
      ['& $_', /executable is dynamic/],
      ['$x = $(Remove-Item -Recurse -Force src)', /forced recursive deletion/],
      ['$d = $dir.Delete($true)', /executable is dynamic/],
      ['Write-Output "a`tb"', /backtick.*script file/],
    ] as const) {
      const result = await evaluate(command);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), reason, command);
    }
    assert.equal((await evaluateTool({ name: 'Bash', input: { command: "$f = 'C:\\x'; ls $f" }, cwd }, options)).decision, 'block');
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('PowerShell automatic variables are values in scriptblocks but never an invoked executable', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mpx-powershell-'));
  const options = { isTrusted: () => false };
  const evaluate = (command: string) => evaluateTool({ name: 'PowerShell', input: { command }, cwd }, options);
  try {
    for (const command of [
      'Get-ChildItem | ForEach-Object { $_.Name }',
      'Get-ChildItem | ForEach-Object { $_ }',
      'Get-ChildItem | Where-Object { $_.Length -gt 0 }',
      'Get-ChildItem | Where-Object { ($_.Length -gt 0) -and ($PSItem.Name -like "*.mp4") }',
      "Get-PSDrive C,D | Select-Object Name,@{n='FreeGB';e={[math]::Round($_.Free/1GB)}}",
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.CommandLine.Substring(0, [Math]::Min(170, $_.CommandLine.Length)))" }',
      'Get-ChildItem | ForEach-Object { if ($_.Length -gt 330) { $_.Name.Substring(0,330) } else { $_ } }',
      "Invoke-Expression 'Get-ChildItem'",
      "$b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $bmp.Save('C:\\shots\\screen.png')",
      '"exit $LASTEXITCODE"',
      '$process.WaitForExit(5000)',
      'Get-CimInstance Win32_Process | ForEach-Object { "{0} {1}" -f $_.ProcessId, $_.CommandLine.Substring(0,[Math]::Min(170,$_.CommandLine.Length)) }',
      '$result.Items | Select-Object -First 3',
      "$list.Add('x') | Out-Null",
      "Write-Output 'call .Delete() on it'",
    ]) {
      assert.equal((await evaluate(command)).decision, 'allow', command);
    }
    for (const [command, reason] of [
      ['Get-ChildItem | ForEach-Object { & $_ }', /executable is dynamic/],
      ['Get-ChildItem *.ps1 | ForEach-Object { . $_ }', /executable is dynamic/],
      ['Get-ChildItem | ForEach-Object { $_.Delete() }', /PowerShell \.Delete\( can delete data/],
      ['Get-ChildItem | ForEach-Object { Invoke-Expression $_ }', /Invoke-Expression/],
      ['Get-Content cmds.txt | ForEach-Object { iex $_ }', /Invoke-Expression/],
      ["Invoke-Expression 'Remove-Item -Recurse -Force src'", /forced recursive deletion/],
      ['Get-ChildItem | ForEach-Object { Remove-Item -Recurse -Force src }', /forced recursive deletion/],
      ['Get-ChildItem | ForEach-Object { $(Remove-Item -Recurse -Force src) }', /forced recursive deletion/],
      ['$target.Delete()', /PowerShell \.Delete\( can delete data/],
      ["$item.Name = Remove-Item -Recurse -Force src", /forced recursive deletion/],
      ["[System.IO.Directory]::Delete('C:\\data', $true)", /PowerShell ::Delete\(/],
      ["[Diagnostics.Process]::Start('cmd.exe', '/c rd /s /q C:\\data')", /PowerShell ::Start\(/],
      ["$shell.Run('cmd /c rd /s /q C:\\data')", /PowerShell \.Run\(/],
      ['Get-ChildItem C:\\data | ForEach-Object Delete', /ForEach-Object Delete/],
      ['[scriptblock]::Create($text)', /scriptblock/],
    ] as const) {
      const result = await evaluate(command);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), reason, command);
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('Claude native event transport preserves policy and nonblocking context fallbacks', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mpx-claude-hooks-'));
  try {
    const blocked = await handleClaudeHook({ hook_event_name: 'PreToolUse', cwd, tool_name: 'Bash', tool_input: { command: 'git clean -f' } });
    assert.equal(JSON.parse(blocked.stdout).hookSpecificOutput.permissionDecision, 'deny');
    const startup = await handleClaudeHook({ hook_event_name: 'SessionStart', source: 'startup', cwd }, resolve('.'), { MPX_PROJECTS: 'C:/fixture' });
    assert.match(startup.stdout, /C:\/fixture/);
    assert.doesNotMatch(startup.stdout, /Key Decisions|compacted/, 'compaction guidance is summarizer input, not session context');
    assert.doesNotMatch(startup.stdout, /# Working principles/, 'shared instructions arrive through the native CLAUDE.md import');
    const afterCompaction = await handleClaudeHook({ hook_event_name: 'SessionStart', source: 'compact', cwd }, resolve('.'), { MPX_PROJECTS: 'C:/fixture' });
    assert.ok(afterCompaction.stdout.startsWith(POST_COMPACTION_RESTART));
    assert.match(afterCompaction.stdout, /C:\/fixture/);
    assert.equal((await handleClaudeHook({ hook_event_name: 'SessionStart', source: 'startup', cwd }, resolve('.'), {})).stdout, '');
    const guidance = await handleClaudeHook({ hook_event_name: 'PreCompact', cwd }, resolve('.'));
    assert.match(guidance.stdout, /Key Decisions/);
    assert.match(guidance.stdout, /Open Questions/);
    assert.ok(guidance.stdout.length <= 10_000, 'Claude caps PreCompact instructions at 10,000 characters');
    const style = await handleClaudeHook({ hook_event_name: 'UserPromptSubmit', cwd });
    assert.match(style.stdout, /concise/);
    const fallback = await handleClaudeHook({ hook_event_name: 'PreCompact', cwd }, cwd);
    assert.equal(fallback.code, 0); assert.equal(fallback.stdout, ''); assert.match(fallback.stderr, /native compaction/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('real staged secrets block commits even with no-verify through the thin policy', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mpx-secret-transport-'));
  try {
    execFileSync('git', ['init', '-q', cwd]);
    await writeFile(join(cwd, 'app.js'), `const token = "${'ghp_' + 'a'.repeat(36)}";\n`);
    execFileSync('git', ['-C', cwd, 'add', 'app.js']);
    for (const command of [
      'git commit --no-verify -m check',
      'git commit --no-verify -m check > commit.log 2>&1',
      'git commit --no-verify -m check | tail -n 20',
    ]) {
      const result = await evaluateTool({ name: 'Bash', input: { command }, cwd }, { isTrusted: () => false });
      assert.equal(result.decision, 'block', command);
      assert.doesNotMatch(result.diagnostics.join('\n'), /ghp_/);
      assert.match(result.diagnostics.join('\n'), /Blocked staged GitHub token/, 'actual staged-secret inspection must still run');
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('a commit in the same call as git add is scanned with the staging replayed into a copy of the index', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mpx-commit-staging-'));
  const options = { isTrusted: () => false };
  const evaluate = (command: string) => evaluateTool({ name: 'Bash', input: { command }, cwd }, options);
  const staged = () => execFileSync('git', ['-C', cwd, 'diff', '--cached', '--name-only'], { encoding: 'utf8' });
  try {
    execFileSync('git', ['init', '-q', cwd]);
    await writeFile(join(cwd, 'tracked.js'), 'export const value = 1;\n');
    execFileSync('git', ['-C', cwd, 'add', 'tracked.js']);
    execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'initial']);
    await writeFile(join(cwd, 'clean.js'), 'export const clean = true;\n');
    for (const command of [
      'git add clean.js && git commit -q -m "feat: add clean"',
      'git add -A && git status --short && git commit -m "-a looks like a flag but is the message" 2>&1 | tail -2',
      `cd ${cwd.replaceAll('\\', '/')} && git add clean.js && git diff --cached --stat && git commit -qm "feat: clean" && git push -q`,
      'git commit -q -m "feat: clean" -- clean.js',
      `cd ${cwd.replaceAll('\\', '/')}; git add -A && git commit -q -m "feat: clean"`,
      'git switch -c feature && git add clean.js && git commit -q -m "feat: clean"',
      'mkdir -p notes && touch notes/empty.md && rm -f stale.log && git add -A && git commit -qm "feat: clean"',
      'git restore --staged tracked.js && git reset -q -- tracked.js && git commit -q -m "feat: clean"',
      'mkdir created-later && git add clean.js && git -C created-later commit -q -m "feat: clean"',
    ]) {
      assert.equal((await evaluate(command)).decision, 'allow', command);
    }
    assert.equal(staged(), '', 'the replay must not touch the real index');
    await writeFile(join(cwd, 'secret.js'), `const token = "${'ghp_' + 'b'.repeat(36)}";\n`);
    await writeFile(join(cwd, 'tracked.js'), `export const token = "${'ghp_' + 'c'.repeat(36)}";\n`);
    for (const command of [
      'git add secret.js && git commit -m "feat: secret"',
      'git add . && git commit -m "feat: everything"',
      'git commit -am "fix: tracked"',
      'git commit -qam "fix: tracked"',
      'git commit -m "fix: tracked" -- tracked.js',
      'git add clean.js; git commit -m "fix: tracked" tracked.js',
    ]) {
      const result = await evaluate(command);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /Blocked staged GitHub token/, command);
      assert.doesNotMatch(result.diagnostics.join('\n'), /ghp_/);
    }
    assert.equal(staged(), '');
    for (const command of [
      'git add . && pnpm run format && git commit -m x',
      'git add -p && git commit -m x',
      'git stash pop && git commit -m x',
      'git add "$FILE" && git commit -m x',
      'git add . > add.log 2>&1 && git commit -m x',
      'git add . && GIT_INDEX_FILE=other git commit -m x',
      'git restore --staged --source=HEAD~1 tracked.js && git commit -m x',
      'git reset HEAD~1 && git commit -m x',
      'git checkout other -- tracked.js && git commit -m x',
      'echo x > tracked.js && git commit -am x',
      'git rm -q .gitignore && git add . && git commit -m x',
      'rm -f "$IGNORED" && git add . && git commit -m x',
      'git restore --staged -sHEAD~1 -- tracked.js && git commit -m x',
      'sort clean.js -o tracked.js && git add tracked.js && git commit -m x',
      'uniq clean.js tracked.js && git add tracked.js && git commit -m x',
      'cat clean.js | uniq - tracked.js && git add tracked.js && git commit -m x',
      'sort clean.js --out=tracked.js && git add tracked.js && git commit -m x',
      "git rm -q -- ':(top).gitignore' && git add . && git commit -m x",
    ]) {
      const result = await evaluate(command);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /Finish staging\/index mutations/, command);
    }
    await writeFile(join(cwd, 'late.js'), `export const token = "${'ghp_' + 'd'.repeat(36)}";\n`);
    execFileSync('git', ['-C', cwd, 'add', 'late.js']);
    await writeFile(join(cwd, 'late.js'), 'export const token = process.env.TOKEN;\n');
    const sequential = await evaluate('git commit -q -m first && git add late.js && git commit -q -m second');
    assert.equal(sequential.decision, 'block', 'the first commit records the staged secret even though the second does not');
    assert.match(sequential.diagnostics.join('\n'), /Blocked staged GitHub token/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('heredoc commit messages are data, and the commit they carry is still scanned', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mpx-commit-heredoc-'));
  const options = { isTrusted: () => false };
  const evaluate = (command: string) => evaluateTool({ name: 'Bash', input: { command }, cwd }, options);
  const staged = () => execFileSync('git', ['-C', cwd, 'diff', '--cached', '--name-only'], { encoding: 'utf8' });
  try {
    execFileSync('git', ['init', '-q', cwd]);
    await writeFile(join(cwd, 'clean.js'), 'export const clean = true;\n');
    await writeFile(join(cwd, 'secret.js'), `const token = "${'ghp_' + 'e'.repeat(36)}";\n`);
    for (const command of [
      'git add clean.js && git commit -q -m "$(cat <<\'EOF\'\nfeat: add clean\n\nIt\'s "quoted", costs $5 and keeps `ticks`.\nrm -rf src; git add secret.js\nEOF\n)"',
      'git add clean.js && git commit -m "$(cat <<EOF\nfeat: add clean\nEOF\n)"',
      'git add clean.js && git commit -m "$(cat <<-\'EOF\'\n\tfeat: add clean\n\tEOF\n)" && git log -1',
      'git add clean.js && git commit -q -F - <<\'EOF\'\nfeat: add clean\n\ngit add secret.js\nEOF',
      'git add clean.js && git commit -q --file=- <<"EOF" && git status --short\nfeat: add clean\nEOF',
      'git add clean.js && cat <<\'EOF\' | git commit -q -F -\nfeat: add clean\nEOF',
      'git add clean.js && git commit -qm "feat: add clean" && cat <<\'EOF\'\nnotes\nEOF',
      'git add clean.js && git commit -qm "feat: add clean" && echo "$(git log -1 --format=%h)" && for file in a b; do echo "$file"; done',
    ]) {
      assert.notEqual((await evaluate(command)).decision, 'block', command);
    }
    const powerShellConditional = await evaluateTool({ name: 'PowerShell', input: { command: 'git add secret.js; if ($?) { git commit -q -m x }' }, cwd }, options);
    assert.match(powerShellConditional.diagnostics.join('\n'), /staged-secret scan cannot inspect/);
    for (const command of [
      'git add secret.js && git commit -m "$(cat <<\'EOF\'\nfeat: add secret\nEOF\n)"',
      'git add secret.js && git commit -F - <<\'EOF\'\nfeat: add secret\nEOF',
      'git add secret.js && cat <<\'EOF\' | git commit -F -\nfeat: add secret\nEOF',
      'git add secret.js && git commit -qm "feat: add secret" && for file in a b; do echo "$file"; done',
    ]) {
      const result = await evaluate(command);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /Blocked staged GitHub token/, command);
    }
    for (const command of [
      'git commit -m "$(cat <<EOF\nfeat: $(git add secret.js)\nEOF\n)"',
      'git commit -F - <<EOF\nfeat: `git add secret.js`\nEOF',
      'git commit -F - <<\'EOF\'\nfeat: no closing line',
      'git commit -F - <<< "feat: herestring"',
      'bash <<\'EOF\'\ngit add secret.js\nEOF\ngit commit -m x',
      'if true; then git commit -m x; fi',
      'for file in secret.js; do git add "$file"; done && git commit -m x',
    ]) {
      const result = await evaluate(command);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /staged-secret scan cannot inspect[\s\S]*git commit -F - <<'EOF'/, command);
    }
    assert.match((await evaluate('git commit -F - <<EOF\n$(whoami)\nEOF')).diagnostics.join('\n'), /unquoted delimiter expands shell values/);
    for (const command of [
      'cat > notes.md <<\'EOF\'\ngit add secret.js && git commit -m x\nEOF',
      'gh pr view --json title <<\'EOF\'\ngit commit -m x\nEOF',
      'python - <<\'EOF\'\nprint("done")\nEOF',
      'gh pr create --title x --body "$(cat <<\'EOF\'\nRun git commit -m x first.\nEOF\n)"',
      'git add clean.js && cat <<\'EOF\' | git commit -q -F -\nDocument git commit -m x\nEOF',
      'cat <<\'EOF\'\nRun git commit -m x\nEOF',
    ]) {
      assert.notEqual((await evaluate(command)).decision, 'block', command);
    }
    for (const command of [
      'git "$(cat <<\'EOF\'\ncommit\nEOF\n)" -m x',
      'bash <<\'EOF\'\ngit commit -m x\nEOF',
      'python - <<\'EOF\'\nimport os; os.system("git commit -m x")\nEOF',
      'cat <<EOF+\nx\nEOF+\ngit add secret.js\nEOF\ngit commit -m x',
      'cat <<\'EOF\'x\nx\nEOF\'x\'\ngit add secret.js\nEOF\ngit commit -m x',
      'git commit -m x; (git commit>/dev/null -am y)',
      'git commit -m x; (g"it" co\'mmit\' -am y)',
      'git commit -m x; (git >/dev/null commit -am y)',
      'git commit -m x; (git >"my log" commit -am y)',
      'git commit -m x; (git >"my\\" log" commit -am y)',
      'git commit -m x; (git >|"my log" commit -am y)',
      'cat <<\'EOF\' 3>&1 >/dev/null 1>&3 | bash\ngit commit -m x\nEOF',
      'cat <<\'EOF\' 2>err | bash\ngit commit -m x\nEOF',
      'cat <<\'EOF\' >/dev/stdout | bash\ngit commit -m x\nEOF',
      'true; git "$(cat <<\'EOF\'\ncommit\nEOF\n)" -m x',
      'cat <<\'EOF\' | bash\ngit commit -m x\nEOF',
      'git commit -m $(cat <<\'EOF\'\nx -a\nEOF\n)',
      'git add clean.js __mpx_here\'\'doc_input_0__ && git commit -F - <<\'EOF\'\nx\nEOF',
    ]) {
      const result = await evaluate(command);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /staged-secret scan cannot inspect/, command);
    }
    const configured = await evaluate('git -c user.name=x commit -m x');
    assert.equal(configured.decision, 'block');
    assert.match(configured.diagnostics.join('\n'), /cannot resolve the repository/);
    await writeFile(join(cwd, '__mpx_heredoc_input__'), `const token = "${'ghp_' + 'f'.repeat(36)}";\n`);
    assert.match((await evaluate('git add clean.js __mpx_heredoc_input__ && git commit -m x')).diagnostics.join('\n'), /Blocked staged GitHub token in __mpx_heredoc_input__/);
    const started = Date.now();
    await evaluate(`if git ${'-c '.repeat(5000)}status; then git commit -m x; fi`);
    assert.ok(Date.now() - started < 5000, 'commit detection stays linear in the number of git options');
    assert.equal(staged(), '', 'the replay must not touch the real index');
    execFileSync('git', ['-C', cwd, 'add', 'secret.js']);
    await writeFile(join(cwd, 'secret.js'), 'const token = process.env.TOKEN;\n');
    const skipped = await evaluate('true || git add secret.js; git commit -m x');
    assert.equal(skipped.decision, 'block', 'a skipped git add leaves the staged secret in the commit');
    assert.match(skipped.diagnostics.join('\n'), /Blocked staged GitHub token in secret.js/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
