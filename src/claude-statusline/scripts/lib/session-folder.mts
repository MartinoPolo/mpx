import path from "node:path";

/**
 * Claude Code keeps a folder named after the session beside its transcript, so
 * a file there needs no registry and is found from the transcript path alone.
 */
export function sessionFolderPath(transcriptPath: string): string {
    return transcriptPath.replace(/\.jsonl$/i, "");
}

export function sessionFilePath(transcriptPath: string, fileName: string): string {
    return path.join(sessionFolderPath(transcriptPath), fileName);
}
