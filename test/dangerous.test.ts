import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateDangerousCommand, isWindowsNulFileTarget } from '../src/safeguards/dangerous.js';

async function temporary(run: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = await mkdtemp(path.join(tmpdir(), 'mpx-dangerous-'));
  try {
    await run(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

async function decisions(commands: readonly string[], cwd: string): Promise<string[]> {
  return Promise.all(commands.map(async command => (await evaluateDangerousCommand(command, cwd)).decision));
}

void test('allows narrow and non-force cleanup but blocks unsafe, mixed, traversal, and opaque forced deletion', async () => {
  await temporary(async cwd => {
    assert.deepEqual(
      await decisions([
        'rm file.txt',
        'rmdir empty-directory',
        'rm -r src/old',
        'rm -rf node_modules/.vite/chunks',
        'rm --force --recursive dist/assets',
        'rm -rf packages/app/.cache/nested',
        `rm -rf "${path.join(cwd, 'scratch-child').replaceAll('\\', '/')}"`,
        'rm -rf src/test-results',
        'rm -rf apps/web/playwright-report',
      ], cwd),
      ['allow', 'allow', 'allow', 'allow', 'allow', 'allow', 'allow', 'allow', 'allow'],
    );

    for (const command of [
      'rm -rf /',
      'rm -fr src',
      'mpx heavy --browser -- rm -rf src',
      'rm --recursive --force packages/app',
      'rm -rf node_modules src',
      'rm -rf ../node_modules',
      'rm -rf "$TARGET"',
      'rm -rf worktrees/feature',
    ]) {
      const result = await evaluateDangerousCommand(command, cwd);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /forced recursive deletion/i, command);
    }
  });
});

void test('inspects forced deletion inside compound commands and subshells', async () => {
  await temporary(async cwd => {
    assert.deepEqual(await decisions(['for d in a b; do rm -rf node_modules; done', '(rm -rf dist)'], cwd), ['allow', 'allow']);
    for (const command of [
      'for d in a; do rm -rf src; done',
      'if true; then rm -rf src; fi',
      'if true; then :; else rm -rf src; fi',
      'while true; do rm -rf src; done',
      '{ rm -rf src; }',
      '! rm -rf src',
      '(rm -rf src)',
      'case x in a) rm -rf src;; esac',
    ]) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'block', command);
    }
  });
});

