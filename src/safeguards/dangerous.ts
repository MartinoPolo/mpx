import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, type Dirent } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const TRUSTED_GIT_CWD = path.dirname(fileURLToPath(import.meta.url));
import type { PolicyResult } from './contracts.js';
import { existingDirectoryChange, heavyJobWords, inspectStaticShell, isHeavyJob, readHeredocBody } from './shell.js';

interface Word {
  readonly value: string;
  readonly dynamic: boolean;
  /** The word starts with a quote, so PowerShell reads it as a string, never as a command name. */
  readonly quoted?: boolean;
}

type Token = Word | { readonly operator: string };

const MAX_COMMAND_LENGTH = 64 * 1024;
const GIT_TIMEOUT_MS = 2_000;
const PROTECTED_BRANCHES = new Set(['main', 'master', 'dev', 'prod']);
const PROTECTED_DELETE_COMPONENTS = new Set([
  '.git',
  'src',
  'source',
  'package',
  'packages',
  'worktree',
  'worktrees',
]);
const WORKTREE_CONTAINER_COMPONENTS = new Set(['worktree', 'worktrees']);
const SHELL_KEYWORD_PREFIXES = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '{', '!']);
const ORPHANED_WORKTREE_SCAN_DIRECTORY_LIMIT = 20_000;
const SCRATCH_COMPONENTS = new Set(['.tmp', '.temp', '.scratch', 'tmp', 'temp', 'scratch']);
const GENERATED_COMPONENTS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.svelte-kit',
  '.nuxt',
  'coverage',
  '.cache',
  'cache',
  '.vite',
  '.tmp',
  '.temp',
  '.scratch',
  'tmp',
  'temp',
  'scratch',
  '.turbo',
  '.parcel-cache',
  '.output',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'target',
  'test-results',
  'playwright-report',
  'storybook-static',
  '.vitest',
  '.features-gen',
  '.wrangler',
  '.vercel',
  '.netlify',
  '.astro',
]);
const GIT_RECOVERABLE_COMPONENT = '__screenshots__';
const LITERAL_VARIABLE_VALUE = /^[^\t\n\r$`(){}*?[\]<>|;&!~'"\\]+$/u;

function executableName(value: string): string {
  return value.split(/[\\/]/u).at(-1)?.replace(/\.(?:exe|cmd|bat)$/iu, '').toLowerCase() ?? '';
}

function isOperator(token: Token): token is { readonly operator: string } {
  return 'operator' in token;
}

/** Pure path check used by shell, edit, write, and patch transports before file creation. */
export function isWindowsNulFileTarget(target: string): boolean {
  let value = target.trim();
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1);
  }
  const basename = value.split(/[\\/]/u).filter(Boolean).at(-1) ?? '';
  return /^nul(?:\..*)?$/iu.test(basename.replace(/[ .]+$/u, ''));
}

function tokenize(command: string, variables: ReadonlyMap<string, string> = new Map()): { tokens: Token[]; malformed: boolean } {
  const tokens: Token[] = [];
  let value = '';
  let dynamic = false;
  let quote: "'" | '"' | undefined;
  let malformed = false;
  let quoted = false;

  const finishWord = (): void => {
    if (value !== '' || dynamic) tokens.push(quoted ? { value, dynamic, quoted } : { value, dynamic });
    value = '';
    dynamic = false;
    quoted = false;
  };
  const expandKnownVariable = (index: number): number => {
    const reference = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/u.exec(command.slice(index));
    const replacement = variables.get(reference?.[1] ?? reference?.[2] ?? '');
    if (!reference || replacement === undefined) return 0;
    if (quote !== '"' && /\s/u.test(replacement)) {
      // An unquoted expansion splits into words; it can join only to whole words on both sides.
      if (value !== '' || dynamic || !/^(?:$|[\s;|&<>()])/u.test(command.slice(index + reference[0].length))) return 0;
      const parts = replacement.trim().split(/\s+/u);
      for (const part of parts.slice(0, -1)) tokens.push({ value: part, dynamic: false });
      value = parts.at(-1) ?? '';
      return reference[0].length;
    }
    value += replacement;
    return reference[0].length;
  };

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index] ?? '';
    if (quote === "'") {
      if (character === "'") quote = undefined;
      else value += character;
      continue;
    }
    if (quote === '"') {
      if (character === '"') {
        quote = undefined;
      } else if (character === '\\') {
        const next = command[index + 1];
        if (next !== undefined && ['$', '`', '"', '\\', '\n'].includes(next)) {
          value += next === '\n' ? '' : next;
          index += 1;
        } else {
          value += character;
        }
      } else {
        const expanded = character === '$' ? expandKnownVariable(index) : 0;
        if (expanded > 0) {
          index += expanded - 1;
          continue;
        }
        value += character;
        if (character === '$' || character === '`') dynamic = true;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      if (value === '' && !dynamic) quoted = true;
      quote = character;
      continue;
    }
    if (character === '\\') {
      const next = command[index + 1];
      if (next === undefined) {
        malformed = true;
      } else if (/\s|[;'"|&<>\\$`]/u.test(next)) {
        value += next;
        index += 1;
      } else {
        value += character;
      }
      continue;
    }
    if (character === '#' && value === '') {
      while (index < command.length && command[index] !== '\n') index += 1;
      index -= 1;
      continue;
    }
    if (/\s/u.test(character)) {
      finishWord();
      if (character === '\n' || character === '\r') tokens.push({ operator: ';' });
      continue;
    }
    const pair = `${character}${command[index + 1] ?? ''}`;
    if (['&&', '||', '>>'].includes(pair)) {
      finishWord();
      tokens.push({ operator: pair });
      index += 1;
      continue;
    }
    if (';|&>()'.includes(character)) {
      finishWord();
      tokens.push({ operator: character });
      continue;
    }
    const expanded = character === '$' ? expandKnownVariable(index) : 0;
    if (expanded > 0) {
      index += expanded - 1;
      continue;
    }
    value += character;
    if (character === '$' || character === '`') dynamic = true;
  }
  if (quote) malformed = true;
  finishWord();
  return { tokens, malformed };
}

const SHELL_CONTROL_WORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'select', 'while', 'until', 'do', 'done', 'case', 'esac', 'function', '{', '}']);

/**
 * Literal assignments certain to hold wherever the name is expanded. An assignment that starts a command
 * list always runs; one after `&&` holds only until the list can continue without it (`||`, `;`, `&`).
 * Pipelines, subshells and control flow may skip or scope an assignment, so only those before them count,
 * and any other mention of the name (loops, read, export, eval) may rebind it, so it stays dynamic.
 */
function literalAssignments(tokens: readonly Token[], cwd: string | undefined): Map<string, string> {
  interface Candidate { readonly name: string; readonly value: string; readonly index: number; validUntil: number }
  const candidates: Candidate[] = [];
  const open: Candidate[] = [];
  let commandStart = 0;
  let previousOperator: string | undefined;
  // Whether every command since the list start is certain to succeed, so an assignment after `&&` always runs.
  let chainCertain = true;
  for (let index = 0; index <= tokens.length; index += 1) {
    const token = tokens[index];
    if (token !== undefined && !isOperator(token)) {
      if (index === commandStart && !token.dynamic && SHELL_CONTROL_WORDS.has(token.value)) break;
      continue;
    }
    const operator = token?.operator;
    if (operator === '(' || operator === ')') break;
    const words = tokens.slice(commandStart, index) as Word[];
    // A newline after `&&`, `||` or `|` continues the same list.
    if (words.length === 0 && operator === ';' && ['&&', '||', '|'].includes(previousOperator ?? '')) { commandStart = index + 1; continue; }
    const assignments = words.map(word => word.dynamic ? null : /^([A-Za-z_]\w*)=(.+)$/su.exec(word.value));
    const assignsOnly = words.length > 0 && assignments.every(match => match && LITERAL_VARIABLE_VALUE.test(match[2] ?? ''));
    if (assignsOnly && [undefined, ';', '&&'].includes(previousOperator) && operator !== '|' && operator !== '&' && operator !== '>' && operator !== '>>') {
      const scoped = previousOperator === '&&' && !chainCertain;
      for (const match of assignments) {
        const candidate = { name: match![1] as string, value: match![2] as string, index: commandStart, validUntil: tokens.length };
        candidates.push(candidate);
        if (scoped) open.push(candidate);
      }
    }
    const certainDirectoryChange = commandStart === 0 && cwd !== undefined && words.length === 2 && words[0]?.value === 'cd' && !words[0].dynamic
      && existingDirectoryChange(cwd, words[1] as Word) !== undefined;
    if (operator === ';' || operator === undefined) chainCertain = true;
    else if (!(operator === '&&' && (assignsOnly || certainDirectoryChange))) chainCertain = false;
    if (operator === undefined || operator === ';' || operator === '&' || operator === '||') {
      for (const candidate of open) candidate.validUntil = index;
      open.length = 0;
    }
    previousOperator = operator;
    commandStart = index + 1;
  }
  const variables = new Map<string, string>();
  const mentionsVariable = (name: string, from: number, to: number, ignoreReferences: boolean): boolean => {
    const mention = new RegExp(`(?<!\\w)${name}(?!\\w)`, 'u');
    const reference = new RegExp(`\\$(?:\\{${name}\\}|${name}(?!\\w))`, 'gu');
    return tokens.slice(from, to).some(token => !isOperator(token) && mention.test(ignoreReferences ? token.value.replace(reference, '') : token.value));
  };
  for (const { name, value, index, validUntil } of candidates) {
    const mentions = (from: number, to: number, ignoreReferences: boolean): boolean => mentionsVariable(name, from, to, ignoreReferences);
    if (candidates.filter(other => other.name === name).length !== 1) continue;
    if (mentions(0, index, false) || mentions(index + 1, validUntil, true) || mentions(validUntil, tokens.length, false)) continue;
    variables.set(name, value);
  }
  if (cwd === undefined) return variables;
  // Each tool call starts a fresh shell from the hook's environment, so a temp root variable the command never
  // assigns holds the hook's value. Git Bash resets TEMP and TMP, so only the MPX roots qualify.
  for (const name of ['MPX_TEMP', 'MPX_TEMP_EXTRA']) {
    const value = process.env[name];
    if (!value || value.includes(path.delimiter) || candidates.some(candidate => candidate.name === name)) continue;
    if (!mentionsVariable(name, 0, tokens.length, true)) variables.set(name, value);
  }
  return variables;
}

