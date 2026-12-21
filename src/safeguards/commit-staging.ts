import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PolicyResult } from './contracts.js';
import { gitCall, readOnlyCommand } from './git-command.js';
import { inspectStaticShell, readHeredocBody, type StaticShellCommand } from './shell.js';
import { scanStagedSecrets } from './staged-secrets.js';

const TRUSTED_GIT_CWD = path.dirname(fileURLToPath(import.meta.url));
const REPLAY_TIMEOUT_MS = 4_000;
const COMMIT_VALUE_OPTIONS = new Set(['-m', '--message', '-F', '--file', '-C', '--reuse-message', '-c', '--reedit-message', '--fixup', '--squash', '--author', '--date', '-t', '--template', '--cleanup', '--trailer']);
const COMMIT_SHORT_VALUE_FLAGS = new Set(['m', 'F', 'C', 'c', 't']);
const INTERACTIVE_STAGING = new Set(['-p', '--patch', '-i', '--interactive', '-e', '--edit', '--pathspec-from-file', '--pathspec-file-nul']);
const CONTENT_FREE_TOOLS = new Set(['rm', 'rmdir', 'mkdir', 'touch']);

/** Git operations that cannot add content to the index, so leaving them out of the replay only widens the scan. */
function addsNoContent(operation: string, args: readonly string[]): boolean {
  if (operation === 'rm' || operation === 'mv') return true;
  if (operation === 'restore') {
    const end = args.indexOf('--');
    const options = (end < 0 ? args : args.slice(0, end)).filter(arg => arg.startsWith('-'));
    // Only unstaging: a source or worktree option, even inside a cluster such as -sHEAD or -SW, writes content.
    return options.some(arg => arg === '--staged' || arg === '-S') && options.every(arg => ['--staged', '-S', '-q', '--quiet'].includes(arg));
  }
  // Without a commit, reset only unstages; a ref would move HEAD, which the scan compares against.
  if (operation === 'reset') {
    const end = args.indexOf('--');
    return (end < 0 ? args : args.slice(0, end)).every(arg => arg === '-q' || arg === '--quiet');
  }
  // A new branch at HEAD leaves the index and HEAD's tree as they are.
  if (operation === 'switch') return args.length === 2 && ['-c', '-C', '--create', '--force-create'].includes(args[0] ?? '');
  if (operation === 'checkout') return args.length === 2 && ['-b', '-B'].includes(args[0] ?? '');
  return false;
}

/** A `git add` the command runs before a commit, replayed into a copy of the index to see what the commit records. */
export interface StagingStep { readonly cwd: string; readonly args: readonly string[] }
export interface CommitPlan {
  readonly commitDirectories: readonly (string | undefined)[];
  readonly staging: readonly StagingStep[];
  /** For each commit, how many staging steps run before it records the index. */
  readonly stagedBeforeCommit: readonly number[];
}

// Ignore and attribute files decide what `git add` stages, so a step that touches one changes the replay's result.
// A pathspec with magic (`:(top).gitignore`) can name one without a plain path.
const GIT_CONTROL_FILE = /(?:^|[\\/):])\.git(?:ignore|attributes|modules)?(?:$|[\\/])|^:/iu;

function commitStaging(args: readonly string[]): { all: boolean; pathspecs: string[]; unsupported?: string } {
  let all = false;
  const pathspecs: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '--') { pathspecs.push(...args.slice(index + 1)); break; }
    if (arg === '-p' || arg === '--patch' || arg === '--interactive' || arg.startsWith('--pathspec-from-file')) return { all, pathspecs, unsupported: arg };
    if (arg === '-a' || arg === '--all') { all = true; continue; }
    if (arg.startsWith('--')) { if (!arg.includes('=') && COMMIT_VALUE_OPTIONS.has(arg)) index += 1; continue; }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let flag = 1; flag < arg.length; flag += 1) {
        const letter = arg[flag] ?? '';
        if (letter === 'a') all = true;
        if (letter === 'p') return { all, pathspecs, unsupported: arg };
        // `-S` and `-u` take only an attached value, which is the rest of the cluster.
        if (letter === 'S' || letter === 'u') break;
        if (COMMIT_SHORT_VALUE_FLAGS.has(letter)) { if (flag === arg.length - 1) index += 1; break; }
      }
      continue;
    }
    pathspecs.push(arg);
  }
  return { all, pathspecs };
}

