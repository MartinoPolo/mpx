// The morning-brief skill's scripts, which this skill shares. Skills sit side by side, so it is found beside this one:
// `mpx-morning-brief` where mpx builds and installs them, `morning-brief` in the authored content.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const skillsDirectory = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const scriptsDirectory = ['mpx-morning-brief', 'morning-brief'].map((name) => join(skillsDirectory, name, 'scripts')).find((directory) => existsSync(directory));
if (!scriptsDirectory) throw new Error(`No morning-brief skill beside this one in ${skillsDirectory}.`);

export function importMorningBrief(fileName) {
  return import(pathToFileURL(join(scriptsDirectory, fileName)).href);
}
