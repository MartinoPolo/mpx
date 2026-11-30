// The wife chapter's settings, $MPX_AI_RETAINED/morning-brief/wife.json beside taste.md: `participants`, her names
// as Beeper shows them, and `people`, a Přejeme si recipient's name to the person the wishlist picker groups it under.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export function wifeSettingsPath(retainedRoot) {
  return join(retainedRoot, 'morning-brief', 'wife.json');
}

// `{ participants, people }`, or `{ reason }` when the file is missing or unreadable.
export async function readWifeSettings(retainedRoot) {
  const path = wifeSettingsPath(retainedRoot);
  let settings;
  try {
    settings = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    return { reason: error.code === 'ENOENT' ? `No ${path}; it names her chats and the wishlists' people.` : `${path} is unreadable: ${error.message}` };
  }
  const participants = (Array.isArray(settings?.participants) ? settings.participants : []).filter((name) => typeof name === 'string' && name.trim());
  const people = Object.fromEntries(Object.entries(settings?.people ?? {}).filter(([, label]) => typeof label === 'string' && label.trim()));
  return { participants, people };
}