// Stand in for literal heredocs so the shell parser keeps the commands around them. Each is numbered so
// its body can be checked where it lands, and carries a random part so no literal word can match it.
const HEREDOC_PLACEHOLDER_PREFIX = '__mpx_heredoc_';
const HEREDOC_PLACEHOLDER = /__mpx_heredoc_[0-9a-f]+_(?:input|text)_\d+__/gu;
// The delimiter must end the word: bash reads <<'EOF'x or <<EOF+ as a different delimiter.
const HEREDOC_OPERATOR = /^<<(-?)[ \t]*(?:'([A-Za-z_][\w.-]*)'|"([A-Za-z_][\w.-]*)"|(\\?)([A-Za-z_][\w.-]*))(?=[\s;&|<>()]|$)/u;
const HEREDOC_TEXT_SUBSTITUTION = /^\$\([ \t]*cat[ \t]*(<<-?[ \t]*(?:'[\w.-]+'|"[\w.-]+"|\\?[\w.-]+))[ \t]*\r?\n/u;
const EXPANDING_HEREDOC = 'a heredoc with an unquoted delimiter expands shell values';
// Commands that send heredoc text away as data, and commands that pass it on, which is data unless their
// output is piped into something other than git commit. Anything else may run a commit written in it.
const HEREDOC_SENDERS = new Set(['gh', 'glab']);
const HEREDOC_PASSTHROUGH = new Set(['cat', 'echo', 'printf', 'grep', 'head', 'tail', 'wc', 'jq', 'sort']);
// A git option whose value is a message: `-m`, `--message`, or a cluster of value-free flags ending in m.
const GIT_MESSAGE_OPTION = /^(?:--message|-[aqvsen]*m)$/u;
const GIT_ATTACHED_MESSAGE = /^(?:--message=|-[aqvsen]*m)./u;
export const COMMIT_FORM_HINT = 'Run git commit as a plain command, outside loops, conditionals, groups and shell wrappers, after at most literal git add, git rm or git mv; pass a multi-line message through a heredoc with a quoted delimiter: git commit -m "$(cat <<\'EOF\' ... EOF)" or git commit -F - <<\'EOF\'.';

interface HeredocStart { readonly delimiter: string; readonly stripTabs: boolean; readonly literal: boolean; readonly length: number }
interface LiteralHeredoc { readonly placeholder: string; readonly body: string; readonly input: boolean }
interface PreparedCommand { readonly text: string; readonly heredocs: readonly LiteralHeredoc[]; readonly problem?: string }

function heredocStart(text: string): HeredocStart | undefined {
  const operator = HEREDOC_OPERATOR.exec(text);
  if (!operator) return undefined;
  const quoted = operator[2] ?? operator[3];
  return { delimiter: quoted ?? operator[5] ?? '', stripTabs: operator[1] === '-', literal: quoted !== undefined || operator[4] === '\\', length: operator[0].length };
}

/** The body that starts at `start`, or undefined when its delimiter line never comes. */
function closedBody(command: string, start: number, heredoc: HeredocStart): { text: string; end: number } | undefined {
  const body = readHeredocBody(command, start, heredoc.delimiter, heredoc.stripTabs);
  return body.closed ? body : undefined;
}

/** Bash expands `$` and backticks in a body whose delimiter is unquoted, which can run commands. */
function expandsShellValues(heredoc: HeredocStart, body: string): boolean {
  return !heredoc.literal && /[$`]/u.test(body);
}

/**
 * The command with literal heredocs taken out, so the shell parser sees the commands around them: a body
 * fed to a command's input becomes a placeholder argument, and `$(cat <<'EOF' ... EOF)` becomes a
 * placeholder word. Bodies are never parsed as commands; `inspectPart` checks where each one lands. When a
 * heredoc cannot be taken out safely the command is returned unchanged, so inspection fails closed, with
 * `problem` naming why.
 */
function withoutLiteralHeredocs(command: string): PreparedCommand {
  let output = '';
  let quote: "'" | '"' | undefined;
  let problem: string | undefined;
  const heredocs: LiteralHeredoc[] = [];
  const pending: { heredoc: HeredocStart; placeholder: string }[] = [];
  const unchanged = (reason?: string): PreparedCommand => ({ text: command, heredocs: [], ...(reason ?? problem ? { problem: reason ?? problem } : {}) });
  const nonce = randomBytes(6).toString('hex');
  const placeholder = (kind: 'input' | 'text'): string => `${HEREDOC_PLACEHOLDER_PREFIX}${nonce}_${kind}_${heredocs.length + pending.length}__`;
  if (command.replace(/["'\\]/gu, '').includes(HEREDOC_PLACEHOLDER_PREFIX)) return unchanged();
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index] ?? '';
    if (quote === "'") {
      if (character === "'") quote = undefined;
      output += character;
      continue;
    }
    if (character === '\\') {
      output += command.slice(index, index + 2);
      index += 1;
      continue;
    }
    // Unquoted, the text would be split into words, which may be options.
    if (character === '$' && command[index + 1] === '(' && quote === '"' && pending.length === 0) {
      const substitution = HEREDOC_TEXT_SUBSTITUTION.exec(command.slice(index));
      const heredoc = substitution ? heredocStart(substitution[1] ?? '') : undefined;
      const body = substitution && heredoc ? closedBody(command, index + substitution[0].length, heredoc) : undefined;
      const closing = body ? /^\s*\)/u.exec(command.slice(body.end)) : null;
      if (heredoc && body && closing) {
        if (expandsShellValues(heredoc, body.text)) problem = EXPANDING_HEREDOC;
        else {
          const word = placeholder('text');
          heredocs.push({ placeholder: word, body: body.text, input: false });
          output += word;
          index = body.end + closing[0].length - 1;
          continue;
        }
      }
    }
    if (quote === '"') {
      if (character === '"') quote = undefined;
      output += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      output += character;
      continue;
    }
    if (character === '#' && (index === 0 || /[\s;&|(]/u.test(command[index - 1] ?? ''))) {
      const end = command.indexOf('\n', index);
      output += command.slice(index, end < 0 ? command.length : end);
      index = (end < 0 ? command.length : end) - 1;
      continue;
    }
    if (character === '\n' && pending.length > 0) {
      let cursor = index + 1;
      for (const { heredoc, placeholder: word } of pending) {
        const body = closedBody(command, cursor, heredoc);
        if (!body) return unchanged('a heredoc has no closing delimiter line');
        if (expandsShellValues(heredoc, body.text)) return unchanged(EXPANDING_HEREDOC);
        heredocs.push({ placeholder: word, body: body.text, input: true });
        cursor = body.end;
      }
      pending.length = 0;
      output += '\n';
      index = cursor - 1;
      continue;
    }
    if (character === '<' && command[index + 1] === '<' && command[index + 2] !== '<' && command[index - 1] !== '<') {
      const heredoc = heredocStart(command.slice(index));
      if (!heredoc) return unchanged();
      const word = placeholder('input');
      pending.push({ heredoc, placeholder: word });
      output += ` ${word} `;
      index += heredoc.length - 1;
      continue;
    }
    output += character;
  }
  if (pending.length > 0) return unchanged('a heredoc has no body');
  // Nested quotes inside an expansion can end a quote where this scan does not, so with any expansion left
  // the scan may have misplaced a heredoc; the original command then fails inspection instead.
  if (output !== command && /\$[({]|`/u.test(output)) return unchanged();
  return { text: output, heredocs, ...(problem ? { problem } : {}) };
}

// `git`, options with an optional value that cannot start with `-` (so each word has one reading and the
// match stays linear), then `commit`: a commit the shell parser could not reach is still recognised.
const GIT_COMMIT = /(?:^|[\s;&|()`{"'\\/])git(?:\.exe)?\s+(?:-\S+\s+(?:(?:"[^"]*"|'[^']*'|[^\s"'-]\S*)\s+)?)*commit(?=$|[\s;&|()`}<>])/u;
const MAXIMUM_PREFIX_ATTEMPTS = 100;

