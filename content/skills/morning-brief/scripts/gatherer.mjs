// A connector gatherer: one headless session per account, allowed only the connectors' read tools, whose JSON answer
// becomes `<sources>/<account>.json`, `ok` with `data` or `unavailable` with `reason`, beside its `<account>.log`;
// `resultName` names both files otherwise.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extractJson, readEnvelope, runHeadless, sessionLog } from './headless.mjs';

export const CALENDAR_READ_TOOLS = ['list_calendars', 'list_events', 'get_event', 'search_events'].map((tool) => `mcp__claude_ai_Google_Calendar__${tool}`);
export const GMAIL_READ_TOOLS = ['search_threads', 'get_thread', 'get_message', 'list_labels'].map((tool) => `mcp__claude_ai_Gmail__${tool}`);
export const SLACK_READ_TOOLS = ['search_public_and_private', 'search_public', 'search_channels', 'search_users', 'read_channel', 'read_thread',
  'read_user_profile', 'list_user_channels', 'get_reactions'].map((tool) => `mcp__claude_ai_Slack__slack_${tool}`);

/**
 * Runs `account`'s gatherer from `cwd` and resolves `[account, status, detail]` once its source file is written.
 * `settingsPath` adds a settings file, such as permission rules narrower than whole tools.
 */
export async function runGatherer({ account, tools, prompt, cwd, sourcesDirectory, timeoutMilliseconds, settingsPath, resultName = account }) {
  const outcome = await runHeadless({ account, tools, prompt, cwd, timeoutMilliseconds, settingsPath });
  const { durationMilliseconds } = outcome;
  await writeFile(join(sourcesDirectory, `${resultName}.log`), sessionLog(outcome));
  let record;
  try {
    const envelope = readEnvelope(outcome, timeoutMilliseconds);
    record = { status: 'ok', durationMilliseconds, costUsd: envelope.total_cost_usd ?? null, data: extractJson(String(envelope.result ?? '')) };
  } catch (error) {
    record = { status: 'unavailable', durationMilliseconds, reason: `${account} gatherer: ${error.message}` };
  }
  await writeFile(join(sourcesDirectory, `${resultName}.json`), `${JSON.stringify(record, null, 2)}\n`);
  return [account, record.status, record.reason ?? `${Math.round(durationMilliseconds / 1000)} s`];
}
