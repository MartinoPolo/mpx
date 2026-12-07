// Records one spoken clip per line of an arena file with VoiceStudio into the arena's publish folder
// (beside its index.html) and updates narration/narration.json there.
// Usage: node narrate.cjs <arena dir> <docs export dir> <doc id> [voice profile name or id]
// The export dir comes from ArtifactData list of the "docs" collection with out_dir; lines whose text and
// voice already have a matching clip are skipped. When the backend is not running it is started from the
// VoiceStudio checkout (VOICESTUDIO_DIR or MPX_CLONED/VoiceStudio) for this run and stopped afterwards.
// Needs uv and ffmpeg on PATH.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync, execFileSync } = require("child_process");

const [arenaDirectory, exportDirectory, docId, voice = "ElevenLabs clone nZWCs516TCsIZR0jv2tX"] = process.argv.slice(2);
if (!arenaDirectory || !exportDirectory || !docId) { console.error("Usage: node narrate.cjs <arena dir> <docs export dir> <doc id> [voice]"); process.exit(1); }

const backend = (process.env.VOICESTUDIO_URL || "http://127.0.0.1:3900").replace(/\/$/, "");
const voiceStudioDirectory = process.env.VOICESTUDIO_DIR || (process.env.MPX_CLONED && path.join(process.env.MPX_CLONED, "VoiceStudio"));
const narrationDirectory = path.join(arenaDirectory, "narration");
const manifestPath = path.join(narrationDirectory, "narration.json");
const trimSilence = "silenceremove=start_periods=1:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_threshold=-45dB,areverse,adelay=150,apad=pad_dur=0.35,asetpts=N/SR/TB";
const spokenText = (text) => text.replace(/`([^`]*)`/g, "$1").replace(/\*\*([^*]*)\*\*/g, "$1").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function healthy() {
  try { return (await fetch(backend + "/health", { signal: AbortSignal.timeout(5000) })).ok; } catch { return false; }
}

// uv starts uvicorn as its own child, and on Windows killing uv alone leaves uvicorn holding the port.
function stopTree(child) {
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else process.kill(-child.pid, "SIGTERM");
}

async function startBackend() {
  if (!voiceStudioDirectory) throw new Error("set VOICESTUDIO_DIR or MPX_CLONED to start VoiceStudio");
  const { hostname, port } = new URL(backend);
  const logPath = path.join(os.tmpdir(), "voicestudio-narrate.log");
  const log = fs.openSync(logPath, "w");
  const child = spawn("uv", ["run", "uvicorn", "main:app", "--app-dir", "backend", "--host", hostname, "--port", port || "80"], {
    cwd: voiceStudioDirectory, stdio: ["ignore", log, log], detached: process.platform !== "win32", windowsHide: true
  });
  let exitReason;
  child.on("exit", (code) => { exitReason = "exit code " + code; });
  child.on("error", (error) => { exitReason = error.message; });
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline && exitReason === undefined) {
    if (await healthy()) return child;
    await delay(2000);
  }
  if (exitReason === undefined) stopTree(child);
  throw new Error("VoiceStudio did not start: " + (exitReason || "not healthy after 180 s") + ", see " + logPath);
}

async function synthesize(text) {
  for (let attempt = 1; ; attempt++) {
    // The first request loads the model onto the GPU.
    const response = await fetch(backend + "/v1/audio/speech", {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(300000),
      body: JSON.stringify({ model: "tts-1", voice, language: "en", input: text, response_format: "wav" })
    });
    // A freshly started backend refuses work while its warm-up job holds the GPU, and answers 503 while the model is still loading.
    if ((response.headers.get("x-omnivoice-retryable") === "true" || response.status === 503) && attempt < 5) {
      await response.body?.cancel();
      await delay(Number(response.headers.get("retry-after") || 30) * 1000);
      continue;
    }
    if (!response.ok) throw new Error(response.status + " " + (await response.text()).slice(0, 300));
    return Buffer.from(await response.arrayBuffer());
  }
}

(async () => {
  const doc = JSON.parse(fs.readFileSync(path.join(exportDirectory, docId + ".json"), "utf8"));
  fs.mkdirSync(narrationDirectory, { recursive: true });
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : {};
  const missing = Object.entries(doc.lines).filter(([lineId, line]) => {
    const clip = manifest[lineId];
    return !(clip && clip.text === line.text && clip.voice === voice && fs.existsSync(path.join(arenaDirectory, clip.file)));
  });
  if (!missing.length) return console.log("all lines of " + docId + " already narrated");
  const startedBackend = (await healthy()) ? null : await startBackend();
  try {
    // One GPU renders one clip at a time, so requests run in order.
    for (const [lineId, line] of missing) {
      const file = `narration/${lineId}.mp3`;
      const wavPath = path.join(narrationDirectory, lineId + ".wav");
      fs.writeFileSync(wavPath, await synthesize(spokenText(line.text)));
      try {
        execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", wavPath, "-af", trimSilence, "-b:a", "48k", path.join(arenaDirectory, file)], { timeout: 60000 });
      } finally { fs.rmSync(wavPath, { force: true }); }
      manifest[lineId] = { doc: docId, text: line.text, file, voice };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
      console.log("recorded " + lineId);
    }
  } finally {
    if (startedBackend) stopTree(startedBackend);
  }
})().catch((error) => { console.error(error.message); process.exit(1); });