// A redirection with its target, which may be quoted, escaped or concatenated: `>"my \" log"`, `>|x`, `2>&1`, `>a\ b`.
const REDIRECTION = /(?:\d|&)?[<>]{1,2}[&|]?\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s;&|()<>"'\\])*/gu;
const QUOTING = /["'\\]/gu;

/** Whether text names a git commit, also once redirections, quotes and backslashes that bash removes are gone. */
function mentionsCommit(text: string): boolean {
  return [text, text.replace(QUOTING, ''), text.replace(REDIRECTION, ' ').replace(QUOTING, '')].some(variant => GIT_COMMIT.test(variant));
}

/** Where `;`, `&&`, `||` or a line break ends a command list outside quotes, substitutions and groups. */
function listSeparators(text: string): number[] {
  const separators: number[] = [];
  let quote: "'" | '"' | '`' | undefined;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? '';
    if (quote === "'") { if (character === "'") quote = undefined; continue; }
    if (character === '\\') { index += 1; continue; }
    if (quote) { if (character === quote) quote = undefined; continue; }
    if (character === "'" || character === '"' || character === '`') quote = character;
    else if (character === '(' || character === '{') depth += 1;
    else if (character === ')' || character === '}') depth -= 1;
    else if (depth === 0 && (character === ';' || character === '\n' || ((character === '&' || character === '|') && text[index + 1] === character))) separators.push(index);
  }
  return separators;
}

