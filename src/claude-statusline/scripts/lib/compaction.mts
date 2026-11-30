// Compaction history for the main status line. Claude Code writes one
// `compact_boundary` line into a session's transcript every time that session
// compacts.
//
// The read is incremental. A transcript reaches tens of megabytes in a long
// session and the renderers run on every tick, so a cache remembers the byte
// offset already scanned and each tick parses only what was appended since.
// Cold scans advance by a bounded chunk per tick; steady-state scans only what
// was appended since the cached offset.

import { closeSync, openSync, readSync, statSync, writeFileSync } from "node:fs";

import { readFileOrEmpty } from "./statusline-ansi.mts";

/**
 * Tokens Claude Code withholds from `autoCompactWindow` before auto-compaction
 * fires: a 20k reserve for the model's own output plus a 13k compaction buffer.
 * Read off the 2.1.220 bundle, where the trigger is
 * `window - min(maxOutputTokens, 20000) - 13000`, and confirmed against a real
 * boundary — a 213,000 window tripped at `preTokens: 181,106`.
 *
 * It is an offset, not a fraction: moving the trigger by 20k means moving
 * `autoCompactWindow` by 20k, not scaling it.
 */
export const AUTO_COMPACT_RESERVE = 33000;

const MAX_SCAN_BYTES = 256 * 1024;
const MAX_PENDING_LINE_BYTES = 64 * 1024;
/** Summary text is capped so the cache and the session status file stay small. */
const MAX_SUMMARY_CHARS = 8000;

export interface CompactionEvent {
    /** "auto" or "manual" — the only two values Claude Code emits. */
    trigger: string;
    preTokens: number;
    postTokens: number;
    /** ISO-8601, as written. Formatted to a local clock only at render time, so
     *  a cached history survives a timezone change. */
    timestamp: string;
}

/**
 * The token count at which auto-compaction fires. `autoCompactWindow` caps the
 * window the math runs against, so a 1M model with a 233,000 window compacts at
 * 200,000 rather than near a million.
 */
export function autoCompactLimit(contextWindowSize: number, autoCompactWindow: number): number {
    const window = autoCompactWindow > 0 ? Math.min(contextWindowSize, autoCompactWindow) : contextWindowSize;
    return Math.max(0, window - AUTO_COMPACT_RESERVE);
}

/**
 * Parses one transcript line. The substring test comes first because a cold
 * start feeds every line of the file through here and `JSON.parse` on a 16 MB
 * transcript is the one cost worth avoiding.
 */
export function parseCompactionEvent(line: string): CompactionEvent | undefined {
    if (!line.includes("compact_boundary")) {
        return undefined;
    }
    let entry: unknown;
    try {
        entry = JSON.parse(line);
    } catch {
        return undefined;
    }
    const record = entry as { subtype?: unknown; timestamp?: unknown; compactMetadata?: Record<string, unknown> };
    if (record.subtype !== "compact_boundary") {
        return undefined;
    }
    const meta = record.compactMetadata;
    if (meta === null || typeof meta !== "object") {
        return undefined;
    }
    return {
        trigger: meta.trigger === "auto" ? "auto" : "manual",
        preTokens: typeof meta.preTokens === "number" ? meta.preTokens : 0,
        postTokens: typeof meta.postTokens === "number" ? meta.postTokens : 0,
        timestamp: typeof record.timestamp === "string" ? record.timestamp : ""
    };
}

export interface CompactionHistory {
    /** Oldest first. */
    events: CompactionEvent[];
    /** The summary Claude Code wrote after the newest compaction; "" before the first. */
    latestSummary: string;
}

const SUMMARY_PREAMBLE = /^[\s\S]*?\bSummary:\s*/u;

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object";
}

function messageText(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }
    if (!Array.isArray(content)) {
        return "";
    }
    return content
        .map((part: unknown) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
        .join("\n");
}

/** The user-role line Claude Code writes right after a boundary, carrying the summary text. */
export function parseCompactionSummary(line: string): string | undefined {
    if (!line.includes("isCompactSummary")) {
        return undefined;
    }
    let entry: unknown;
    try {
        entry = JSON.parse(line);
    } catch {
        return undefined;
    }
    if (!isRecord(entry) || entry.isCompactSummary !== true || !isRecord(entry.message)) {
        return undefined;
    }
    return messageText(entry.message.content).replace(SUMMARY_PREAMBLE, "").trim().slice(0, MAX_SUMMARY_CHARS);
}