void test('allows forced deletion beneath MPX_TEMP and MPX_TEMP_EXTRA roots but not of the roots themselves', async () => {
  await temporary(async cwd => {
    // Outside the system temp, so only the declared roots can make their children deletable; nothing is actually deleted.
    const declared = (name: string): string => path.join(path.parse(cwd).root, `mpx-${name}-${process.pid}`);
    const [temp, firstExtra, secondExtra] = [declared('temp'), declared('extra-one'), declared('extra-two')];
    const posix = (value: string): string => value.replaceAll('\\', '/');
    const previous = { temp: process.env.MPX_TEMP, extra: process.env.MPX_TEMP_EXTRA };
    process.env.MPX_TEMP = temp;
    process.env.MPX_TEMP_EXTRA = [firstExtra, secondExtra].join(path.delimiter);
    try {
      assert.deepEqual(
        await decisions([
          `rm -rf "${posix(path.join(temp, 'project.task'))}"`,
          `rm -rf "${posix(path.join(secondExtra, 'project.task'))}"`,
          `rm -rf "${posix(temp)}"`,
          `rm -rf "${posix(firstExtra)}"`,
        ], cwd),
        ['allow', 'allow', 'block', 'block'],
      );
    } finally {
      for (const [name, value] of [['MPX_TEMP', previous.temp], ['MPX_TEMP_EXTRA', previous.extra]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

void test('resolves MPX temp roots from the environment unless the command assigns them', async () => {
  await temporary(async cwd => {
    const previous = process.env.MPX_TEMP;
    process.env.MPX_TEMP = cwd;
    try {
      assert.deepEqual(await decisions(['rm -rf "$MPX_TEMP/a" ${MPX_TEMP}/b'], cwd), ['allow']);
      for (const command of ['MPX_TEMP=/; rm -rf $MPX_TEMP/a', 'export MPX_TEMP=/c; rm -rf $MPX_TEMP/a', 'rm -rf $TEMP/a']) {
        assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'block', command);
      }
    } finally {
      if (previous === undefined) delete process.env.MPX_TEMP;
      else process.env.MPX_TEMP = previous;
    }
  });
});

void test('resolves only literal assignments certain to hold in forced deletion targets', async () => {
  await temporary(async cwd => {
    const root = cwd.replaceAll('\\', '/');
    assert.deepEqual(
      await decisions([
        `S=${root}; rm -rf $S/child`,
        `S="${root}" && rm -rf "\${S}/child"`,
        `set -euo pipefail; S=${root}; R=${root}/x; rm -rf "$S/child" $R/y`,
        `cd ${root} && ls; S=${root}/x; rm -rf "$S"`,
        `test -d ${root} && S=${root}/x && rm -rf "$S" && echo removed`,
        `S="ls -la ${root}"; $S`,
        `cd ${root} && P=${root}/x; rm -rf $P`,
        `cd ${root} && P=python; $P -I tool.py`,
      ], cwd),
      ['allow', 'allow', 'allow', 'allow', 'allow', 'allow', 'allow', 'allow'],
    );
    for (const command of [
      `S=${root} rm -rf $S/child`,
      `true && S=${root}; rm -rf $S/child`,
      `(S=${root}); rm -rf $S/child`,
      `S=${root}; for S in /; do rm -rf $S/child; done`,
      `S=${root}; eval "export S=/"; rm -rf $S/child`,
      `S=${root}; rm -rf \${S:-/}/child`,
      `S="${root}/a src"; rm -rf $S`,
      `rm -rf $S/child; S=${root}`,
      `S=${root}; S=/; rm -rf $S/child`,
      `test -d x && S=${root}; rm -rf $S/child`,
      `cd ${root}/missing && S=${root}; rm -rf $S/child`,
      `test -d missing &&\nS=${root}\nrm -rf "$S/child"`,
      `cd ${root} && ls && S=${root}; rm -rf $S/child`,
      `test -d x || S=${root} && rm -rf $S/child`,
      `false && S=${root} || rm -rf $S/child`,
      `S=${root} | true; rm -rf $S/child`,
      `if true; then S=${root}; fi; rm -rf $S/child`,
      `S="rm -rf src"; $S`,
      `S=~/scratch; rm -rf $S/child`,
    ]) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'block', command);
    }
  });
});

void test('allows forced deletion of snapshot folders only when git can restore them', async () => {
  await temporary(async cwd => {
    const create = async (relative: string, content = 'image'): Promise<void> => {
      await mkdir(path.dirname(path.join(cwd, relative)), { recursive: true });
      await writeFile(path.join(cwd, relative), content);
    };
    git(cwd, 'init', '--quiet', '--initial-branch=main');
    await create('.gitignore', 'src/ignored/__screenshots__/\n');
    await create('src/tracked/__screenshots__/baseline.png');
    await create('src/modified/__screenshots__/baseline.png');
    git(cwd, 'add', '.');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture');
    await create('src/modified/__screenshots__/baseline.png', 'changed');
    await create('src/ignored/__screenshots__/failure.png');
    await create('src/untracked/__screenshots__/new.png');

    assert.deepEqual(
      await decisions([
        'rm -rf src/tracked/__screenshots__',
        'rm -rf src/ignored/__screenshots__',
        'rm -rf src/missing/__screenshots__',
        'rm -rf src/modified/__screenshots__',
        'rm -rf src/untracked/__screenshots__',
      ], cwd),
      ['allow', 'allow', 'allow', 'block', 'block'],
    );
  });
});

void test('allows forced deletion of orphaned worktree leftovers but protects live checkouts', async () => {
  await temporary(async cwd => {
    const create = async (relative: string): Promise<void> => {
      await mkdir(path.dirname(path.join(cwd, relative)), { recursive: true });
      await writeFile(path.join(cwd, relative), '');
    };
    await create('worktrees/project/orphan/src/leftover.ts');
    await create('worktrees/project/live/.git');
    await create('worktrees/group/nested/live/.git');
    await create('worktrees/project/live/notes/draft.md');

    assert.deepEqual(
      await decisions([
        'rm -rf worktrees/project/orphan',
        'cd worktrees/project && rm -rf orphan',
        'rm -rf worktrees/project/live',
        'rm -rf worktrees/group',
        'rm -rf worktrees/project/live/notes',
        'rm -rf worktrees/project/missing',
        'rm -rf worktrees',
      ], cwd),
      ['allow', 'allow', 'block', 'block', 'block', 'block', 'block'],
    );
  });
});

void test('applies forced-recursive cleanup policy to PowerShell and cmd arrangements', async () => {
  await temporary(async cwd => {
    for (const command of [
      "pwsh -NoProfile -Command 'Remove-Item -LiteralPath node_modules/.vite -Recurse -Force'",
      "powershell -Command 'Remove-Item dist,coverage -Force -Recurse'",
      "cmd /c 'rmdir /q /s node_modules\\.cache'",
      "cmd.exe /c 'del /f /s /q dist\\old\\*'",
      'Remove-Item src -Recurse',
      'rmdir /s src',
    ]) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'allow', command);
    }
    for (const command of [
      "pwsh -Command 'Remove-Item src -Force -Recurse'",
      "powershell -Command 'Remove-Item node_modules,src -Recurse -Force'",
      "powershell -Command 'Remove-Item -Rec -Fo src'",
      "pwsh -Command 'Remove-Item \u2013Rec -Force src'",
      "powershell -Command 'Remove-Item -Pa src -Recurse:$true -Force'",
      "cmd /c 'rd /s /q src'",
      'cmd /c rd /s /q src',
      "cmd /c 'del src\\* /q /f /s'",
    ]) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'block', command);
    }
  });
});