interface InspectedPart {
  readonly text: string;
  readonly commands: readonly StaticShellCommand[];
  readonly complete: boolean;
  /** Placeholders of heredocs that may run as code naming a git commit, or whose text decides what git runs. */
  readonly hiding: readonly string[];
}

/** Whether heredoc text at `index` of a call is read as data, never as a command, git operation or path. */
function readsHeredocAsData(call: StaticShellCommand, index: number, input: boolean): boolean {
  if (index === 0) return false;
  if (gitCall(call)) {
    if (input) return true;
    const word = call.words[index]?.value ?? '';
    return GIT_MESSAGE_OPTION.test(call.words[index - 1]?.value ?? '') || GIT_ATTACHED_MESSAGE.test(word) && !word.startsWith(HEREDOC_PLACEHOLDER_PREFIX);
  }
  const program = path.basename(call.words[0]?.value ?? '').replace(/\.exe$/iu, '');
  if (HEREDOC_SENDERS.has(program)) return true;
  if (!HEREDOC_PASSTHROUGH.has(program)) return false;
  if (call.stdout.kind !== 'pipe') return true;
  const consumer = gitCall({ words: call.stdout.into, cwd: undefined, hasRedirection: false, writesFile: false, stdout: { kind: 'inherited' } });
  return consumer?.operation === 'commit' && !consumer.configured;
}

function inspectPart(text: string, cwd: string, heredocs: readonly LiteralHeredoc[]): InspectedPart {
  const inspected = inspectStaticShell(text, cwd, { trustFirstDirectoryChange: true });
  const placed = heredocs.filter(heredoc => text.includes(heredoc.placeholder));
  const asData = new Set<string>();
  const runs = new Set<string>();
  for (const call of inspected.commands) {
    for (const [index, word] of call.words.entries()) {
      for (const [found] of word.value.matchAll(HEREDOC_PLACEHOLDER)) {
        const heredoc = placed.find(candidate => candidate.placeholder === found);
        if (!heredoc) continue;
        if (readsHeredocAsData(call, index, heredoc.input)) asData.add(found);
        else if (index === 0 || gitCall(call)) runs.add(found);
      }
    }
  }
  const hiding = placed.filter(heredoc => runs.has(heredoc.placeholder) || !asData.has(heredoc.placeholder) && mentionsCommit(heredoc.body)).map(heredoc => heredoc.placeholder);
  const inputs = new Set(placed.filter(heredoc => heredoc.input).map(heredoc => heredoc.placeholder));
  const commands = inspected.commands.map(call => call.words.some(word => inputs.has(word.value))
    ? { ...call, words: call.words.filter(word => !inputs.has(word.value)) }
    : call);
  const complete = hiding.length === 0 && inspected.diagnostics.length === 0 && inspected.uninspected.length === 0;
  return { text, commands, complete, hiding };
}