/** One JSON line `{ offset, events, latestSummary }`, since summaries hold tabs and newlines. */
function serializeCache(offset: number, history: CompactionHistory): string {
    return JSON.stringify({ offset, ...history }) + "\n";
}

function parseCache(text: string): ({ offset: number } & CompactionHistory) | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.events)) {
        return undefined;
    }
    const offset = parsed.offset;
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
        return undefined;
    }
    const events: CompactionEvent[] = [];
    for (const event of parsed.events) {
        if (!isRecord(event) || typeof event.timestamp !== "string") continue;
        events.push({
            trigger: event.trigger === "auto" ? "auto" : "manual",
            preTokens: Number(event.preTokens) || 0,
            postTokens: Number(event.postTokens) || 0,
            timestamp: event.timestamp
        });
    }
    return { offset, events, latestSummary: typeof parsed.latestSummary === "string" ? parsed.latestSummary : "" };
}

/**
 * Reads `[from, to)` and parses the whole lines in it. A tick can land midway
 * through a line Claude Code is still writing, so the trailing partial is left
 * unconsumed and re-read next time rather than parsed and lost.
 */
type ScannedRange = { events: CompactionEvent[]; latestSummary: string | undefined; consumed: number };

function scanRange(file: string, from: number, to: number): ScannedRange {
    const nothing: ScannedRange = { events: [], latestSummary: undefined, consumed: 0 };
    const length = to - from;
    if (length <= 0) {
        return nothing;
    }
    let read = 0;
    const buffer = Buffer.allocUnsafe(length);
    let handle: number | undefined;
    try {
        handle = openSync(file, "r");
        read = readSync(handle, buffer, 0, length, from);
    } catch {
        return nothing;
    } finally {
        if (handle !== undefined) {
            try {
                closeSync(handle);
            } catch {
                // A leaked descriptor outlives this process by microseconds.
            }
        }
    }
    const lastBreak = buffer.subarray(0, read).lastIndexOf(0x0a);
    if (lastBreak === -1) {
        return { ...nothing, consumed: Math.max(0, read - MAX_PENDING_LINE_BYTES) };
    }
    const complete = buffer.toString("utf8", 0, lastBreak);
    const events: CompactionEvent[] = [];
    let latestSummary: string | undefined;
    for (const line of complete.split("\n")) {
        const event = parseCompactionEvent(line);
        if (event !== undefined) {
            events.push(event);
            continue;
        }
        latestSummary = parseCompactionSummary(line) ?? latestSummary;
    }
    return { events, latestSummary, consumed: lastBreak + 1 };
}

/**
 * Every compaction the transcript records, oldest first. Returns `[]` for a
 * transcript that does not exist, which is the normal case for a session that
 * has never compacted and for every sub-agent that stayed under the limit.
 */
export function readCompactionHistory(transcriptPath: string, cachePath: string): CompactionHistory {
    const empty: CompactionHistory = { events: [], latestSummary: "" };
    if (transcriptPath === "") {
        return empty;
    }
    let size: number;
    try {
        size = statSync(transcriptPath).size;
    } catch {
        return empty;
    }

    let offset = 0;
    let history = empty;
    const cached = parseCache(readFileOrEmpty(cachePath));
    // A cache ahead of the file means the transcript was replaced or truncated
    // (a resumed session forks a new file), so the scan restarts from zero.
    if (cached !== undefined && cached.offset <= size) {
        offset = cached.offset;
        history = { events: cached.events, latestSummary: cached.latestSummary };
    }

    if (offset < size) {
        const scanned = scanRange(transcriptPath, offset, Math.min(size, offset + MAX_SCAN_BYTES));
        if (scanned.consumed > 0) {
            history = {
                events: history.events.concat(scanned.events),
                latestSummary: scanned.latestSummary ?? history.latestSummary
            };
            offset += scanned.consumed;
            try {
                writeFileSync(cachePath, serializeCache(offset, history));
            } catch {
                // Losing the cache write only costs a rescan on the next tick.
            }
        }
    }
    return history;
}
