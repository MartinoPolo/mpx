// The app's outcome of a brief as the skill reads it: the latest <data folder>/brief/<day>/outcome.json up to a day.
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isInstant } from './local-time.mjs';

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const idsIn = (list) => (Array.isArray(list) ? list : []).map((entry) => (typeof entry === 'string' ? entry : entry?.id)).filter(Boolean);

export function appDataDirectory() {
  if (process.env.ALFRED_CONTROL_CENTER_DATA) return process.env.ALFRED_CONTROL_CENTER_DATA;
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'alfred-control-center');
  return join(homedir(), '.local', 'share', 'alfred-control-center');
}

// The newest outcome of `day` or an earlier day, read with `readJson` (undefined for a missing or unreadable file).
export async function latestOutcome(day, readJson, dataDirectory = appDataDirectory()) {
  const outcomesDirectory = join(dataDirectory, 'brief');
  const days = (await readdir(outcomesDirectory).catch(() => [])).filter((name) => DAY_PATTERN.test(name) && name <= day).sort().reverse();
  for (const outcomeDay of days) {
    const outcome = await readJson(join(outcomesDirectory, outcomeDay, 'outcome.json'));
    if (outcome) return { outcomeDay, outcome };
  }
  return undefined;
}

// Item id to the time it was dismissed, or null when the outcome gives none. `dismissed` is the app's standing list of
// every day; an app that does not yet write it lists only the day's dismissals, as `seen`.
export function dismissalsOf(outcome) {
  if (!Array.isArray(outcome.dismissed)) return new Map(idsIn(outcome.seen).map((id) => [id, null]));
  return new Map(outcome.dismissed.filter((entry) => typeof entry?.id === 'string').map(({ id, at }) => [id, isInstant(at) ? at : null]));
}