void test('judges PowerShell deletions of piped child items and of paths below a literal variable', async () => {
  await temporary(async cwd => {
    const elsewhere = path.resolve('.');
    const powerShell = (script: string): string => `powershell -Command '${script}'`;
    for (const script of [
      `Get-ChildItem ${cwd} -Directory -Filter "work-*" | Remove-Item -Recurse -Force`,
      `$s="${cwd}"; Get-ChildItem $s | Where-Object { $_.Name -ne "review" } | Remove-Item -Recurse -Force`,
      `$d="${cwd}"; Remove-Item -Recurse -Force "$d\\a","$d\\b"`,
    ]) {
      assert.equal((await evaluateDangerousCommand(powerShell(script), cwd)).decision, 'allow', script);
    }
    for (const script of [
      `Get-ChildItem ${elsewhere} | Remove-Item -Recurse -Force`,
      `Get-ChildItem ${cwd} | ForEach-Object { Get-Item ${elsewhere} } | Remove-Item -Recurse -Force`,
      `Get-ChildItem ${cwd} -Name | Remove-Item -Recurse -Force`,
      `Get-ChildItem ${cwd} -Na | Remove-Item -Recurse -Force`,
      `Get-ChildItem -Fi x ${elsewhere} | Remove-Item -Recurse -Force`,
      `$item.Name=Remove-Item -Recurse -Force ${elsewhere}`,
      `$d="${cwd}"; Remove-Item -Recurse -Force "$d\\..\\.."`,
      `$d="${cwd}"; & { $d="${elsewhere}" }; Remove-Item -Recurse -Force "$d\\x"`,
      `$d="${cwd}"; Remove-Item -Recurse -Force "$d\\x","${elsewhere}"`,
    ]) {
      assert.equal((await evaluateDangerousCommand(powerShell(script), cwd)).decision, 'block', script);
    }
  });
});

void test('blocks every mutating git clean arrangement and allows explicit dry runs', async () => {
  await temporary(async cwd => {
    for (const command of ['git clean', 'git clean -fd', 'git clean -x -d -f', 'git --no-pager clean -e keep', 'git clean -f -- -n']) {
      const result = await evaluateDangerousCommand(command, cwd);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /mutating git clean/i);
    }
    for (const command of ['git clean -n', 'git clean -fdxn', 'git clean -x --dry-run -d']) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'allow', command);
    }
  });
});

void test('blocks repository-wide find deletion while retaining narrow non-force deletion', async () => {
  await temporary(async cwd => {
    for (const command of ['find . -type f -delete', 'find .. -name stale -delete', `find "${cwd.replaceAll('\\', '/')}" -delete`]) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'block', command);
    }
    assert.equal((await evaluateDangerousCommand('find node_modules/.cache -name stale -delete', cwd)).decision, 'allow');
    assert.equal((await evaluateDangerousCommand(`find "${path.join(cwd, 'node_modules').replaceAll('\\', '/')}" -delete`, cwd)).decision, 'allow');
    assert.equal((await evaluateDangerousCommand('find src/generated -name stale -delete', cwd)).decision, 'allow');
  });
});

void test('uses a real Git repository remote HEAD for custom default-branch force protection', async () => {
  await temporary(async cwd => {
    git(cwd, 'init', '--quiet', '--initial-branch=feature/local');
    git(cwd, 'remote', 'add', 'origin', path.join(cwd, 'unused-remote'));
    git(cwd, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release');

    for (const command of [
      'git push --force origin release',
      'git push origin HEAD:release --force-with-lease',
      'git push --force-with-lease origin main',
      'git push -f origin dev',
      'git push origin prod --force',
      'git push --mirror --force origin',
      'git push origin +main',
      'git push --repo=origin --force HEAD:main',
      'git push --repo origin --force HEAD:main',
    ]) {
      const result = await evaluateDangerousCommand(command, cwd);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /force push/i, command);
    }

    assert.equal((await evaluateDangerousCommand('git push --force-with-lease origin feature/topic', cwd)).decision, 'allow');
    assert.equal((await evaluateDangerousCommand('git push origin feature/topic --force-with-lease', cwd)).decision, 'allow');
  });
});

void test('implicit protected branches, mirror pushes and absolute targets cannot bypass guard', async () => {
  await temporary(async cwd => {
    git(cwd, 'init', '--quiet', '--initial-branch=main');
    for (const command of ['git push --mirror origin', 'git push --force origin', 'git push --force-with-lease origin']) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'block', command);
    }
    assert.equal((await evaluateDangerousCommand('rm -rf /outside/source', path.join(cwd, 'node_modules'))).decision, 'block');
    assert.equal((await evaluateDangerousCommand('cd / && rm -rf unrelated', path.join(cwd, 'node_modules'))).decision, 'block');
    assert.equal((await evaluateDangerousCommand("cd / && bash -c 'rm -rf unrelated'", path.join(cwd, 'node_modules'))).decision, 'block');
  });
});

