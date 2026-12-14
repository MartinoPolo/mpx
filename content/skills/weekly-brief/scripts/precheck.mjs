#!/usr/bin/env node
// The precheck of the weekly brief's schedule, run before a scheduled run starts the skill: exit code 0 to start, 1 to
// skip while a run is under way or after one that ended today wrote its document. A run started by hand is not asked.
// Usage: precheck.mjs
import { importMorningBrief } from './morning-brief.mjs';

const { precheckCommand } = await importMorningBrief('period-brief.mjs');
await precheckCommand('weekly');