const isCommit = (call: StaticShellCommand): boolean => gitCall(call)?.operation === 'commit';

/**
 * The longest prefix, ending at a list separator, that is fully inspected and after which nothing commits:
 * what runs after the last commit cannot change what it records. A cut inside a quote or group leaves the
 * prefix uninspectable, so a misplaced cut is never trusted.
 */
function throughLastCommit(prepared: PreparedCommand, cwd: string, hiding: readonly string[]): InspectedPart | undefined {
  const { text, heredocs } = prepared;
  for (const separator of listSeparators(text).reverse().slice(0, MAXIMUM_PREFIX_ATTEMPTS)) {
    const rest = text.slice(separator);
    if (mentionsCommit(rest) || hiding.some(placeholder => rest.includes(placeholder))) return undefined;
    const prefix = inspectPart(text.slice(0, separator), cwd, heredocs);
    if (prefix.complete) return prefix;
  }
  return undefined;
}

/**
 * The staging a command's commits depend on, or why it cannot be determined. Commands before the last
 * commit may only read, stage literal paths, or run steps that add no content, such as creating a
 * branch, unstaging, removing files or creating directories and empty files. `unscannable` names a
 * commit whose staged content cannot be inspected at all.
 */
export function plannedCommitStaging(command: string, cwd: string): CommitPlan | { reason: string } | { unscannable: string } | undefined {
  const prepared = withoutLiteralHeredocs(command);
  const whole = inspectPart(prepared.text, cwd, prepared.heredocs);
  let scope: InspectedPart | undefined = whole;
  if (!whole.complete) {
    if (!whole.commands.some(isCommit) && whole.hiding.length === 0 && !mentionsCommit(prepared.text)) return undefined;
    scope = throughLastCommit(prepared, cwd, whole.hiding);
    if (!scope) return { unscannable: prepared.problem ?? (whole.hiding.length > 0 ? 'heredoc text may run a git commit' : 'the shell parser cannot follow the commands up to the commit') };
  }
  const calls = scope.commands;
  const lastCommit = calls.findLastIndex(isCommit);
  if (lastCommit < 0) return undefined;
  if (/\.git[\\/]index\s*[<>]|\bGIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR)\b/iu.test(scope.text)) return { reason: 'the command cannot be fully inspected' };
  const commitDirectories: (string | undefined)[] = [];
  const staging: StagingStep[] = [];
  const stagedBeforeCommit: number[] = [];
  for (const [index, call] of calls.slice(0, lastCommit + 1).entries()) {
    const git = gitCall(call);
    if (index < lastCommit && call.writesFile) return { reason: 'a redirection writes a file before the commit' };
    if (git?.operation === 'commit') {
      const details = commitStaging(git.args);
      if (details.unsupported) return { reason: `git commit ${details.unsupported} stages interactively` };
      commitDirectories.push(git.cwd);
      if (details.all || details.pathspecs.length > 0) {
        if (!git.cwd || git.configured || call.words.some(word => word.dynamic && details.pathspecs.includes(word.value))) return { reason: 'the files git commit stages are not literal' };
        staging.push({ cwd: git.cwd, args: details.all ? ['-u'] : ['--', ...details.pathspecs] });
      }
      stagedBeforeCommit.push(staging.length);
    } else if (git?.operation === 'add') {
      if (!git.cwd || git.configured || call.words.some(word => word.dynamic)) return { reason: 'git add has an unresolved directory or dynamic paths' };
      if (git.args.some(arg => INTERACTIVE_STAGING.has(arg.split('=')[0] ?? ''))) return { reason: 'git add stages interactively or from a file' };
      staging.push({ cwd: git.cwd, args: git.args });
    } else if (git ? git.configured || !addsNoContent(git.operation, git.args) && !readOnlyCommand(call) : !readOnlyCommand(call) && !(CONTENT_FREE_TOOLS.has(call.words[0]?.value ?? '') && !call.writesFile)) {
      return { reason: `${call.words[0]?.value ?? 'a command'} may change files or the index before the commit` };
    } else if (!readOnlyCommand(call) && call.words.slice(1).some(word => word.dynamic || GIT_CONTROL_FILE.test(word.value))) {
      return { reason: `${call.words[0]?.value ?? 'a command'} changes a Git ignore or attribute file before the commit` };
    }
  }
  return { commitDirectories, staging, stagedBeforeCommit };
}

