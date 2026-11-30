import { readFileSync } from "node:fs";

import { sessionFilePath } from "./session-folder.mts";

/** A numbered HITL item's first line: `N. **Title:** …`, with an optional blocker mark. */
export const HITL_ITEM_LINE = /^(\d+)\.\s+(?:🛑\s*)?\*\*(.+?)\*\*(.*)$/u;

export function questionsFilePath(transcriptPath: string): string {
    return sessionFilePath(transcriptPath, "questions.md");
}

/** Open items in the session's questions file; 0 when the session has none. */
export function countWaitingItems(transcriptPath: string): number {
    try {
        return readFileSync(questionsFilePath(transcriptPath), "utf8")
            .split(/\r?\n/)
            .filter((line) => HITL_ITEM_LINE.test(line)).length;
    } catch {
        return 0;
    }
}