void test('resolves implicit push destinations rather than assuming the local branch name', async () => {
  await temporary(async cwd => {
    git(cwd, 'init', '--quiet', '--initial-branch=feature/topic');
    git(cwd, 'config', 'core.hooksPath', path.join(cwd, 'no-hooks'));
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'fixture');
    git(cwd, 'remote', 'add', 'origin', path.join(cwd, 'unused-remote'));
    git(cwd, 'config', 'branch.feature/topic.remote', 'origin');
    git(cwd, 'config', 'branch.feature/topic.merge', 'refs/heads/main');
    git(cwd, 'config', 'push.default', 'upstream');
    git(cwd, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    assert.equal((await evaluateDangerousCommand('git push --force-with-lease origin', cwd)).decision, 'block');
    git(cwd, 'config', 'branch.feature/topic.merge', 'refs/heads/feature/topic');
    git(cwd, 'update-ref', 'refs/remotes/origin/feature/topic', 'HEAD');
    assert.equal((await evaluateDangerousCommand('git push --force-with-lease origin', cwd)).decision, 'allow');
  });
});

void test('blocks only a force push when branch-inspection infrastructure is unavailable', async () => {
  await temporary(async cwd => {
    const missing = path.join(cwd, 'missing-directory');
    const affected = await evaluateDangerousCommand('git push --force-with-lease origin feature/topic', missing);
    assert.equal(affected.decision, 'block');
    assert.match(affected.diagnostics.join('\n'), /inspection failed/i);
    assert.deepEqual(await evaluateDangerousCommand('echo "$ORDINARY_VARIABLE"', missing), {
      decision: 'allow',
      diagnostics: [],
    });
  });
});

void test('blocks destructive SQL only in recognizable executable database contexts', async () => {
  await temporary(async cwd => {
    for (const command of [
      `mysql -e 'DROP TABLE users' app`,
      `psql --command 'TRUNCATE TABLE audit' app`,
      `sqlcmd -Q 'DROP DATABASE app'`,
      `sqlite3 app.db 'drop table users'`,
      `mysql --execute='DROP TABLE sessions' app`,
      `psql '--command=TRUNCATE TABLE logs' app`,
    ]) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'block', command);
    }
    for (const command of [
      `echo 'DROP TABLE users'`,
      `printf '%s' 'TRUNCATE TABLE audit'`,
      `echo "mysql -e 'DROP DATABASE example'"`,
      `psql -c 'SELECT 1' app`,
    ]) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'allow', command);
    }
  });
});

void test('blocks formats, raw devices, fork bombs, and broad destructive chmod', async () => {
  await temporary(async cwd => {
    for (const command of [
      'mkfs.ext4 /dev/sda1',
      'format C: /Q',
      "pwsh -Command 'Format-Volume -DriveLetter C'",
      'dd if=image.iso of=/dev/nvme0n1',
      'printf x > /dev/sda1',
      ':(){ :|:& };:',
      'chmod -R 777 /',
      'chmod -R 777 src',
      'chmod 000 .',
    ]) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'block', command);
    }
    assert.equal((await evaluateDangerousCommand(`echo ':(){ :|:& };:'`, cwd)).decision, 'allow');
    assert.equal((await evaluateDangerousCommand('chmod 755 scripts/tool.sh', cwd)).decision, 'allow');
  });
});

void test('blocks persistent Windows PATH mutation without blocking other environment variables', async () => {
  await temporary(async cwd => {
    for (const command of [
      `setx PATH '%PATH%;C:\\tools'`,
      `setx /M Path 'C:\\tools'`,
      `powershell -Command "[Environment]::SetEnvironmentVariable('PATH', 'C:\\tools', 'User')"`,
      `reg add 'HKCU\\Environment' /v PATH /d 'C:\\tools'`,
    ]) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'block', command);
    }
    assert.equal((await evaluateDangerousCommand(`setx JAVA_HOME 'C:\\Java'`, cwd)).decision, 'allow');
    assert.equal((await evaluateDangerousCommand(`echo "setx PATH C:\\example"`, cwd)).decision, 'allow');
  });
});

void test('detects NUL redirects and exposes a pure non-shell file-target check', async () => {
  await temporary(async cwd => {
    for (const command of [
      'tool.exe 2>NUL',
      "cmd /c 'tool.exe > nul'",
      'pwsh -Command \'tool.exe *> "NUL"\'',
      'printf x >> ./NuL',
    ]) {
      const result = await evaluateDangerousCommand(command, cwd);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /NUL/i);
    }
    assert.equal((await evaluateDangerousCommand(`echo '2>NUL'`, cwd)).decision, 'allow');
    assert.equal((await evaluateDangerousCommand('tool.exe 2>/dev/null', cwd)).decision, 'allow');

    assert.equal(isWindowsNulFileTarget('NUL'), true);
    assert.equal(isWindowsNulFileTarget('nested\\nul'), true);
    assert.equal(isWindowsNulFileTarget('./NUL.txt'), true);
    assert.equal(isWindowsNulFileTarget('null'), false);
    assert.equal(isWindowsNulFileTarget('nested/nul-safe.txt'), false);
  });
});

