// Orca learns live Claude rate limits only from its own status line script, which it does not
// install while this renderer owns the `statusLine` slot. This forwards the same payload to the
// same endpoint with the same guards and throttle, so Orca's usage view keeps working.
// Contract source: Orca `src/main/claude/hooks/statusline-script.ts`.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const STATUSLINE_PATHNAME = "/statusline/claude";
const MIN_POST_INTERVAL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 1_500;
const ENDPOINT_KEYS = ["ORCA_AGENT_HOOK_PORT", "ORCA_AGENT_HOOK_TOKEN", "ORCA_AGENT_HOOK_ENV", "ORCA_AGENT_HOOK_VERSION"];

type Environment = Record<string, string | undefined>;

/** Orca rewrites its endpoint file after a restart; the PTY environment may hold stale values. */
export function readEndpointFile(content: string): Environment {
    const values: Environment = {};
    for (const line of content.split(/\r?\n/)) {
        const match = line.trim().match(/^(?:set\s+|export\s+)?"?([A-Z_]+)=(.*?)"?$/i);
        if (match && ENDPOINT_KEYS.includes(match[1]!)) {
            values[match[1]!] = match[2]!.replace(/^'(.*)'$/, "$1");
        }
    }
    return values;
}

function stampPath(paneKey: string, directory: string): string {
    const paneId = paneKey.slice(-36).replace(/[^A-Za-z0-9._-]/g, "_");
    return path.join(directory, `mpx-orca-statusline-${paneId}.stamp`);
}

export interface ForwardOptions {
    environment?: Environment;
    now?: number;
    stampDirectory?: string;
    post?: (url: string, headers: Record<string, string>, body: string) => Promise<void>;
}

async function postForm(url: string, headers: Record<string, string>, body: string): Promise<void> {
    await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

/** Never throws: a missing or slow Orca must not affect the rendered status line. */
export async function forwardToOrca(payload: string, options: ForwardOptions = {}): Promise<boolean> {
    try {
        const environment = { ...(options.environment ?? process.env) };
        const paneKey = environment.ORCA_PANE_KEY ?? "";
        // Background job workers inherit the dispatching pane's environment and would report for it.
        if (environment.CLAUDE_JOB_DIR || paneKey === "" || !payload.includes('"rate_limits"')) {
            return false;
        }
        const now = options.now ?? Date.now();
        const stamp = stampPath(paneKey, options.stampDirectory ?? tmpdir());
        const last = existsSync(stamp) ? Number(readFileSync(stamp, "utf8")) : NaN;
        if (Number.isFinite(last) && now >= last && now - last < MIN_POST_INTERVAL_MS) {
            return false;
        }
        const endpointFile = environment.ORCA_AGENT_HOOK_ENDPOINT;
        if (endpointFile && existsSync(endpointFile)) {
            Object.assign(environment, readEndpointFile(readFileSync(endpointFile, "utf8")));
        }
        const port = environment.ORCA_AGENT_HOOK_PORT;
        const token = environment.ORCA_AGENT_HOOK_TOKEN;
        if (!port || !token) {
            return false;
        }
        writeFileSync(stamp, String(now));
        const body = new URLSearchParams({
            paneKey,
            configDir: environment.CLAUDE_CONFIG_DIR ?? "",
            env: environment.ORCA_AGENT_HOOK_ENV ?? "",
            version: environment.ORCA_AGENT_HOOK_VERSION ?? "",
            payload
        }).toString();
        await (options.post ?? postForm)(
            `http://127.0.0.1:${port}${STATUSLINE_PATHNAME}`,
            { "Content-Type": "application/x-www-form-urlencoded", "X-Orca-Agent-Hook-Token": token },
            body
        );
        return true;
    } catch {
        return false;
    }
}