type ShellDialect = 'posix' | 'powershell';

interface Substitutions {
  /** The command with every substitution replaced by an expansion whose value is unknown. */
  readonly outer: string;
  readonly inner: readonly string[];
  readonly failure?: string;
}

// `$@` can never be bound by a literal assignment, so the replaced word always stays dynamic.
const SUBSTITUTION_PLACEHOLDER = '$@';

function closingParenthesis(command: string, start: number): number {
  let depth = 1;
  let quote: "'" | '"' | undefined;
  for (let index = start; index < command.length; index += 1) {
    const character = command[index] ?? '';
    if (quote === "'") {
      if (character === "'") quote = undefined;
    } else if (character === '\\') {
      index += 1;
    } else if (quote === '"') {
      if (character === '"') quote = undefined;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (character === '(') {
      depth += 1;
    } else if (character === ')' && --depth === 0) {
      return index;
    }
  }
  return -1;
}

function closingBacktick(command: string, start: number): number {
  for (let index = start; index < command.length; index += 1) {
    if (command[index] === '\\') index += 1;
    else if (command[index] === '`') return index;
  }
  return -1;
}

/**
 * Separates command and process substitutions so their inner commands are inspected on their own.
 * In an unquoted heredoc body quotes are plain text, so substitutions inside them still run.
 */
function extractSubstitutions(command: string, dialect: ShellDialect, heredocBody = false): Substitutions {
  const inner: string[] = [];
  let outer = '';
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index] ?? '';
    const next = command[index + 1];
    if (heredocBody && (character === "'" || character === '"' || character === '<' || character === '>')) {
      outer += character;
      continue;
    }
    if (quote === "'") {
      if (character === "'") quote = undefined;
      outer += character;
      continue;
    }
    if (character === '\\' && dialect === 'posix') {
      outer += command.slice(index, index + 2);
      index += 1;
      continue;
    }
    if (character === '`') {
      if (dialect === 'powershell') return { outer, inner, failure: 'PowerShell backtick escapes cannot be inspected; use single-quoted strings or a script file' };
      const end = closingBacktick(command, index + 1);
      if (end < 0) return { outer, inner, failure: 'an unterminated backtick substitution cannot be inspected; use $(...) with balanced quotes or a script file' };
      inner.push(command.slice(index + 1, end).replace(/\\([\\`$])/gu, '$1'));
      outer += SUBSTITUTION_PLACEHOLDER;
      index = end;
      continue;
    }
    const processSubstitution = quote === undefined && (character === '<' || character === '>');
    if ((character === '$' || processSubstitution) && next === '(') {
      const end = closingParenthesis(command, index + 2);
      if (end < 0) return { outer, inner, failure: 'an unterminated command or process substitution cannot be inspected; balance its parentheses and quotes or use a script file' };
      inner.push(command.slice(index + 2, end));
      outer += SUBSTITUTION_PLACEHOLDER;
      index = end;
      continue;
    }
    if (quote === '"') {
      if (character === '"') quote = undefined;
    } else if (character === "'" || character === '"') {
      quote = character;
    }
    outer += character;
  }
  return { outer, inner };
}

interface Heredoc {
  readonly body: string;
  /** A quoted delimiter (`<<'EOF'`, `<<\EOF`) keeps the body free of expansions. */
  readonly literal: boolean;
}

const HEREDOC_PLACEHOLDER = /^<<__mpx_heredoc_(\d+)__$/u;
// `$(`, a simple command on the same line, then a heredoc that ends the line: `$(cat <<'EOF'`.
// A `#` could start a comment that hides the operator, so it never matches.
const QUOTED_SUBSTITUTION_HEREDOC = /^\$\(([^\n'"()`$\\<>;&|#]*)<<(-?)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\.|[^\s;&|<>()'"\\])+)[ \t]*\r?\n/u;

/** Moves heredoc bodies out of the command text, leaving a placeholder word where each one is redirected. */
function separateHeredocs(command: string, heredocs: Heredoc[]): string {
  let output = '';
  let quote: "'" | '"' | undefined;
  const pending: { index: number; delimiter: string; stripTabs: boolean; literal: boolean }[] = [];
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
    if (quote === '"') {
      // `$(` starts a command even inside double quotes, so `-m "$(cat <<'EOF' ... EOF)"` reads a heredoc
      // whose body, apostrophes included, is data rather than quoting.
      const substitution = character === '$' ? QUOTED_SUBSTITUTION_HEREDOC.exec(command.slice(index)) : null;
      const delimiterWord = substitution?.[3] ?? '';
      const delimiter = delimiterWord.replace(/\\(.)|['"]/gu, '$1');
      const body = substitution && /^[A-Za-z_]/u.test(delimiter) ? readHeredocBody(command, index + substitution[0].length, delimiter, substitution[2] === '-') : undefined;
      if (substitution && body?.closed) {
        output += `$(${substitution[1]} <<__mpx_heredoc_${heredocs.length}__ \n`;
        heredocs.push({ body: body.text, literal: /['\\]/u.test(delimiterWord) });
        index = body.end - 1;
        continue;
      }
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
      output += character;
      let cursor = index + 1;
      for (const heredoc of pending) {
        const body = readHeredocBody(command, cursor, heredoc.delimiter, heredoc.stripTabs);
        cursor = body.end;
        heredocs[heredoc.index] = { body: body.text, literal: heredoc.literal };
      }
      pending.length = 0;
      index = cursor - 1;
      continue;
    }
    // A placeholder left by an enclosing command's separation already refers to its body.
    const placeholder = /^<<__mpx_heredoc_\d+__/u.exec(command.slice(index, index + 32))?.[0];
    if (placeholder) {
      output += placeholder;
      index += placeholder.length - 1;
      continue;
    }
    const redirect = character === '<' && command[index + 1] === '<' && command[index + 2] !== '<' && command[index - 1] !== '<'
      ? /^<<(-?)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\.|[^\s;&|<>()'"\\])+)/u.exec(command.slice(index))
      : null;
    const delimiterWord = redirect?.[2] ?? '';
    const delimiter = delimiterWord.replace(/\\(.)|['"]/gu, '$1');
    if (redirect && /^[A-Za-z_]/u.test(delimiter)) {
      // Bash also treats `<<"EOF"` as literal; inspecting it as expanding only inspects more.
      pending.push({ index: heredocs.length, delimiter, stripTabs: redirect[1] === '-', literal: /['\\]/u.test(delimiterWord) });
      output += ` <<__mpx_heredoc_${heredocs.length}__ `;
      heredocs.push({ body: '', literal: true });
      index += redirect[0].length - 1;
      continue;
    }
    output += character;
  }
  return output;
}

function interpreterFamily(name: string): 'node' | 'python' | undefined {
  if (name === 'node') return 'node';
  return /^(?:python(?:\d+(?:\.\d+)*)?|pythonw|py)$/u.test(name) ? 'python' : undefined;
}

const POWERSHELL_HAZARDOUS_MEMBERS = /(?:\.|::)\s*(?:Delete\w*|Kill|Start|Invoke\w*|AddScript|AddCommand|Exec\w*|Run|ShellExecute)\s*\(|\[scriptblock\]\s*::\s*Create|(?:ForEach-Object|%)\s+(?:-MemberName\s+)?(?:Delete\w*|Kill|Start|Invoke\w*)\b/iu;

/**
 * PowerShell runs a statement as a command only when it starts with a bare word or a call operator; one
 * that starts with a variable, string, number, type or array is an expression. An assignment inside it
 * (`$item.Name = Get-Thing`) still runs its right-hand side, so those words are returned for inspection.
 */
function powerShellExpression(words: readonly Word[]): readonly Word[] | undefined {
  const first = words[0];
  if (!first || (!first.quoted && !/^[$\d@[,]/u.test(first.value))) return undefined;
  const compact = first.quoted ? null : /^\$[^\s=]*?[-+*/%]?=(?!=)(.*)$/su.exec(first.value);
  if (compact) return [...(compact[1] ? [{ value: compact[1], dynamic: /[$`]/u.test(compact[1]) }] : []), ...words.slice(1)];
  const assignment = words.findIndex(word => !word.quoted && /^[-+*/%]?=(?!=)/u.test(word.value));
  if (assignment < 0) return [];
  const remainder = words[assignment]!.value.replace(/^[-+*/%]?=/u, '');
  return [...(remainder ? [{ value: remainder, dynamic: /[$`]/u.test(remainder) }] : []), ...words.slice(assignment + 1)];
}

function powerShellHazard(script: string): string | undefined {
  return POWERSHELL_HAZARDOUS_MEMBERS.exec(script.replace(/'(?:[^']|'')*'|"[^"]*"/gu, "''"))?.[0];
}

interface Segment {
  readonly words: Word[];
  /** The operator that ended the segment; `(` means a PowerShell method call follows. */
  readonly terminator?: string;
}

function commandSegments(tokens: readonly Token[]): Segment[] {
  const segments: Segment[] = [];
  let words: Word[] = [];
  let skipRedirectTarget = false;
  for (const token of tokens) {
    if (isOperator(token)) {
      if (token.operator === '>' || token.operator === '>>') {
        if (words.at(-1)?.value.match(/^\d+$/u)) words.pop();
        skipRedirectTarget = true;
        continue;
      }
      if (words.length > 0) segments.push({ words, terminator: token.operator });
      words = [];
      skipRedirectTarget = false;
      continue;
    }
    if (skipRedirectTarget) {
      skipRedirectTarget = false;
      continue;
    }
    words.push(token);
  }
  if (words.length > 0) segments.push({ words });
  return segments;
}

const CHILD_ITEM_COMMANDS = new Set(['get-childitem', 'gci', 'ls', 'dir']);
// These pass on the objects they receive, whatever their scriptblock computes.
const PASSING_FILTERS = new Set(['where-object', 'where', '?', 'sort-object', 'sort']);
const CHILD_ITEM_VALUE_OPTIONS = new Set(['-filter', '-include', '-exclude', '-depth', '-attributes', '-erroraction', '-ea']);
// Any other parameter, including abbreviations such as -Na for -Name, makes the listed items uncertain.
const CHILD_ITEM_SWITCHES = new Set(['-directory', '-ad', '-file', '-af', '-recurse', '-force', '-hidden', '-system', '-readonly']);

/**
 * For each `Remove-Item` that receives the output of `Get-ChildItem <directory>` through only passing filters,
 * the directory words whose children it deletes.
 */
function pipedChildItemSources(segments: readonly Segment[]): Map<Word, Word | undefined> {
  const sources = new Map<Word, Word | undefined>();
  for (const [index, segment] of segments.entries()) {
    const removal = segment.words[0];
    if (!removal || removal.dynamic || removal.value.toLowerCase() !== 'remove-item' || segments[index - 1]?.terminator !== '|') continue;
    let start = index - 1;
    while (start > 0 && ['|', '(', ')'].includes(segments[start - 1]?.terminator ?? '')) start -= 1;
    const chain = segments.slice(start, index);
    const source = chain[0];
    if (!source || source.terminator !== '|' || !CHILD_ITEM_COMMANDS.has(source.words[0]?.value.toLowerCase() ?? '')) continue;
    if (chain.some((link, position) => position > 0 && chain[position - 1]?.terminator === '|' && !PASSING_FILTERS.has(link.words[0]?.value.toLowerCase() ?? ''))) continue;
    const positional: Word[] = [];
    let named: Word | undefined;
    let supported = true;
    for (let position = 1; position < source.words.length; position += 1) {
      const word = source.words[position] as Word;
      const option = word.dynamic ? '' : word.value.toLowerCase();
      if (option === '-path' || option === '-literalpath') named = source.words[++position];
      else if (CHILD_ITEM_VALUE_OPTIONS.has(option)) position += 1;
      else if (option.startsWith('-') && !CHILD_ITEM_SWITCHES.has(option)) supported = false;
      else if (!option.startsWith('-')) positional.push(word);
    }
    const directory = named ?? positional[0];
    if (supported && !directory?.value.includes(',')) sources.set(removal, directory);
  }
  return sources;
}

// A PowerShell scriptblock starts new statements, so `ForEach-Object { . $_ }` runs `. $_` as a command.
function splitPowerShellBlocks(segments: readonly Segment[]): Segment[] {
  const statements: Segment[] = [];
  for (const segment of segments) {
    let words: Word[] = [];
    const statementCount = statements.length;
    for (const word of segment.words) {
      if (word.dynamic || (word.value !== '{' && word.value !== '}')) {
        words.push(word);
        continue;
      }
      if (words.length > 0) statements.push({ words });
      words = [];
    }
    if (words.length > 0) statements.push({ words, terminator: segment.terminator });
    else if (statements.length > statementCount) statements.push({ ...(statements.pop() as Segment), terminator: segment.terminator });
  }
  return statements;
}

interface PowerShellAssignment {
  readonly name: string;
  /** Words that PowerShell evaluates on the right-hand side; empty when it is a plain value. */
  readonly command: readonly Word[];
  readonly literal?: string;
}

// PowerShell `$name = value` is an assignment, not a call of `$name`. A bare word on the right runs a
// command, so it is inspected; a lone variable or string is a value unless a method call follows.
function powerShellAssignment(segment: Segment): PowerShellAssignment | undefined {
  const [first, second, ...others] = segment.words;
  const compact = /^\$((?:env:)?[A-Za-z_]\w*)(=.*)?$/isu.exec(first?.value ?? '');
  if (!first?.dynamic || !compact) return undefined;
  const words: Word[] = [];
  const pushValue = (value: string): void => { if (value !== '') words.push({ value, dynamic: /[$`]/u.test(value) }); };
  if (compact[2] !== undefined) {
    pushValue(compact[2].slice(1));
    if (second) words.push(second, ...others);
  } else if (second && !second.dynamic && second.value.startsWith('=') && !second.value.startsWith('==')) {
    pushValue(second.value.slice(1));
    words.push(...others);
  } else return undefined;
  const name = (compact[1] as string).toLowerCase();
  const methodCall = segment.terminator === '(';
  const [value] = words;
  if (!value) return { name, command: [] };
  if (words.length === 1 && !methodCall) {
    return value.dynamic ? { name, command: [] } : { name, command: words, literal: value.value };
  }
  return { name, command: words };
}

// Only a single, unconditional assignment is certain to hold where the variable is used later; any other
// mention of the name (scope prefixes, -OutVariable, Set-Variable, loops, blocks) may rebind it.
function resolvablePowerShellVariables(script: string, assignments: readonly PowerShellAssignment[]): Set<string> {
  // A filter's scriptblock runs in a child scope, so it cannot reassign the script's variables; mentions inside it still count below.
  const withoutFilterBlocks = script.replace(/(?<![\w-])(?:Where-Object|where|\?|Sort-Object|sort)\s*\{[^{}]*\}/giu, '');
  if (/[{}]|\b(?:if|switch|foreach|for|while|do|until|trap|function|filter|param|workflow)\b/iu.test(withoutFilterBlocks)) return new Set();
  const resolvable = new Set<string>();
  for (const assignment of assignments) {
    if (assignment.literal === undefined || assignments.filter(other => other.name === assignment.name).length !== 1) continue;
    const escaped = assignment.name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const mention = new RegExp(`(?<!\\w)${escaped}(?!\\w)`, 'giu');
    const mentions = (script.match(mention)?.length ?? 0) - (assignment.literal.match(mention)?.length ?? 0);
    const references = script.match(new RegExp(`(?<![\\w\\]])\\$${escaped}(?![\\w:])(?!\\s*(?:[-+*/%?]?=|\\+\\+(?!\\w)|--(?![\\w-])))`, 'giu'))?.length ?? 0;
    // The assignment itself is the one mention followed by `=`.
    if (mentions === references + 1) resolvable.add(assignment.name);
  }
  return resolvable;
}

type ScriptFamily = 'node' | 'python';
const DESTRUCTIVE_SQL = /\b(?:DROP\s+(?:TABLE|DATABASE)|TRUNCATE\s+TABLE)\b/iu;
// The alternative to an inline script is a script file, which runs uninspected, so an inline script
// blocks only for what deletes data: recursive deletion, a process running a destructive command, or
// destructive SQL sent through a database API. Single-file removal stays allowed, as `rm -f` does.
const RECURSIVE_DELETION: Readonly<Record<ScriptFamily, RegExp>> = {
  python: /\b(?:rmtree|removedirs)\b/u,
  node: /\brimraf\b|\b(?:removeSync|emptyDir|emptyDirSync)\s*\(/u,
};
const PROCESS_SPAWN: Readonly<Record<ScriptFamily, RegExp>> = {
  python: /\b(?:subprocess|Popen|startfile|create_subprocess_(?:exec|shell))\b|\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*)\b|\bpty\s*\.\s*spawn\b/u,
  node: /\bchild_process\b|\bexeca\b|\bBun\s*\.\s*spawn|\bDeno\s*\.\s*(?:Command|run)\b/u,
};
const DATABASE_API: Readonly<Record<ScriptFamily, RegExp>> = {
  python: /\b(?:sqlite3|psycopg2?|pymysql|MySQLdb|sqlalchemy|duckdb)\b|\.execute(?:many|script)?\s*\(/u,
  node: /\b(?:DatabaseSync|better-sqlite3|sqlite3?|pg|mysql2?|postgres|duckdb|knex)\b|\.(?:exec|query|prepare)\s*\(/u,
};
const DESTRUCTIVE_COMMAND = /(?:^|[\s;&|(])(?:rm|rmdir|rd|del|erase|shred|dd|mkfs(?:\.\w+)?|Remove-Item|Format-Volume)(?=$|[\s;&|)])|\bformat\s+[A-Za-z]:|\bgit\s+(?:clean\b|reset\s+--hard\b|push\b[\s\S]{0,200}?\s(?:--force\b|--mirror\b|-f\b|\+))/imu;
const JAVASCRIPT_REGEX_CONTEXT = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\breturn|\btypeof)\s*$/u;

/** A script's code without comments and its string literals, or undefined when a literal does not end. */
function scriptParts(family: ScriptFamily, script: string): { code: string; strings: string[] } | undefined {
  const strings: string[] = [];
  let code = '';
  let index = 0;
  const skipTo = (end: number): void => { index = end < 0 ? script.length : end; };
  while (index < script.length) {
    const character = script[index] ?? '';
    if ((family === 'python' && character === '#') || (family === 'node' && script.startsWith('//', index))) { skipTo(script.indexOf('\n', index)); continue; }
    if (family === 'node' && script.startsWith('/*', index)) {
      const end = script.indexOf('*/', index + 2);
      if (end < 0) return undefined;
      index = end + 2;
      continue;
    }
    if (family === 'node' && character === '/' && JAVASCRIPT_REGEX_CONTEXT.test(code)) {
      let cursor = index + 1;
      let inClass = false;
      for (; cursor < script.length && (inClass || script[cursor] !== '/'); cursor += 1) {
        const next = script[cursor];
        if (next === '\\') cursor += 1;
        else if (next === '\n') return undefined;
        else if (next === '[') inClass = true;
        else if (next === ']') inClass = false;
      }
      if (cursor >= script.length) return undefined;
      // `/` after `}` or `)` may be division, so the text stays visible both as code and as a string.
      const text = script.slice(index + 1, cursor);
      strings.push(text);
      code += ` "" ${text} "" `;
      index = cursor + 1;
      continue;
    }
    const triple = family === 'python' && (script.startsWith("'''", index) || script.startsWith('"""', index)) ? script.slice(index, index + 3) : undefined;
    // f-strings and template literals interpolate code, so their text also counts as code.
    const interpolates = character === '`' || (family === 'python' && /[fFtT][rRbB]?$|[rRbB][fFtT]$/u.test(code));
    if (triple || character === '"' || character === "'" || (family === 'node' && character === '`')) {
      const delimiter = triple ?? character;
      let cursor = index + delimiter.length;
      let text = '';
      while (!script.startsWith(delimiter, cursor)) {
        if (cursor >= script.length || (!triple && delimiter !== '`' && script[cursor] === '\n')) return undefined;
        const length = script[cursor] === '\\' ? 2 : 1;
        text += script.slice(cursor, cursor + length);
        cursor += length;
      }
      strings.push(text);
      code += interpolates ? ` "" ${text} "" ` : ' "" ';
      index = cursor + delimiter.length;
      continue;
    }
    code += character;
    index += 1;
  }
  return { code, strings };
}

function inlineScriptHazard(family: ScriptFamily, script: string): string | undefined {
  const parts = scriptParts(family, script) ?? { code: script, strings: [script] };
  const deletion = RECURSIVE_DELETION[family].exec(parts.code)?.[0];
  if (deletion) return deletion.split('(')[0];
  // The recursive option may sit in a quoted key or an options variable, so it is looked for anywhere in the script.
  const removal = family === 'node' ? /\b(?:rm|rmdir)(?:Sync)?\s*\(/u.exec(parts.code)?.[0] : undefined;
  if (removal && /\brecursive\b/u.test(script)) return removal.replace(/\s*\($/u, '');
  if (family === 'node' && /\bfs-extra\b/u.test(script) && /\bremove\s*\(/u.test(parts.code)) return 'fs-extra remove';
  const strings = parts.strings.join('\n');
  const command = PROCESS_SPAWN[family].test(script) ? DESTRUCTIVE_COMMAND.exec(strings)?.[0] : undefined;
  if (command) return `a process that runs ${command.trim().replace(/\s+/gu, ' ')}`;
  return DATABASE_API[family].test(script) ? DESTRUCTIVE_SQL.exec(strings)?.[0] : undefined;
}

/** Script text that remains once shell expansions are taken out; empty when the whole script is computed. */
function literalScriptText(script: string): string {
  return script.replace(/\$(?:\{[^}]*\}|[A-Za-z_]\w*|[@*#?$!\d])|`[^`]*`/gu, '').trim();
}

function hasNulRedirect(tokens: readonly Token[]): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || !isOperator(token) || (token.operator !== '>' && token.operator !== '>>')) continue;
    const target = tokens.slice(index + 1).find((candidate) => !isOperator(candidate));
    if (target && !isOperator(target) && isWindowsNulFileTarget(target.value)) return true;
  }
  return false;
}

function unwrap(words: readonly Word[]): readonly Word[] {
  let result = words;
  while (result.length > 0) {
    while (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(result[0]?.value ?? '')) result = result.slice(1);
    const name = executableName(result[0]?.value ?? '');
    if (name === 'command' || name === 'exec' || name === 'time' || SHELL_KEYWORD_PREFIXES.has(name)) {
      result = result.slice(1);
      continue;
    }
    if (isHeavyJob(result)) {
      result = heavyJobWords(result);
      continue;
    }
    if (name === 'sudo') {
      let index = 1;
      const operandOptions = new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '--close-from']);
      while (result[index]?.value.startsWith('-')) {
        const option = result[index]?.value ?? '';
        index += 1;
        if (operandOptions.has(option) && result[index]) index += 1;
      }
      result = result.slice(index);
      continue;
    }
    if (name === 'uv' && result[1]?.value === 'run') {
      let index = 2;
      const operandOptions = new Set(['--with', '--with-editable', '--with-requirements', '--python', '-p', '--project', '--directory', '--package', '--extra', '--group', '--only-group', '--env-file', '--index', '--default-index', '--index-url', '--extra-index-url', '--find-links', '-f']);
      while (result[index]?.value.startsWith('-')) {
        const option = result[index]?.value ?? '';
        index += 1;
        if (option === '--') break;
        if (operandOptions.has(option) && result[index]) index += 1;
      }
      result = result.slice(index);
      continue;
    }
    if (name === 'env') {
      let index = 1;
      while (result[index]) {
        const option = result[index]?.value ?? '';
        if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(option) || ['-i', '--ignore-environment'].includes(option)) {
          index += 1;
        } else if (['-u', '--unset', '-C', '--chdir'].includes(option)) {
          index += 2;
        } else if (option.startsWith('-')) {
          index += 1;
        } else break;
      }
      result = result.slice(index);
      continue;
    }
    break;
  }
  return result;
}

function pathComponents(value: string): string[] {
  return value.replaceAll('\\', '/').split('/').filter((component) => component !== '' && component !== '.');
}

function hasTraversal(value: string): boolean {
  return pathComponents(value).includes('..');
}

function isBroadTarget(value: string): boolean {
  const normalized = value.trim().replace(/[\\/]+$/u, '');
  return normalized === '' || ['.', '..', '/', '\\', '~', '*'].includes(value.trim()) ||
    /^[A-Za-z]:$/u.test(normalized) || /[*?\[]/u.test(value);
}

function normalizedPath(candidate: string): string {
  const result = path.resolve(candidate).replace(/[\\/]+$/u, '') || path.sep;
  return process.platform === 'win32' ? result.toLowerCase() : result;
}

function temporaryRoots(): string[] {
  // MPX_TEMP and MPX_TEMP_EXTRA are the machine's declared disposable roots, so their children are as safe to delete as the system temp's.
  const systemTemp = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp') : undefined;
  return [tmpdir(), systemTemp, process.env.MPX_TEMP, ...(process.env.MPX_TEMP_EXTRA ?? '').split(path.delimiter)]
    .filter((root): root is string => Boolean(root?.trim())).map(normalizedPath);
}

function temporaryRoot(resolved: string): boolean {
  return temporaryRoots().includes(normalizedPath(resolved));
}

function beneathTemporaryRoot(resolved: string): boolean {
  const target = normalizedPath(resolved);
  return temporaryRoots().some(root => target !== root && target.startsWith(`${root}${path.sep}`));
}

// Snapshot folders may hold committed baselines, so they are deletable only when git can restore every
// file; ignored entries inside them are regenerated test output.
function gitRecoverable(resolved: string): boolean {
  let directory = resolved;
  while (!existsSync(directory)) {
    const parent = path.dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
  try {
    if (!lstatSync(directory).isDirectory()) directory = path.dirname(directory);
    const status = execFileSync('git', ['-C', directory, 'status', '--porcelain', '--ignored', '--', resolved], {
      cwd: TRUSTED_GIT_CWD, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return status.split('\n').every((line) => line === '' || line.startsWith('!! '));
  } catch {
    return false;
  }
}

function safeForcedDeletionTarget(target: Word, cwd: string): boolean {
  if (target.dynamic || hasTraversal(target.value) || target.value.startsWith('~')) return false;
  const components = pathComponents(target.value).map((component) => component.toLowerCase());
  const firstPattern = components.findIndex((component) => /[*?\[]/u.test(component));
  const generated = components.findIndex((component) => GENERATED_COMPONENTS.has(component));
  if (generated >= 0 && (firstPattern < 0 || generated < firstPattern)) return true;
  if (firstPattern >= 0) {
    // A glob matches only inside its literal parent directory, so the parent decides.
    const literalPart = target.value.slice(0, target.value.search(/[*?[]/u));
    const parent = literalPart.slice(0, Math.max(literalPart.lastIndexOf('/'), literalPart.lastIndexOf('\\')) + 1) || '.';
    const afterPattern = components.slice(firstPattern + 1);
    if (afterPattern.some(component => PROTECTED_DELETE_COMPONENTS.has(component))) return false;
    // With a literal name prefix, a glob in a temp root matches only that root's children, which are each deletable.
    if (afterPattern.length === 0 && literalPart !== parent && temporaryRoot(resolvedTarget(parent, cwd))) return safeForcedDeletionTarget({ value: literalPart, dynamic: false }, cwd);
    return !isBroadTarget(parent) || parent === '.' ? safeForcedDeletionTarget({ value: parent, dynamic: false }, cwd) : false;
  }
  if (isBroadTarget(target.value) && target.value.trim() !== '.') return false;
  const cwdComponents = pathComponents(cwd).map((component) => component.toLowerCase());
  if (!path.isAbsolute(target.value) && !path.win32.isAbsolute(target.value) && cwdComponents.some((component) => GENERATED_COMPONENTS.has(component) && !SCRATCH_COMPONENTS.has(component))) return true;
  const resolved = resolvedTarget(target.value, cwd);
  if (components.includes(GIT_RECOVERABLE_COMPONENT) && !components.includes('.git') && gitRecoverable(resolved)) return true;
  if (components.some((component) => PROTECTED_DELETE_COMPONENTS.has(component) && !WORKTREE_CONTAINER_COMPONENTS.has(component))) return false;
  if (orphanedWorktreeLeftover(resolved)) return true;
  if (components.some((component) => WORKTREE_CONTAINER_COMPONENTS.has(component))) return false;
  return beneathTemporaryRoot(resolved);
}

function resolvedTarget(value: string, cwd: string): string {
  const native = /^\/([A-Za-z])(?:\/(.*))?$/u.exec(value);
  const literal = native ? `${native[1]?.toUpperCase()}:/${native[2] ?? ''}` : value;
  return path.isAbsolute(literal) || path.win32.isAbsolute(literal) ? path.normalize(literal) : path.resolve(cwd, literal);
}

function mayContainGitEntry(directory: string): boolean {
  const pending = [directory];
  let visited = 0;
  while (pending.length > 0) {
    if (++visited > ORPHANED_WORKTREE_SCAN_DIRECTORY_LIMIT) return true;
    const current = pending.pop() as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of entries) {
      if (entry.name.toLowerCase() === '.git') return true;
      if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(path.join(current, entry.name));
    }
  }
  return false;
}

// Failed worktree deletions leave folders git no longer tracks; any `.git` means a live checkout.
function orphanedWorktreeLeftover(resolved: string): boolean {
  const root = path.parse(resolved).root;
  const parts = path.relative(root, resolved).split(/[\\/]+/u).filter(Boolean);
  const container = parts.findIndex((part) => WORKTREE_CONTAINER_COMPONENTS.has(part.toLowerCase()));
  if (container < 0 || container === parts.length - 1) return false;
  for (let depth = 0; depth < parts.length; depth += 1) {
    if (existsSync(path.join(root, ...parts.slice(0, depth), '.git'))) return false;
  }
  let target;
  try {
    target = lstatSync(resolved);
  } catch {
    return false;
  }
  return !target.isDirectory() || !mayContainGitEntry(resolved);
}

function splitCommaTargets(words: readonly Word[]): Word[] {
  return words.flatMap((word) => word.value.includes(',') && !word.dynamic
    ? word.value.split(',').filter(Boolean).map((value) => ({ value, dynamic: false }))
    : [word]);
}

function rmTargets(words: readonly Word[]): { recursive: boolean; force: boolean; targets: Word[] } {
  let recursive = false;
  let force = false;
  let options = true;
  const targets: Word[] = [];
  for (const word of words.slice(1)) {
    if (options && word.value === '--') {
      options = false;
      continue;
    }
    if (options && word.value.startsWith('-')) {
      if (word.value === '--recursive' || /^-[^-]*[rR]/u.test(word.value)) recursive = true;
      if (word.value === '--force' || /^-[^-]*f/u.test(word.value)) force = true;
      continue;
    }
    targets.push(word);
  }
  return { recursive, force, targets };
}

/** PowerShell accepts any unambiguous prefix of a parameter name, and `-Name:value` for switches. */
function powerShellParameter(option: string, name: string, shortest: number): boolean {
  const given = option.split(':')[0]?.slice(1) ?? '';
  return option.startsWith('-') && given.length >= shortest && name.startsWith(given);
}

function removeItemTargets(words: readonly Word[]): { recursive: boolean; force: boolean; targets: Word[] } {
  let recursive = false;
  let force = false;
  const targets: Word[] = [];
  const optionsWithValues = new Set([
    '-filter', '-include', '-exclude', '-stream', '-credential',
    '-erroraction', '-ea', '-warningaction', '-wa', '-informationaction', '-infa', '-progressaction', '-proga',
    '-errorvariable', '-ev', '-warningvariable', '-wv', '-informationvariable', '-iv', '-outvariable', '-ov',
    '-outbuffer', '-ob', '-pipelinevariable', '-pv',
  ]);
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    // PowerShell also reads an en dash, em dash or horizontal bar as a parameter's dash.
    const value = word?.value.toLowerCase().replace(/^[\u2013\u2014\u2015]/u, '-') ?? '';
    if (powerShellParameter(value, 'recurse', 1)) recursive = true;
    else if (powerShellParameter(value, 'force', 2)) force = true;
    else if (powerShellParameter(value, 'path', 2) || powerShellParameter(value, 'literalpath', 1) || value === '-lp' || value === '-pspath') {
      if (words[index + 1]) targets.push(words[++index] as Word);
    } else if (optionsWithValues.has(value)) index += 1;
    else if (!value.startsWith('-') && word) targets.push(word);
  }
  return { recursive, force, targets: splitCommaTargets(targets) };
}

function cmdDeletion(words: readonly Word[]): { recursive: boolean; force: boolean; targets: Word[] } {
  let recursive = false;
  let force = false;
  const targets: Word[] = [];
  for (const word of words.slice(1)) {
    const option = word.value.toLowerCase();
    if (option === '/s') recursive = true;
    else if (option === '/q' || option === '/f') force = true;
    else if (!option.startsWith('/')) targets.push(word);
  }
  return { recursive, force, targets };
}

/** The first target a forced recursive deletion may not remove, `''` when it names none, or undefined when it is safe. */
function unsafeForcedDeletion(
  details: { recursive: boolean; force: boolean; targets: readonly Word[] },
  cwd: string,
): string | undefined {
  if (!details.recursive || !details.force) return undefined;
  if (details.targets.length === 0) return '';
  return details.targets.find((target) => !safeForcedDeletionTarget(target, cwd))?.value;
}

function branchName(refspec: string): string | undefined {
  let value = refspec.replace(/^\+/u, '');
  if (value.includes(':')) value = value.slice(value.lastIndexOf(':') + 1);
  value = value.replace(/^refs\/heads\//u, '').replace(/^refs\/remotes\/[^/]+\//u, '');
  if (value === '' || value === 'HEAD' || value.includes('*')) return undefined;
  return value;
}

interface GitInvocation {
  readonly subcommand?: string;
  readonly args: readonly Word[];
  readonly cwd?: string;
}

function parseGit(words: readonly Word[], cwd: string): GitInvocation {
  let index = 1;
  let gitCwd = cwd;
  let inspectable = true;
  while (words[index]?.value.startsWith('-')) {
    const option = words[index]?.value ?? '';
    if (option === '-C') {
      const target = words[index + 1];
      if (!target || target.dynamic) return { args: [], cwd: undefined };
      gitCwd = path.resolve(gitCwd, target.value);
      index += 2;
    } else if (option.startsWith('-C') && option.length > 2) {
      gitCwd = path.resolve(gitCwd, option.slice(2));
      index += 1;
    } else if (['-c', '--config-env', '--git-dir', '--work-tree', '--namespace'].includes(option)) { index += 2; inspectable = false; }
    else { if (/^(?:-c.+|--(?:config-env|git-dir|work-tree|namespace)=)/.test(option)) inspectable = false; index += 1; }
  }
  return { subcommand: words[index]?.value.toLowerCase(), args: words.slice(index + 1), cwd: inspectable ? gitCwd : undefined };
}

function gitCleanDryRun(args: readonly Word[]): boolean {
  const end = args.findIndex(word => word.value === '--');
  return (end < 0 ? args : args.slice(0, end)).some((word) => word.value === '--dry-run' || /^-[^-]*n/u.test(word.value));
}

function runGit(cwd: string, args: readonly string[]): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], { cwd: TRUSTED_GIT_CWD, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (!error) {
        resolve({ ok: true, stdout: stdout.trim() });
        return;
      }
      const code = (error as NodeJS.ErrnoException & { killed?: boolean }).code;
      if (typeof code === 'number') {
        resolve({ ok: false, stdout: '' });
        return;
      }
      reject(error);
    });
  });
}

async function detectedDefaultBranches(cwd: string, remote: string | undefined): Promise<Set<string>> {
  const repository = await runGit(cwd, ['rev-parse', '--git-dir']);
  if (!repository.ok) throw new Error('the effective directory is not an inspectable Git repository');
  const branches = new Set<string>();
  const remotes = [...new Set([remote, 'origin'].filter((value): value is string => Boolean(value) && !value?.includes('/')))];
  for (const candidate of remotes) {
    const result = await runGit(cwd, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${candidate}/HEAD`]);
    if (result.ok) {
      const branch = result.stdout.startsWith(`${candidate}/`) ? result.stdout.slice(candidate.length + 1) : result.stdout;
      if (branch) branches.add(branch);
    }
  }
  const configured = await runGit(cwd, ['config', '--get', 'init.defaultBranch']);
  if (configured.ok && configured.stdout) branches.add(configured.stdout);
  const hasHead = await runGit(cwd, ['rev-parse', '--verify', 'HEAD']);
  if (!hasHead.ok) {
    const unborn = await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (unborn.ok && unborn.stdout) branches.add(unborn.stdout);
  }
  return branches;
}

interface PushDetails {
  readonly forced: boolean;
  readonly remote?: string;
  readonly branches: readonly string[];
  readonly broad: boolean;
}

function pushDetails(args: readonly Word[]): PushDetails {
  let forced = false;
  let broad = false;
  const positional: Word[] = [];
  let selectedRemote: string | undefined;
  const valueOptions = new Set(['--repo', '--receive-pack', '--exec', '-o', '--push-option']);
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    const value = word?.value ?? '';
    if (value === '--force' || value === '--mirror' || /^-[^-]*f/u.test(value) || value.startsWith('--force-with-lease')) forced = true;
    if (value === '--all' || value === '--mirror') broad = true;
    if (value === '--') {
      positional.push(...args.slice(index + 1));
      break;
    }
    if (value.startsWith('-')) {
      const option = value.split('=', 1)[0] ?? value;
      if (option === '--repo') selectedRemote = value.includes('=') ? value.slice(value.indexOf('=') + 1) : args[index + 1]?.value;
      if (!value.includes('=') && valueOptions.has(option)) index += 1;
      continue;
    }
    positional.push(word as Word);
  }
  const remote = selectedRemote ?? (positional[0]?.dynamic ? undefined : positional[0]?.value);
  const refs = selectedRemote === undefined ? positional.slice(1) : positional;
  return {
    forced: forced || refs.some((word) => word.value.startsWith('+')),
    remote,
    branches: refs.filter((word) => !word.dynamic).map((word) => branchName(word.value)).filter((value): value is string => Boolean(value)),
    broad: broad || refs.some((word) => word.dynamic),
  };
}

async function findDeleteIsBroad(words: readonly Word[], cwd: string): Promise<boolean> {
  const deleteIndex = words.findIndex((word) => word.value.toLowerCase() === '-delete');
  if (deleteIndex < 0) return false;
  const starts = words.slice(1, deleteIndex).filter((word) => !word.value.startsWith('-'));
  if (starts.length === 0) return true;
  let repositoryRoot: string | undefined;
  for (const word of starts) {
    if (word.dynamic || isBroadTarget(word.value) || hasTraversal(word.value)) return true;
    const resolved = path.resolve(cwd, word.value);
    if (resolved === path.resolve(cwd)) return true;
    if (path.isAbsolute(word.value) || path.win32.isAbsolute(word.value)) {
      if (repositoryRoot === undefined) {
        const result = await runGit(cwd, ['rev-parse', '--show-toplevel']);
        repositoryRoot = result.ok ? path.resolve(result.stdout) : '';
      }
      if (repositoryRoot !== '' && resolved === repositoryRoot) return true;
    }
  }
  return false;
}

function destructiveSql(words: readonly Word[]): boolean {
  const executable = executableName(words[0]?.value ?? '');
  const sqlPattern = DESTRUCTIVE_SQL;
  if (['mysql', 'mariadb'].includes(executable)) {
    return words.some((word, index) =>
      (index > 0 && ['-e', '--execute'].includes(words[index - 1]?.value ?? '') && sqlPattern.test(word.value)) ||
      /^--execute=/u.test(word.value) && sqlPattern.test(word.value.slice(word.value.indexOf('=') + 1)),
    );
  }
  if (executable === 'psql') {
    return words.some((word, index) =>
      (index > 0 && ['-c', '--command'].includes(words[index - 1]?.value ?? '') && sqlPattern.test(word.value)) ||
      /^--command=/u.test(word.value) && sqlPattern.test(word.value.slice(word.value.indexOf('=') + 1)),
    );
  }
  if (executable === 'sqlcmd') {
    return words.some((word, index) =>
      (index > 0 && /^-[Qq]$/u.test(words[index - 1]?.value ?? '') && sqlPattern.test(word.value)) ||
      /^-[Qq].+/u.test(word.value) && sqlPattern.test(word.value.slice(2)),
    );
  }
  if (['sqlite', 'sqlite3'].includes(executable)) return words.slice(1).some((word) => sqlPattern.test(word.value));
  return false;
}

function broadChmod(words: readonly Word[], cwd: string): boolean {
  if (executableName(words[0]?.value ?? '') !== 'chmod') return false;
  const recursive = words.some((word) => word.value === '--recursive' || /^-[^-]*R/u.test(word.value));
  const destructiveMode = words.some((word) => /^(?:0?00|0?777|a[+-]rwx|ugo[+-]rwx)$/iu.test(word.value));
  const targets = words.slice(1).filter((word) => !word.value.startsWith('-') && !/^(?:0?00|0?777|a[+-]rwx|ugo[+-]rwx)$/iu.test(word.value));
  return destructiveMode && targets.some((target) =>
    target.dynamic || isBroadTarget(target.value) || hasTraversal(target.value) ||
    (recursive && !safeForcedDeletionTarget(target, cwd)),
  );
}

function wrapperScript(words: readonly Word[]): { kind: string; family?: 'node' | 'python'; script?: Word; opaque: boolean } | undefined {
  const name = executableName(words[0]?.value ?? '');
  if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(name)) {
    const index = words.findIndex((word, candidate) => candidate > 0 && /^-[A-Za-z]*c[A-Za-z]*$/u.test(word.value));
    if (index < 0) return undefined;
    return { kind: name, script: words[index + 1], opaque: !words[index + 1] || Boolean(words[index + 1]?.dynamic) };
  }
  if (name === 'powershell' || name === 'pwsh') {
    const encoded = words.some((word) => /^-(?:e|enc|encodedcommand)$/iu.test(word.value));
    const index = words.findIndex((word, candidate) => candidate > 0 && /^-(?:c|command)$/iu.test(word.value));
    if (encoded || index < 0) return encoded ? { kind: name, opaque: true } : undefined;
    return { kind: name, script: words[index + 1], opaque: !words[index + 1] || Boolean(words[index + 1]?.dynamic) };
  }
  if (name === 'cmd') {
    const index = words.findIndex((word, candidate) => candidate > 0 && /^\/(?:c|k)$/iu.test(word.value));
    if (index < 0) return undefined;
    const rest = words.slice(index + 1);
    const script = rest.length === 1 ? rest[0] : { value: rest.map(word => JSON.stringify(word.value)).join(' '), dynamic: rest.some(word => word.dynamic) };
    return { kind: name, script, opaque: !script || Boolean(script?.dynamic) || /%[^%]+%|![^!]+!/u.test(script.value) };
  }
  if (name === 'eval') {
    return { kind: name, script: words[1], opaque: !words[1] || Boolean(words[1]?.dynamic) };
  }
  if (['ruby', 'perl'].includes(name) && words.some(word => ['-e', '-c', '-p', '-pe', '--eval', '--execute', '--print'].includes(word.value))) {
    return { kind: name, opaque: true };
  }
  const family = interpreterFamily(name);
  if (!family) return undefined;
  for (let index = 1; index < words.length; index += 1) {
    const value = words[index]?.value ?? '';
    const attached = family === 'node' ? /^--(?:eval|print)=(.*)$/su.exec(value) : undefined;
    if (attached) {
      const word = words[index] as Word;
      return { kind: name, family, script: { value: attached[1] as string, dynamic: word.dynamic }, opaque: word.dynamic };
    }
    const inline = family === 'node' ? ['-e', '-p', '-pe', '-ep', '--eval', '--print'].includes(value) : /^-[A-Za-z]*c$/u.test(value);
    if (inline) return { kind: name, family, script: words[index + 1], opaque: !words[index + 1] || Boolean(words[index + 1]?.dynamic) };
  }
  return undefined;
}

function block(reason: string): string {
  return `Blocked dangerous command: ${reason}.`;
}

const LINK_REMOVAL = 'remove a junction or symbolic link with remove-link <path>, which never touches its target';
const DELETION_ALTERNATIVE = `delete only generated/cache or temp paths, or ask the user to remove it; ${LINK_REMOVAL}`;
const INLINE_DELETION_ALTERNATIVE = `run the deletion as a literal rm, Remove-Item or command so its target can be inspected, or ask the user; ${LINK_REMOVAL}`;

const LINK_WALK_DEPTH = 3;
// Large enough for a busy temp root: running out blocks every glob deletion there, although no link was found.
const LINK_WALK_ENTRIES = 20_000;

type GlobToken =
  | { readonly kind: 'any' }
  | { readonly kind: 'one' }
  | { readonly kind: 'set'; readonly members: string; readonly negated: boolean }
  | { readonly kind: 'literal'; readonly character: string };

/** Glob tokens for one path component; a `[` without a closing `]` is literal, as in bash. */
function globTokens(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? '';
    if (character === '*') { if (tokens.at(-1)?.kind !== 'any') tokens.push({ kind: 'any' }); continue; }
    if (character === '?') { tokens.push({ kind: 'one' }); continue; }
    if (character === '[') {
      const negated = pattern[index + 1] === '!' || pattern[index + 1] === '^';
      const start = index + (negated ? 2 : 1);
      const end = pattern.indexOf(']', start + 1);
      if (end > 0) { tokens.push({ kind: 'set', members: pattern.slice(start, end), negated }); index = end; continue; }
    }
    tokens.push({ kind: 'literal', character });
  }
  return tokens;
}

function tokenMatches(token: GlobToken, character: string): boolean {
  if (token.kind === 'one') return true;
  if (token.kind === 'literal') return token.character === character;
  if (token.kind !== 'set') return false;
  let member = false;
  for (let index = 0; index < token.members.length; index += 1) {
    const low = token.members[index] ?? '';
    const high = token.members[index + 1] === '-' && index + 2 < token.members.length ? token.members[index + 2] ?? '' : undefined;
    if (high !== undefined) { member ||= character >= low && character <= high; index += 2; } else member ||= character === low;
  }
  return member !== token.negated;
}

/** Whether a name matches glob tokens, in time bounded by the product of their lengths. */
function matchesGlob(tokens: readonly GlobToken[], name: string): boolean {
  let token = 0;
  let position = 0;
  let star = -1;
  let resume = 0;
  while (position < name.length) {
    const current = tokens[token];
    if (current && current.kind !== 'any' && tokenMatches(current, name[position] ?? '')) { token += 1; position += 1; }
    else if (current?.kind === 'any') { star = token; token += 1; resume = position; }
    else if (star >= 0) { token = star + 1; resume += 1; position = resume; }
    else return false;
  }
  while (tokens[token]?.kind === 'any') token += 1;
  return token === tokens.length;
}

function containsPath(ancestor: string, descendant: string): boolean {
  const relative = path.relative(ancestor, path.resolve(descendant));
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isLink(target: string): boolean {
  try { return lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true; } catch { return false; }
}

/**
 * Whether a recursive deletion of `value` reaches through a junction or symbolic link: into the target of
 * a link it names (when `entersFinalLink`, or through a final glob), or past a link in one of its directories to a real location the
 * deletion rules would not allow by name. Wildcards are expanded as the shell would, also matching a
 * component literally since quoting is not known here; past the budget the deletion fails closed.
 */
function followsLink(value: string, cwd: string, entersFinalLink: boolean, budget = { entries: LINK_WALK_ENTRIES }, depth = 0): boolean {
  const resolved = resolvedTarget(value, cwd);
  const root = path.parse(resolved).root;
  const components = resolved.slice(root.length).split(/[\\/]+/u).filter(Boolean);
  const insensitive = process.platform === 'win32';
  const expand = (directory: string, pattern: string): string[] | undefined => {
    let entries: string[];
    try { entries = readdirSync(directory); } catch { return []; }
    budget.entries -= entries.length;
    if (budget.entries < 0) return undefined;
    const tokens = globTokens(insensitive ? pattern.toLowerCase() : pattern);
    return entries.filter(entry => {
      const name = insensitive ? entry.toLowerCase() : entry;
      return name === (insensitive ? pattern.toLowerCase() : pattern) || matchesGlob(tokens, name);
    });
  };
  const walk = (current: string, index: number): boolean => {
    const component = components[index];
    if (component === undefined) return false;
    const names = /[*?[]/u.test(component) ? expand(current, component) : [component];
    if (!names) return true;
    return names.some(name => {
      const next = path.join(current, name);
      // A link the working directory itself is reached through changes nothing the deletion is judged by.
      if (!isLink(next) || containsPath(next, cwd)) return walk(next, index + 1);
      if (index === components.length - 1) return entersFinalLink;
      // A final glob under a link names what its target holds, like a trailing separator.
      if (index === components.length - 2 && /[*?[]/u.test(components[index + 1] ?? '')) return true;
      if (depth >= LINK_WALK_DEPTH) return true;
      let real: string;
      try { real = realpathSync.native(next); } catch { return true; }
      const realTarget = path.join(real, ...components.slice(index + 1));
      return !safeForcedDeletionTarget({ value: realTarget, dynamic: false }, cwd) || followsLink(realTarget, cwd, entersFinalLink, budget, depth + 1);
    });
  };
  return walk(root, 0);
}

/**
 * The first target a recursive deletion reaches through a link. Windows PowerShell's recursive
 * Remove-Item, and rm given a trailing separator, descend into a link they name and delete what its
 * target holds; cmd's rd removes the link itself.
 */
function deletionFollowsLink(kind: string, details: { recursive: boolean; targets: readonly Word[] }, cwd: string): Word | undefined {
  if (!details.recursive) return undefined;
  return details.targets.find(target => !target.dynamic && followsLink(target.value, cwd, kind === 'PowerShell ' || (kind === '' && /[\\/]\.?$/u.test(target.value))));
}

async function inspectSubstitutions(inner: readonly string[], cwd: string, depth: number, blocks: string[], dialect: ShellDialect, heredocs: Heredoc[]): Promise<void> {
  for (const command of inner) {
    const arithmetic = dialect === 'posix' ? /^\((.*)\)$/su.exec(command)?.[1] : undefined;
    const nested = arithmetic === undefined ? undefined : extractSubstitutions(arithmetic, dialect);
    // `$(( ))` evaluates an expression and runs only its nested substitutions; bash reparses text that
    // reads like a command (`$((rm -rf x) )`) as a subshell, so that stays a command.
    if (nested && !nested.failure && !/[A-Za-z_][\w./-]*\s+[-\w./'"$]/u.test(nested.outer)) {
      for (const nestedCommand of nested.inner) await inspect(nestedCommand, cwd, depth + 2, blocks, dialect, heredocs);
    } else {
      await inspect(command, cwd, depth + 1, blocks, dialect, heredocs);
    }
  }
}

const SHELL_STDIN_READERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ssh', 'source', '.', 'cmd']);
const DATABASE_CLIENTS = new Set(['mysql', 'mariadb', 'psql', 'sqlcmd', 'sqlite', 'sqlite3']);

/** A heredoc is data unless the command reading it runs its text as code. */
async function inspectHeredocReader(words: readonly Word[], heredoc: Heredoc, cwd: string, depth: number, blocks: string[], heredocs: Heredoc[]): Promise<void> {
  if (words.length === 0 || words[0]?.dynamic) return;
  const name = executableName(words[0]?.value ?? '');
  const family = interpreterFamily(name);
  if (SHELL_STDIN_READERS.has(name)) {
    await inspect(heredoc.body, cwd, depth + 1, blocks, 'posix', heredocs);
  } else if (name === 'powershell' || name === 'pwsh') {
    await inspect(heredoc.body, cwd, depth + 1, blocks, 'powershell', heredocs);
  } else if (family) {
    if (!heredoc.literal && literalScriptText(heredoc.body) === '') {
      blocks.push(block(`a ${name} script in an unquoted heredoc is computed from shell values and cannot be inspected; quote the delimiter (<<'EOF') or write a script file`));
      return;
    }
    const hazard = inlineScriptHazard(family, heredoc.body);
    if (hazard) blocks.push(block(`heredoc ${name} script uses ${hazard}, which can delete data; ${INLINE_DELETION_ALTERNATIVE}`));
  } else if (['ruby', 'perl'].includes(name)) {
    blocks.push(block(`a ${name} script in a heredoc cannot be inspected; write it to a script file and run that`));
  } else if (DATABASE_CLIENTS.has(name) && DESTRUCTIVE_SQL.test(heredoc.body)) {
    blocks.push(block('destructive SQL in an executable database client command; ask the user to run it'));
  }
}

async function inspect(command: string, cwd: string, depth: number, blocks: string[], dialect: ShellDialect = 'posix', heredocs: Heredoc[] = []): Promise<void> {
  if (depth > 4) {
    blocks.push(block('nested shell wrappers or substitutions exceed the inspection depth limit; run the inner command on its own or write a script file'));
    return;
  }
  if (command.length > MAX_COMMAND_LENGTH) {
    blocks.push(block(`command exceeds the ${MAX_COMMAND_LENGTH}-byte inspection limit; write it to a script file and run that`));
    return;
  }
  const firstHeredoc = heredocs.length;
  const commandText = dialect === 'posix' ? separateHeredocs(command, heredocs) : command;
  const substitutions = extractSubstitutions(commandText, dialect);
  if (substitutions.failure) {
    blocks.push(block(substitutions.failure));
    return;
  }
  const changesDirectory = /(?:^|[;&]\s*)\b(?:cd|pushd|popd|set-location|sl|push-location|pop-location)\b/iu.test(commandText);
  // A substitution runs where the outer command has moved to, which is only known without directory changes.
  const substitutionCwd = changesDirectory ? path.parse(cwd).root : cwd;
  await inspectSubstitutions(substitutions.inner, substitutionCwd, depth, blocks, dialect, heredocs);
  for (const heredoc of heredocs.slice(firstHeredoc)) {
    if (heredoc.literal) continue;
    const expanded = extractSubstitutions(heredoc.body, 'posix', true);
    if (expanded.failure) blocks.push(block('an unquoted heredoc body has an unterminated substitution; quote the delimiter (<<\'EOF\') to keep its text literal'));
    else await inspectSubstitutions(expanded.inner, substitutionCwd, depth, blocks, 'posix', heredocs);
  }
  const outer = substitutions.outer;
  const literal = tokenize(outer);
  const parsed = literal.malformed ? literal : tokenize(outer, literalAssignments(literal.tokens, depth === 0 && dialect === 'posix' ? cwd : undefined));
  if (parsed.malformed) {
    blocks.push(block('shell quoting is malformed and cannot be inspected; pass the text through a quoted heredoc (<<\'EOF\') or write a script file and run it'));
    return;
  }
  if (hasNulRedirect(parsed.tokens)) blocks.push(block('a redirect targets Windows NUL; use /dev/null in Git Bash'));

  const unquoted = commandText.replace(/(['"])(?:\\.|(?!\1)[^\\])*\1/gu, '');
  if (/:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:[^}]*\}/u.test(unquoted)) blocks.push(block('fork bomb; run a bounded command instead'));
  const memberHazard = dialect === 'powershell' ? powerShellHazard(outer) : undefined;
  if (memberHazard) {
    const alternative = /delete/iu.test(memberHazard) ? `${LINK_REMOVAL}; otherwise use a literal cmdlet such as Remove-Item` : 'use a literal cmdlet such as Remove-Item';
    blocks.push(block(`PowerShell ${memberHazard.replace(/\s+/gu, ' ')} can delete data or start processes; ${alternative}, or write a script file`));
  }
  if (/SetEnvironmentVariable\s*\(\s*(['"]?)PATH\1\s*[,)]/iu.test(commandText)) blocks.push(block('persistent Windows PATH mutation via PowerShell; change $env:PATH for the session only or ask the user'));
  if (/>\s*(?:\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|mmcblk\d+(?:p\d+)?)|\\\\\.\\PhysicalDrive\d+)/iu.test(unquoted)) {
    blocks.push(block('a redirect targets a raw device; redirect to a file instead'));
  }

  // A heredoc only feeds the command's input; the placeholder keeps the shell parser from giving up on it.
  const withoutHeredocBodies = outer.replace(/<<__mpx_heredoc_\d+__/gu, '</dev/null');
  const directoryInspection = inspectStaticShell(withoutHeredocBodies, cwd, { trustFirstDirectoryChange: depth === 0 });
  const directories = [...directoryInspection.commands];
  const segments = dialect === 'powershell' ? splitPowerShellBlocks(commandSegments(parsed.tokens)) : commandSegments(parsed.tokens);
  // A leading call operator has no preceding segment. Keep its actual operand across block splitting.
  const invoked = new Set(dialect === 'powershell' ? parsed.tokens.filter((_, index) => {
    const previous = parsed.tokens[index - 1];
    return previous && isOperator(previous) && previous.operator === '&';
  }) : []);
  const assignments = dialect === 'powershell'
    ? segments.map(segment => invoked.has(segment.words[0]!) ? undefined : powerShellAssignment(segment))
    : [];
  const resolvable = resolvablePowerShellVariables(outer, assignments.filter((assignment): assignment is PowerShellAssignment => assignment !== undefined));
  const childItemSources = dialect === 'powershell' ? pipedChildItemSources(commandSegments(parsed.tokens)) : new Map<Word, Word | undefined>();
  // Piped items are children of the listed directory, so they are judged as its `*` glob.
  const withPipedChildItems = (details: ReturnType<typeof removeItemTargets>, removal: Word): ReturnType<typeof removeItemTargets> => {
    if (details.targets.length > 0 || !childItemSources.has(removal)) return details;
    const directory = childItemSources.get(removal);
    const reference = directory?.dynamic ? /^\$([A-Za-z_]\w*)$/u.exec(directory.value) : null;
    const value = directory === undefined ? '.' : reference ? powerShellLiterals.get((reference[1] as string).toLowerCase()) : directory.dynamic ? undefined : directory.value;
    return value === undefined ? details : { ...details, targets: [{ value: `${value.replace(/[\\/]+$/u, '')}/*`, dynamic: false }] };
  };
  const powerShellLiterals = new Map<string, string>();
  const withoutHeredocs = (words: readonly Word[]): Word[] => words.filter(word => word.dynamic || !HEREDOC_PLACEHOLDER.test(word.value));
  for (const [index, segment] of segments.entries()) {
    const heredocNumbers = segment.words.flatMap(word => {
      const placeholder = word.dynamic ? null : HEREDOC_PLACEHOLDER.exec(word.value);
      return placeholder ? [Number(placeholder[1])] : [];
    });
    // The body reaches this command and every later stage of its pipeline (`cat <<'EOF' | python -`).
    for (let reader = index; heredocNumbers.length > 0 && reader < segments.length; reader += 1) {
      const readerWords = unwrap(withoutHeredocs(segments[reader]?.words ?? []));
      for (const number of heredocNumbers) {
        const heredoc = heredocs[number];
        if (heredoc) await inspectHeredocReader(readerWords, heredoc, cwd, depth, blocks, heredocs);
      }
      if (segments[reader]?.terminator !== '|') break;
    }
    const assignment = assignments[index];
    let rawWords: readonly Word[] = withoutHeredocs(segment.words);
    if (assignment) {
      if (assignment.literal !== undefined && resolvable.has(assignment.name)) powerShellLiterals.set(assignment.name, assignment.literal);
      rawWords = assignment.command;
    }
    rawWords = rawWords.map(word => {
      if (!word.dynamic) return word;
      // A path below a variable (`"$root\child"`) expands to the variable's value followed by literal text.
      const parts = word.value.split(',').map(part => {
        const reference = /^\$([A-Za-z_]\w*)((?:[\\/][^$`(){}@,]*)?)$/u.exec(part);
        const value = reference ? powerShellLiterals.get((reference[1] as string).toLowerCase()) : undefined;
        return value === undefined ? undefined : value + (reference?.[2] ?? '');
      });
      return parts.every(part => part !== undefined) ? { value: parts.join(','), dynamic: false } : word;
    });
    const expression = dialect === 'powershell' && rawWords[0] === segment.words[0] && !invoked.has(rawWords[0]!) ? powerShellExpression(rawWords) : undefined;
    const words = unwrap(expression ?? rawWords);
    if (words.length === 0) continue;
    if (words[0]?.dynamic || (dialect === 'powershell' && words[0]?.value === '.' && words[1]?.dynamic)) {
      const shown = (words[0]?.value === '.' ? words[1] : words[0])?.value.replaceAll(SUBSTITUTION_PLACEHOLDER, '$(...)').slice(0, 60) ?? '';
      blocks.push(block(`the executable is dynamic and cannot be inspected (${shown}); call it by its literal name or path`));
      continue;
    }
    const name = executableName(words[0]?.value ?? '');
    const match = directories.findIndex(call => call.words.map(word => word.value).join('\0') === words.map(word => word.value).join('\0'));
    const effectiveCwd = match >= 0 ? directories.splice(match, 1)[0]?.cwd : undefined;
    const deletionCwd = effectiveCwd ?? directoryInspection.controlFlowCwd ?? path.parse(cwd).root;
    const wrapper = wrapperScript(words);
    if (wrapper) {
      // Expanded values are unknown, but the literal text around them still shows what the script does.
      if (wrapper.family && wrapper.script && literalScriptText(wrapper.script.value) !== '') {
        const hazard = inlineScriptHazard(wrapper.family, wrapper.script.value);
        if (hazard) blocks.push(block(`inline ${wrapper.kind} script uses ${hazard}, which can delete data; ${INLINE_DELETION_ALTERNATIVE}`));
      } else if (wrapper.family) {
        blocks.push(block(`inline ${wrapper.kind} script is computed from shell values and cannot be inspected; pass values as arguments in single quotes or write a script file`));
      } else if (wrapper.opaque || !wrapper.script) {
        blocks.push(block(`opaque ${wrapper.kind} interpreter command cannot be inspected; use a named script or directly inspectable command`));
      } else {
        const wrapperDialect = wrapper.kind === 'powershell' || wrapper.kind === 'pwsh' ? 'powershell' : 'posix';
        await inspect(wrapper.script.value, changesDirectory ? (directories[0]?.cwd ?? path.parse(cwd).root) : cwd, depth + 1, blocks, wrapperDialect, heredocs);
      }
      continue;
    }
    if (dialect === 'powershell' && (name === 'invoke-expression' || name === 'iex')) {
      const expression = words.slice(1).filter(word => word.value.toLowerCase() !== '-command');
      if (expression.length === 1 && !expression[0]?.dynamic) await inspect(expression[0]?.value ?? '', cwd, depth + 1, blocks, 'powershell', heredocs);
      else blocks.push(block('Invoke-Expression with a computed string cannot be inspected; run the command directly or write a script file'));
      continue;
    }

    const deletion = name === 'rm' ? { kind: '', details: rmTargets(words) }
      : name === 'remove-item' ? { kind: 'PowerShell ', details: withPipedChildItems(removeItemTargets(words), words[0] as Word) }
        : ['rmdir', 'rd', 'del', 'erase'].includes(name) ? { kind: 'Windows ', details: cmdDeletion(words) } : undefined;
    const unsafeTarget = deletion && unsafeForcedDeletion(deletion.details, deletionCwd);
    if (deletion && unsafeTarget !== undefined) {
      const shown = unsafeTarget === '' ? '' : ` (${unsafeTarget.replaceAll(SUBSTITUTION_PLACEHOLDER, '$(...)').slice(0, 120)})`;
      blocks.push(block(`${deletion.kind}forced recursive deletion is outside generated/cache or scratch/temp roots${shown}; ${DELETION_ALTERNATIVE}`));
    }
    const followedLink = deletion && deletionFollowsLink(deletion.kind, deletion.details, deletionCwd);
    if (followedLink) blocks.push(block(`${deletion.kind}recursive deletion of ${followedLink.value.slice(0, 120)} follows a junction or symbolic link into its target; ${LINK_REMOVAL}`));

    if (name === 'git') {
      const git = parseGit(words, effectiveCwd ?? cwd);
      if (git.subcommand === 'clean' && !gitCleanDryRun(git.args)) {
        blocks.push(block('mutating git clean is not allowed; use --dry-run to inspect it'));
      }
      if (git.subcommand === 'push') {
        const push = pushDetails(git.args);
        if (push.forced) {
          if (!git.cwd || !effectiveCwd) {
            blocks.push(block('force-push target cannot be inspected because the effective directory is unresolved; run git -C <literal path> push'));
          } else {
            const explicitlyProtected = push.broad || push.branches.some((branch) => PROTECTED_BRANCHES.has(branch.toLowerCase()));
            if (explicitlyProtected) {
              blocks.push(block('force push targets a protected branch; push a feature branch or ask the user'));
            } else {
              try {
                const defaults = await detectedDefaultBranches(git.cwd, push.remote);
                let targets = [...push.branches];
                if (targets.length === 0) {
                  const current = (await runGit(git.cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout;
                  if (PROTECTED_BRANCHES.has(current.toLowerCase()) || defaults.has(current)) targets = [current];
                  else if (current) {
                    const remote = push.remote ?? ((await runGit(git.cwd, ['config', '--get', `branch.${current}.pushRemote`])).stdout || (await runGit(git.cwd, ['config', '--get', 'remote.pushDefault'])).stdout || (await runGit(git.cwd, ['config', '--get', `branch.${current}.remote`])).stdout || 'origin');
                    const destination = await runGit(git.cwd, ['-c', `branch.${current}.pushRemote=${remote}`, 'rev-parse', '--symbolic-full-name', '@{push}']);
                    const prefix = `refs/remotes/${remote}/`;
                    if (destination.ok && destination.stdout.startsWith(prefix)) targets = [destination.stdout.slice(prefix.length)];
                  }
                }
                if (targets.length === 0) blocks.push(block('force-push branch could not be determined; name the branch explicitly'));
                if (targets.some((branch) => defaults.has(branch) || PROTECTED_BRANCHES.has(branch.toLowerCase()))) {
                  blocks.push(block('force push targets the detected default branch; push a feature branch or ask the user'));
                }
              } catch (error) {
                const detail = error instanceof Error && error.message ? ` (${error.message})` : '';
                blocks.push(block(`force-push inspection failed${detail}; name the remote and branch explicitly or ask the user`));
              }
            }
          }
        }
      }
    }

    if (name === 'find' && await findDeleteIsBroad(words, cwd)) blocks.push(block('repository-wide find -delete is not allowed; start find in a named subdirectory'));
    if (/^mkfs(?:\.|$)/iu.test(name) || name === 'format-volume' || (name === 'format' && words.slice(1).some((word) => /^[A-Za-z]:/u.test(word.value)))) {
      blocks.push(block('filesystem formatting is not allowed; ask the user to run it'));
    }
    if (name === 'dd' && words.slice(1).some((word) => /^of=(?:\/dev\/(?:sd|nvme|mmcblk)|\\\\\.\\PhysicalDrive)/iu.test(word.value))) {
      blocks.push(block('dd output targets a raw device; write to a file instead'));
    }
    if (broadChmod(words, cwd)) blocks.push(block('broad destructive permission change; change specific files with a narrower mode'));
    if (destructiveSql(words)) blocks.push(block('destructive SQL in an executable database client command; ask the user to run it'));

    const joined = words.map((word) => word.value).join(' ');
    if (name === 'setx' && words.slice(1).some((word) => word.value.toLowerCase() === 'path')) {
      blocks.push(block('persistent Windows PATH mutation via setx; change PATH for the session only or ask the user'));
    }
    if (joined.match(/SetEnvironmentVariable\s*\(\s*PATH(?:\s|,|\))/iu)) {
      blocks.push(block('persistent Windows PATH mutation via PowerShell; change $env:PATH for the session only or ask the user'));
    }
    if (name === 'reg' && words[1]?.value.toLowerCase() === 'add' && /(?:\\|^)Environment(?:\\|\s|$)/iu.test(joined) && /(?:\/v\s+PATH|\bPATH\b)/iu.test(joined)) {
      blocks.push(block('persistent Windows PATH mutation via registry; change PATH for the session only or ask the user'));
    }
  }
}

/** Evaluate one shell invocation without executing any command text. */
export async function evaluateDangerousCommand(command: string, cwd: string): Promise<PolicyResult> {
  const blocks: string[] = [];
  try {
    await inspect(command, path.resolve(cwd), 0, blocks);
  } catch (error) {
    const detail = error instanceof Error && error.message ? `: ${error.message}` : '';
    blocks.push(block(`dangerous-command inspection failed${detail}; simplify the command or write a script file`));
  }
  const diagnostics = [...new Set(blocks)];
  return { decision: blocks.length > 0 ? 'block' : 'allow', diagnostics };
}