void test('inspects literal shell wrappers, fails closed on opaque interpreters, and permits ordinary variables', async () => {
  await temporary(async cwd => {
    assert.equal((await evaluateDangerousCommand("bash -lc 'rm -rf src'", cwd)).decision, 'block');
    assert.equal((await evaluateDangerousCommand("eval 'git clean -fd'", cwd)).decision, 'block');
    for (const command of [
      'bash -lc "$COMMAND"',
      'cmd /c %COMMAND%',
      'powershell -EncodedCommand ZQBjAGgAbwA=',
      `ruby -e 'puts 1'`,
      '${RUNNER} harmless',
    ]) {
      const result = await evaluateDangerousCommand(command, cwd);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /opaque|dynamic|substitution/i, command);
    }
    for (const command of [
      'echo "$(rm -rf src)"',
      `python -c 'import shutil; shutil.rmtree("src")'`,
      `node -e 'fs.rmSync("src", {recursive: true, force: true})'`,
      `python -c 'cursor.execute("DROP TABLE users")'`,
    ]) assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'block', command);
    for (const command of [
      'echo "$HOME"',
      'printf "%s" "$VALUE"',
      "bash -lc 'printf %s \"$HOME\"'",
      "pwsh -Command 'Write-Output $env:HOME'",
    ]) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'allow', command);
    }
  });
});

void test('inspects the commands inside command and process substitutions', async () => {
  await temporary(async cwd => {
    for (const command of [
      'x=$(git rev-parse HEAD)',
      'M=$(git merge-base HEAD cf9b7691); echo $M',
      'echo "exit $? $(date +%T)"',
      'for f in a b; do echo "$f: $(tail -n 1 $f)"; done',
      'until [ $(ls *.md 2>/dev/null | wc -l) -ge 3 ]; do sleep 10; done',
      'bash tools/step.sh `sed -n 16p commits.txt`',
      'printf `%s` value',
      'echo "$(echo "a b")"',
      'echo $(basename $(git rev-parse --show-toplevel))',
      'diff <(sort a.txt) <(sort b.txt)',
      'echo $((1 + 2))',
      'end=$(( $(date +%s) + 1700 )); echo $end',
      "echo '$(rm -rf src)'",
    ]) {
      assert.deepEqual(await evaluateDangerousCommand(command, cwd), { decision: 'allow', diagnostics: [] }, command);
    }
    for (const command of [
      'echo $(rm -rf src)',
      'echo `rm -rf src`',
      'x=$(echo $(git clean -fd))',
      'echo "$(echo "$(rm -rf src)")"',
      'cat <(rm -rf src)',
      'tee >(git clean -fdx) < input.txt',
      'echo $(bash -c "rm -rf src")',
      'echo $(( $(rm -rf src) + 1 ))',
      'echo $((rm -rf src) )',
    ]) {
      const result = await evaluateDangerousCommand(command, cwd);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /forced recursive deletion|git clean/, command);
    }
    for (const [command, reason] of [
      ['$(which rm) -rf src', /executable is dynamic.*literal name/],
      ['rm -rf $(cat list.txt)', /forced recursive deletion.*ask the user/],
      ['echo $(echo unterminated', /unterminated.*script file/],
      ['echo `unterminated', /unterminated backtick.*script file/],
      ['echo $(echo "unterminated)', /unterminated.*script file/],
      ['echo $(echo $(echo $(echo $(echo $(echo hi)))))', /depth limit.*script file/],
    ] as const) {
      const result = await evaluateDangerousCommand(command, cwd);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), reason, command);
    }
  });
});

