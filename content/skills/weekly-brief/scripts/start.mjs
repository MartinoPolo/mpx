#!/usr/bin/env node
// Prints the weekly brief's run as JSON: the week and window the Alfred control center names (`brief:next-window --kind
// weekly`), its folder and next week's calendar days, the seven after the window, kept in the folder's start.json.
// Usage: start.mjs [--day YYYY-MM-DD]
import { importMorningBrief } from './morning-brief.mjs';

const NEXT_WEEK_DAYS = 7;

const { startCommand } = await importMorningBrief('period-brief.mjs');
await startCommand('weekly', NEXT_WEEK_DAYS);
