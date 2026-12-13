#!/usr/bin/env node
// Prints the weekly brief's run as JSON: the week and window the Alfred control center names (`brief:next-window --kind
// weekly`), its folder, next week's calendar days, the seven after the window, and the look-back window of the
// forgotten-work scan, two weeks while no earlier weekly brief exists, kept in the folder's start.json.
// Usage: start.mjs [--day YYYY-MM-DD]
import { importMorningBrief } from './morning-brief.mjs';

const NEXT_WEEK_DAYS = 7;
const FIRST_LOOK_BACK_DAYS = 14;

const { startCommand } = await importMorningBrief('period-brief.mjs');
await startCommand('weekly', NEXT_WEEK_DAYS, FIRST_LOOK_BACK_DAYS);