void test('allows inline node and python scripts unless they delete recursively, run destructive commands or drop tables', async () => {
  await temporary(async cwd => {
    for (const command of [
      `node -e "console.log(require('./a.json').length)"`,
      `node -p "JSON.parse(require('fs').readFileSync('music/plan.json','utf8')).cues.length"`,
      'node -p process.execPath',
      `node --eval='console.log(1)'`,
      `node -e "const match = /a(b)/.exec('ab'); console.log(match[1])"`,
      `python -c "import PIL; print(PIL.__version__)"`,
      `python3 -c 'import re; print(re.compile("x").pattern)'`,
      `py -3 -c "import json"`,
      `/c/_MP_projects/videoLab/.venv/Scripts/python.exe -I -c "import PIL; print(PIL.__version__)"`,
      `.venv/Scripts/python.exe -c 'from os import path; print(path.sep)'`,
      `uv run --with numpy python -c "import numpy; print(numpy.__version__)"`,
      `node -p "require('fs').unlinkSync('a')"`,
      `node -e "import('node:fs').then(fs => fs.promises.rm('file.txt'))"`,
      `node -e "console.log(require(process.argv[1]).length)" ./a.json`,
      `node -e "const name = 'child_' + 'process'; require(name)"`,
      `node --eval="require('node:child_process').spawnSync('git', ['status'])"`,
      `node -e "const pattern = /'rm -rf/; console.log(pattern.test('x'))"`,
      `python3 -c "import os; os.remove('a')"`,
      `python -c "__import__('os').path.exists('a')"`,
      `python -c "import importlib.util; print(importlib.util.find_spec('numpy') is not None)"`,
      `python -c "import subprocess; print(subprocess.run(['ffprobe', '-v', 'error', 'clip.mp4'], capture_output=True).stdout)"`,
      `python -c "print('DROP TABLE is only text here')"`,
      `python -c "# shutil.rmtree is only mentioned\nprint(1)"`,
      `node -e "console.log($HOME)"`,
    ]) {
      assert.deepEqual(await evaluateDangerousCommand(command, cwd), { decision: 'allow', diagnostics: [] }, command);
    }
    for (const command of [
      `node -e "require('child_process').execSync('git clean -fd')"`,
      `node -e "require('fs').rmSync('src', { recursive: true })"`,
      `node -e "require('fs').rmdirSync('build', { recursive: true })"`,
      `node -e 'require("fs").rmSync("fixture", {"recursive":true})'`,
      `node -e 'const options = {recursive: true}; require("fs").rmSync("fixture", options)'`,
      'node -e \'console.log(`${require("fs").rmSync("fixture", {recursive: true})}`)\'',
      `python -c "import shutil; print(f'{shutil.rmtree(\\"fixture\\")}')"`,
      'node -e \'`${1}` / require("fs").rmSync("fixture", {recursive: true}) / 2\'',
      'node -e \'const total = {} / require("fs").rmSync("fixture", {recursive: true}) / 2\'',
      `python -c "import subprocess; subprocess.run(['git', 'push', '--mirror', 'origin'])"`,
      `node --eval="require('node:child_process').spawnSync('git', ['push', 'origin', '--force'])"`,
      `python -c "import shutil; shutil.rmtree('src')"`,
      `python -c "import shutil; shutil.rmtree('$TARGET')"`,
      `python -c "import subprocess; subprocess.run(['git', 'clean', '-fd'])"`,
      `python -c "import subprocess; subprocess.run('rd /s /q build', shell=True)"`,
      `py -c "import os; os.system('rm -rf src')"`,
      `python -c "import sqlite3; sqlite3.connect('app.db').execute('DROP TABLE users')"`,
    ]) {
      const result = await evaluateDangerousCommand(command, cwd);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /inline .* script uses .*can delete data/, command);
    }
    for (const command of ['node -e "$(cat script.js)"', 'python -c "$SCRIPT"']) {
      const result = await evaluateDangerousCommand(command, cwd);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /computed from shell values.*script file/, command);
    }
  });
});

void test('treats quoted heredoc bodies as data unless an interpreter or shell runs them', async () => {
  await temporary(async cwd => {
    for (const command of [
      "cat > notes.md <<'EOF'\nIt's done: `pnpm test` passed, $(not run) and \"quotes\" stay text.\nEOF",
      "cat > notes.md <<\\EOF\nDon't expand `this`.\nEOF\necho written",
      "cat > notes.md <<-'EOF'\n\tit's tab-indented\n\tEOF",
      "python - <<'EOF'\nimport json\nprint(json.dumps({'it': \"isn't\"}))\nEOF",
      "node --input-type=module - <<'EOF'\nconst text = `template ${1 + 1}`;\nconsole.log(text, \"it's\");\nEOF",
      "cat <<'EOF' | python -\nprint('ok')\nEOF",
      "python - <<'EOF'\nimport os; os.remove('a')\nEOF",
      "python - <<'EOF'\nnotes = '''It said DROP TABLE users; and rm -rf src'''\nprint(notes)\nEOF",
      'python - <<EOF\nprint("$HOME")\nEOF',
      "x=$(cat <<'EOF'\nit's a `body`\nEOF\n)",
      "git commit -F - <<'EOF'\nfeat: it's `done`\nEOF",
      "git commit -m \"$(cat <<'EOF'\nfeat: it's \"done\"\n\nrm -rf src\nEOF\n)\"",
      "git commit -m \"$(cat <<-EOF\n\tfeat: don't expand\n\tEOF\n)\" && git log -1",
      'cat > out.txt <<EOF\nhead $(git rev-parse HEAD) isn\'t quoted\nEOF',
      "echo $((1<<2))",
    ]) {
      assert.deepEqual(await evaluateDangerousCommand(command, cwd), { decision: 'allow', diagnostics: [] }, command);
    }
    for (const [command, reason] of [
      ["cat <<'EOF' | python -\nimport shutil\nshutil.rmtree('src')\nEOF", /heredoc python script uses rmtree.*can delete data/],
      ["x=$(python - <<'EOF'\nimport shutil; shutil.rmtree('src')\nEOF\n)", /heredoc python script uses rmtree/],
      ["node - <<'EOF'\nrequire('child_process').execSync('git clean -fd')\nEOF", /heredoc node script uses a process that runs git clean/],
      ['python - <<EOF\n$SCRIPT\nEOF', /unquoted heredoc is computed from shell values/],
      ["bash <<'EOF'\nrm -rf src\nEOF", /forced recursive deletion/],
      ["cat <<'EOF' | sh\ngit clean -fd\nEOF", /git clean/],
      ["sqlite3 app.db <<'EOF'\nDROP TABLE users;\nEOF", /destructive SQL/],
      ["ruby <<'EOF'\nputs 1\nEOF", /ruby script in a heredoc/],
      ['cat > out.txt <<EOF\nnow $(rm -rf src)\nEOF', /forced recursive deletion/],
      ["cat > out.txt <<EOF\nit's '$(rm -rf src)'\nEOF", /forced recursive deletion/],
      ["cat > notes.md <<'EOF'\ntext\nEOF\nrm -rf src", /forced recursive deletion/],
      ['git commit -m "$(cat <<EOF\nfeat: $(rm -rf src)\nEOF\n)"', /forced recursive deletion/],
      ["echo \"$(bash <<'EOF'\nrm -rf src\nEOF\n)\"", /forced recursive deletion/],
      ["echo \"$(cat <<'EOF'\nit's\nEOF\n) $(rm -rf src)\"", /forced recursive deletion/],
    ] as const) {
      const result = await evaluateDangerousCommand(command, cwd);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), reason, command);
    }
  });
});

