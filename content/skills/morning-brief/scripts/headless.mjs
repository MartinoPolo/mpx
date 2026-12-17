// The headless cheap-model recipe shared by gatherer.mjs, apply.mjs, news-digest.mjs, mailboxes.mjs and wife.mjs: one Claude session per
// account, launched through mpx in print mode with only the listed tools allowed.
import { spawn, spawnSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';

export const HEADLESS_MODEL = 'sonnet';
export const ACCOUNT_LAUNCHERS = { personal: 'cc', work: 'ccw' };

/** The mpx checkout whose launchers start the sessions, or null when the session was not launched through mpx. */
export function contentRoot() {
  const root = process.env.MPX_ACTIVE_CONTENT_ROOT;
  return root && isAbsolute(root) ? root : null;
}

/**
 * The bash that runs the launchers. On Windows a bare `bash` can resolve to WSL's System32 launcher, which mangles
 * Windows paths and re-parses the arguments, so it is Git Bash under MPX_APPS, as `bin/cc.cmd` uses.
 */
export function bashProgram() {
  if (process.platform !== 'win32') return 'bash';
  const apps = process.env.MPX_APPS;
  if (!apps) throw new Error('MPX_APPS is not set, so Git Bash cannot be found');
  return join(apps, 'Git', 'bin', 'bash.exe');
}

export function stopTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGKILL');
}

export function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('the answer contains no JSON object');
  return JSON.parse(text.slice(start, end + 1));
}

// A refused answer is asked for once more.
const JSON_ANSWER_ATTEMPTS = 2;
const PAID_API_VARIABLES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

/**
 * The environment of a headless session. Orca closes an automation run's tab on the first `done` hook from its pane, so
 * the session must not report as that pane; and it runs on the account's subscription, where an API credential in the
 * environment would bill each call.
 */
export function headlessEnvironment(environment) {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => !key.startsWith('ORCA_') && !PAID_API_VARIABLES.includes(key)));
}

/**
 * Runs one session with `prompt` on stdin and resolves when it ends: `{ error }` when it could not start, else
 * `{ code, timedOut }`, both with the output and the duration. `settingsPath` adds a settings file such as hooks.
 * Without `tools` the session loads no tool, connector or MCP server and only answers; `systemPrompt` then replaces
 * the default system prompt.
 */
export async function runHeadless({ account, model = HEADLESS_MODEL, tools, prompt, cwd, timeoutMilliseconds, settingsPath, systemPrompt }) {
  if (!contentRoot()) return { error: 'MPX_ACTIVE_CONTENT_ROOT is not set; launch through cc or ccw', stdout: '', stderr: '', durationMilliseconds: 0 };
  const toolArguments = tools.length > 0
    ? ['--connectors', '--allowedTools', ['ToolSearch', ...tools].join(',')]
    : ['--tools', '', '--strict-mcp-config'];
  const args = [join(contentRoot(), 'bin', ACCOUNT_LAUNCHERS[account]), ...toolArguments, '-p', '--output-format', 'json', '--model', model,
    '--permission-mode', 'dontAsk', ...(systemPrompt ? ['--system-prompt', systemPrompt] : []), ...(settingsPath ? ['--settings', settingsPath] : [])];
  const env = headlessEnvironment(process.env);
  const started = Date.now();
  let program;
  try {
    program = bashProgram();
  } catch (error) {
    return { error: error.message, stdout: '', stderr: '', durationMilliseconds: 0 };
  }
  const outcome = await new Promise((resolve) => {
    const child = spawn(program, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; stopTree(child); }, timeoutMilliseconds);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { clearTimeout(timer); resolve({ error: error.message, stdout, stderr }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, timedOut, stdout, stderr }); });
    child.stdin.end(prompt);
  });
  return { ...outcome, durationMilliseconds: Date.now() - started };
}

/** The session's final JSON envelope; throws with the reason when the session failed or timed out. */
export function readEnvelope(outcome, timeoutMilliseconds) {
  if (outcome.error) throw new Error(outcome.error);
  if (outcome.timedOut) throw new Error(`timed out after ${timeoutMilliseconds / 60000} minutes`);
  const envelope = extractJson(outcome.stdout);
  if (envelope.is_error) throw new Error(String(envelope.result ?? 'the session reported an error'));
  return envelope;
}

/** The session's error output and answer, kept beside its results. */
export function sessionLog(outcome) {
  return `${outcome.stderr}\n--- stdout ---\n${outcome.stdout}`;
}

/**
 * Asks one session without tools for a JSON object that `refusalOf` accepts by answering null, and once more with the
 * reason when it refuses the first. Resolves `{ answer, reason, measured, log }`: `answer` is null and `reason` says why
 * when the session failed or both answers were refused; `measured` holds the attempts and the last one's input tokens,
 * cost and duration. `runSession` stands in for runHeadless in tests.
 */
export async function askForJson({ account, model, systemPrompt, prompt, cwd, timeoutMilliseconds, refusalOf, runSession = runHeadless }) {
  const logs = [];
  const log = () => logs.join('\n');
  let attemptPrompt = prompt;
  for (let attempt = 1; attempt <= JSON_ANSWER_ATTEMPTS; attempt++) {
    const outcome = await runSession({ account, model, tools: [], systemPrompt, prompt: attemptPrompt, cwd, timeoutMilliseconds });
    logs.push(`--- attempt ${attempt} ---\n${sessionLog(outcome)}`);
    let envelope;
    try {
      envelope = readEnvelope(outcome, timeoutMilliseconds);
    } catch (error) {
      return { answer: null, reason: `the session failed: ${error.message}`, measured: { attempts: attempt }, log: log() };
    }
    const usage = envelope.usage ?? {};
    const measured = {
      attempts: attempt,
      inputTokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
      costUsd: envelope.total_cost_usd ?? null,
      durationMilliseconds: outcome.durationMilliseconds,
    };
    let answer;
    let refusal;
    try {
      answer = extractJson(String(envelope.result ?? ''));
      refusal = refusalOf(answer);
    } catch (error) {
      refusal = `the answer is not JSON: ${error.message}`;
    }
    if (!refusal) return { answer, reason: null, measured, log: log() };
    if (attempt === JSON_ANSWER_ATTEMPTS) return { answer: null, reason: `the answer was refused twice, last because ${refusal}`, measured, log: log() };
    attemptPrompt = `${prompt}\n\nYour previous answer was refused because ${refusal}. Answer again with the JSON object only.`;
  }
}
