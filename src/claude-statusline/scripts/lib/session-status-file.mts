// Machine-readable copy of the status line for Orca's chat footer. Claude Code
// hands the status line data no other process can see (rate limits, live
// context), so the renderer publishes it beside the transcript for readers
// that only know the session's transcript path. Orca's parser
// (`src/shared/agent-status-file/agent-status-file.ts`) owns the reading side
// of this contract; bump `version` on incompatible changes.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

import { sessionFilePath, sessionFolderPath } from "./session-folder.mts";

export const SESSION_STATUS_FILE_NAME = "status.json";
export const SESSION_STATUS_VERSION = 1;

export interface QuotaWindowStatus {
    usedPercent: number;
    /** Unix seconds; absent when Claude Code did not report a reset. */
    resetsAt?: number;
}

export interface SessionStatus {
    version: typeof SESSION_STATUS_VERSION;
    sessionId: string;
    sessionName: string;
    account: "personal" | "work";
    context?: {
        usedTokens: number;
        /** Tokens at which auto-compaction fires. */
        compactAtTokens: number;
        windowTokens: number;
    };
    compactions: {
        count: number;
        /** ISO-8601 time of the newest compaction. */
        lastAt?: string;
        lastSummary?: string;
    };
    waiting: {
        count: number;
        questionsPath: string;
    };
    quota?: {
        /** Unix seconds when the numbers were read from Claude Code; older for a cached reading. */
        observedAt: number;
        fiveHour?: QuotaWindowStatus;
        sevenDay?: QuotaWindowStatus;
    };
}

export function sessionStatusFilePath(transcriptPath: string): string {
    return sessionFilePath(transcriptPath, SESSION_STATUS_FILE_NAME);
}

/** Accepts `resets_at` as Unix seconds or ISO-8601, as the status line's countdown does. */
export function toUnixSeconds(value: string): number | undefined {
    if (value === "") {
        return undefined;
    }
    if (/^\d+(\.\d+)?$/.test(value)) {
        return Math.floor(Number(value));
    }
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : Math.floor(parsed / 1000);
}

export function quotaWindow(usedRaw: string, resetsRaw: string): QuotaWindowStatus | undefined {
    const used = Number(usedRaw);
    if (usedRaw === "" || !Number.isFinite(used) || used < 0) {
        return undefined;
    }
    const resetsAt = toUnixSeconds(resetsRaw);
    return { usedPercent: Math.min(100, Math.round(used)), ...(resetsAt === undefined ? {} : { resetsAt }) };
}

/**
 * Writes only on change, so a reader's file watcher fires when something moved
 * rather than on every render tick, and through a rename so it never reads half
 * a file. Failures are swallowed: the footer is optional, the status line is not.
 */
export function writeSessionStatus(transcriptPath: string, status: SessionStatus): void {
    if (transcriptPath === "") {
        return;
    }
    const target = sessionStatusFilePath(transcriptPath);
    const content = JSON.stringify(status) + "\n";
    try {
        if (readFileSync(target, "utf8") === content) {
            return;
        }
    } catch {
        // No previous file: write a fresh one.
    }
    const temporary = `${target}.${process.pid}.tmp`;
    try {
        mkdirSync(sessionFolderPath(transcriptPath), { recursive: true });
        writeFileSync(temporary, content);
        renameSync(temporary, target);
    } catch {
        try {
            rmSync(temporary, { force: true });
        } catch {
            // A leftover temp file is overwritten by this process id's next attempt.
        }
    }
}