void test('fails closed on malformed and oversized inspection inputs', async () => {
  await temporary(async cwd => {
    const malformed = await evaluateDangerousCommand(`echo "unterminated`, cwd);
    assert.equal(malformed.decision, 'block');
    assert.match(malformed.diagnostics.join('\n'), /malformed.*heredoc.*script file/);
    const oversized = await evaluateDangerousCommand(`echo ${'x'.repeat(64 * 1024)}`, cwd);
    assert.equal(oversized.decision, 'block');
    assert.match(oversized.diagnostics.join('\n'), /inspection limit/i);
  });
});

void test('never executes inspected command text', async () => {
  await temporary(async cwd => {
    const marker = path.join(cwd, 'must-not-exist').replaceAll('\\', '/');
    assert.equal((await evaluateDangerousCommand(`node -e "require('node:fs').writeFileSync('${marker}', 'ran')"`, cwd)).decision, 'allow');
    await assert.rejects(access(marker), /ENOENT/);
  });
});

void test('allows forced deletion of globs whose literal parent lies beneath a temp root, or of prefixed children of a temp root', async () => {
  await temporary(async cwd => {
    const root = cwd.replaceAll('\\', '/');
    const systemTemp = tmpdir().replaceAll('\\', '/');
    assert.deepEqual(
      await decisions([
        `rm -rf ${root}/stills-*`, `rm -rf ${root}/a/*.png`, 'rm -rf *', 'rm -rf packages/ui/storybook-static', 'rm -rf .vitest .features-gen',
        `rm -rf ${systemTemp}/mpx-probe-*`,
      ], cwd),
      ['allow', 'allow', 'allow', 'allow', 'allow', 'allow'],
    );
    for (const command of [`rm -rf ${systemTemp}/mpx-probe*/.git`, `rm -rf ${root}/a*/.git`, `rm -rf ${systemTemp}/*`, `rm -rf ${systemTemp}/./*`, `rm -rf ${systemTemp}/../x*`, `rm -rf ${root}/clone/.git`, `rm -rf ${root}/../*`, 'rm -rf src/*', 'rm -rf ~/scratch/*', 'rm -rf /*']) {
      assert.equal((await evaluateDangerousCommand(command, cwd)).decision, 'block', command);
    }
    assert.equal((await evaluateDangerousCommand('rm -rf *', path.resolve('.'))).decision, 'block');
  });
});

