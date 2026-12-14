#!/usr/bin/env node
// The review inbox belongs to the forgotten-work skill. Skills sit side by side, so its script is found beside this
// skill: `mpx-forgotten-work` where mpx builds and installs them, `forgotten-work` in the authored content. Run as a
// command this is that script; imported, it gives the script's functions as `reviewInbox` and its path as
// `reviewInboxScript`.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const skillsDirectory = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const reviewInboxScript = ['mpx-forgotten-work', 'forgotten-work'].map((name) => join(skillsDirectory, name, 'scripts', 'review-inbox.mjs')).find((file) => existsSync(file));
if (!reviewInboxScript) throw new Error(`No forgotten-work skill beside this one in ${skillsDirectory}.`);

export const reviewInbox = await import(pathToFileURL(reviewInboxScript).href);
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await reviewInbox.main(process.argv.slice(2));