function runGit(cwd: string, args: readonly string[], environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], { cwd: TRUSTED_GIT_CWD, env: environment, encoding: 'utf8', timeout: REPLAY_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (error) reject(error); else resolve(stdout);
    });
  });
}

async function repositoryOf(cwd: string): Promise<{ top: string; index: string }> {
  const [top, index] = (await runGit(cwd, ['rev-parse', '--show-toplevel', '--git-path', 'index'])).split(/\r?\n/u);
  if (!top || !index) throw new Error('not a Git work tree');
  return { top: path.resolve(top), index: path.resolve(cwd, index) };
}

const UNRESOLVED_REPOSITORY: PolicyResult = { decision: 'block', diagnostics: ['Blocked git commit: the staged-secret scan cannot resolve the repository it commits to. Run it from a literal directory (cd <dir> or git -C <dir>) without -c, --git-dir or --work-tree.'] };

/**
 * A commit directory that an earlier command in the same call creates does not exist yet; its nearest
 * existing ancestor finds the same repository.
 */
function existingDirectory(directory: string): string {
  let current = path.resolve(directory);
  while (!existsSync(current) && path.dirname(current) !== current) current = path.dirname(current);
  return current;
}

/** Scan what each commit will record: replay the staging into a copy of the index and scan that. */
export async function scanPlannedCommits(plan: CommitPlan): Promise<PolicyResult[]> {
  if (plan.commitDirectories.some(directory => !directory)) return [UNRESOLVED_REPOSITORY];
  // A same-call git add can fail or be skipped (`;`, `||`), and the commit then records the index as it is now.
  const results = await Promise.all([...new Set((plan.commitDirectories as string[]).map(existingDirectory))].map(directory => scanStagedSecrets(directory)));
  if (plan.staging.length === 0) return results;
  const replayFailed: PolicyResult = { decision: 'block', diagnostics: ['The staged-secret scan could not replay this command\'s git add; run git add in a separate tool call before git commit.'] };
  let scratch: string | undefined;
  try {
    scratch = await mkdtemp(path.join(tmpdir(), 'mpx-index-'));
    const indexes = new Map<string, string>();
    const indexOf = async (cwd: string): Promise<{ top: string; index: string }> => {
      const repository = await repositoryOf(cwd);
      let index = indexes.get(repository.top);
      if (!index) {
        index = path.join(scratch as string, `index-${indexes.size}`);
        await copyFile(repository.index, index).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
        indexes.set(repository.top, index);
      }
      return { top: repository.top, index };
    };
    // Each commit records the index as it stands then, so scan it at every commit, not only after the last staging.
    let replayed = 0;
    for (const [commit, directory] of plan.commitDirectories.entries()) {
      if (!directory) return [UNRESOLVED_REPOSITORY];
      for (; replayed < (plan.stagedBeforeCommit[commit] ?? plan.staging.length); replayed += 1) {
        const step = plan.staging[replayed] as StagingStep;
        const { index } = await indexOf(step.cwd);
        await runGit(step.cwd, ['-c', 'core.fsmonitor=false', 'add', ...step.args], { ...process.env, GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: '0' });
      }
      const { top, index } = await indexOf(existingDirectory(directory));
      results.push(await scanStagedSecrets(top, { indexFile: index }));
    }
    return results;
  } catch {
    return [replayFailed];
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