void test('a first cd into an existing directory sets the deletion directory even after ;, a heredoc or control flow', async () => {
  await temporary(async cwd => {
    const root = cwd.replaceAll('\\', '/');
    await mkdir(path.join(cwd, 'child'));
    const elsewhere = path.resolve('.');
    const heredoc = `cd ${root}/child && cat > notes.md <<'EOF'\nrm -rf src\nEOF\nrm -rf output`;
    assert.deepEqual(
      await decisions([
        `cd ${root}/child; rm -rf output`, `cd ${root}/child && ls; rm -rf output stills-*`, heredoc,
        `cd ${root}/child; for name in a b; do echo $name; done; rm -rf output`,
      ], elsewhere),
      ['allow', 'allow', 'allow', 'allow'],
    );
    for (const command of [
      `cd ${root}/missing; rm -rf output`,
      `ls; cd ${root}/child; rm -rf output`,
      `cd ${root}/child; cd ${elsewhere.replaceAll('\\', '/')}; rm -rf output`,
      `cd ${root}/child extra; rm -rf output`,
      `cd ${root}/child && builtin cd ${elsewhere.replaceAll('\\', '/')} && rm -rf output`,
      `cd ${root}/child; for name in a b; do cd ${elsewhere.replaceAll('\\', '/')}; done; rm -rf output`,
      `cd ${root}/child; if true; then source ./x.sh; fi; rm -rf output`,
      `true && cd ${root}/child; rm -rf output`,
      `bash -c "cd ${root}/child; rm -rf output"`,
    ]) {
      assert.equal((await evaluateDangerousCommand(command, elsewhere)).decision, 'block', command);
    }
  });
});

void test('deletion through a junction or symbolic link is blocked and points to remove-link', async () => {
  await temporary(async cwd => {
    const target = path.join(cwd, 'target');
    const link = path.join(cwd, 'link').replaceAll('\\', '/');
    await mkdir(target);
    symlinkSync(target, link, 'junction');
    for (const command of [
      `powershell -Command 'Remove-Item -Recurse -Force ${link}'`,
      `rm -rf ${link}/`,
      `powershell -Command '[IO.Directory]::Delete("${link}", $false)'`,
      `powershell -Command '(Get-Item ${link}).Delete()'`,
      `rm -rf ${link}/*`,
      `powershell -Command 'Remove-Item -Rec ${link}'`,
    ]) {
      const result = await evaluateDangerousCommand(command, cwd);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /remove-link <path>/, command);
    }
    assert.deepEqual(await decisions([`rm -rf ${link}`, `remove-link ${link}`, `powershell -Command 'remove-link ${link}'`], cwd), ['allow', 'allow', 'allow']);
    // `target` is itself a generated-directory name, so the linked-to folder needs a neutral one.
    const outside = path.join(cwd, 'outside');
    await mkdir(path.join(outside, 'src'), { recursive: true });
    await mkdir(path.join(cwd, 'node_modules'));
    symlinkSync(outside, path.join(cwd, 'node_modules', 'link'), 'junction');
    symlinkSync(outside, path.join(cwd, 'node_modules', '[link]'), 'junction');
    const absolute = cwd.replaceAll('\\', '/');
    for (const command of [
      'rm -rf node_modules/link/src/*',
      'rm -rf node_modules/link/src',
      "powershell -Command 'Remove-Item -Recurse -Force node_modules/link/src'",
      `rm -rf ${absolute}/node_modules/link/src`,
      'rm -rf node_modules/*/src',
      'rm -rf node_modules/l?nk/src/*',
      'rm -r node_modules/link/src',
      "rm -rf 'node_modules/[link]/src'",
      "powershell -Command 'Remove-Item -Recurse -Force node_modules/l*'",
      'cmd /c rd /s /q node_modules\\link\\src',
    ]) {
      const result = await evaluateDangerousCommand(command, cwd);
      assert.equal(result.decision, 'block', command);
      assert.match(result.diagnostics.join('\n'), /follows a junction or symbolic link/, command);
    }
    await mkdir(path.join(cwd, 'node_modules', '.pnpm', 'package', 'cache'), { recursive: true });
    symlinkSync(path.join(cwd, 'node_modules', '.pnpm', 'package'), path.join(cwd, 'node_modules', 'package'), 'junction');
    await mkdir(path.join(cwd, 'node_modules', `${'a'.repeat(180)}b`));
    // A path through a link into generated content passes, and so does rm on a link it names, which removes
    // only the link; a glob of a link's contents deletes what its target holds.
    const started = Date.now();
    assert.deepEqual(
      await decisions(['rm -rf node_modules/.cache', 'rm -rf node_modules/package/cache', 'rm -rf node_modules/*/cache', 'rm -rf node_modules/a[/src', 'rm -rf node_modules/l*', 'rm -rf node_modules/*a*a*a*a*a*a/src', 'rm -rf node_modules/package/*'], cwd),
      ['allow', 'allow', 'allow', 'allow', 'allow', 'allow', 'block'],
    );
    assert.ok(Date.now() - started < 3000, 'glob matching stays linear');
    const linkedCwd = path.join(outside, 'linked-project');
    symlinkSync(cwd, linkedCwd, 'junction');
    assert.deepEqual(await decisions(['rm -r notes', 'rm -rf node_modules/package/cache'], linkedCwd), ['allow', 'allow']);
  });
});

void test('a heredoc operator after a comment inside a quoted substitution is not trusted as data', async () => {
  await temporary(async cwd => {
    const result = await evaluateDangerousCommand('echo "$(true # <<\'true\'\nrm -rf src\ntrue\n)"', cwd);
    assert.equal(result.decision, 'block');
  });
});
