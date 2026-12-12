// Records one spoken clip per line of an arena file with ElevenLabs into the arena's publish folder
// (beside its index.html) and updates narration/narration.json there.
// Usage: node narrate.cjs <arena dir> <docs export dir> <doc id> [voice name or id] [model id]
// The export dir comes from ArtifactData list of the "docs" collection with out_dir; lines whose text, voice
// and model already have a matching clip are skipped. Needs ELEVENLABS_API_KEY and ffmpeg on PATH.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const [arenaDirectory, exportDirectory, docId, voiceNameOrId = "Archer", modelId = "eleven_v4"] = process.argv.slice(2);
if (!arenaDirectory || !exportDirectory || !docId) {
  console.error("Usage: node narrate.cjs <arena dir> <docs export dir> <doc id> [voice name or id] [model id]");
  process.exit(1);
}
const apiKey = process.env.ELEVENLABS_API_KEY;
if (!apiKey) {
  console.error("ELEVENLABS_API_KEY is not set: narration speaks through ElevenLabs.");
  process.exit(1);
}

const elevenLabsAddress = "https://api.elevenlabs.io";
const outputFormat = "mp3_44100_128";
const narrationDirectory = path.join(arenaDirectory, "narration");
const manifestPath = path.join(narrationDirectory, "narration.json");
// The page plays clips back to back, so each clip carries its own lead-in and trailing pause.
const trimSilence = "silenceremove=start_periods=1:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_threshold=-45dB,areverse,adelay=150,apad=pad_dur=0.35,asetpts=N/SR/TB";
const spokenText = (text) => text.replace(/`([^`]*)`/g, "$1").replace(/\*\*([^*]*)\*\*/g, "$1").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");

async function requestElevenLabs(pathAndQuery, init, timeoutMilliseconds) {
  const response = await fetch(elevenLabsAddress + pathAndQuery, {
    ...init, headers: { ...init.headers, "xi-api-key": apiKey }, signal: AbortSignal.timeout(timeoutMilliseconds)
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`ElevenLabs refused ${pathAndQuery.split("?")[0]}: ${response.status} ${detail}`.trim());
  }
  return response;
}

// Voices list as "Archer - Conversational Narrator", so a name also matches the part before " - ".
async function resolveVoiceId() {
  const { voices = [] } = await (await requestElevenLabs("/v1/voices", {}, 15000)).json();
  const wantedName = voiceNameOrId.toLowerCase();
  const voice = voices.find((candidate) => candidate.voice_id === voiceNameOrId)
    || voices.find((candidate) => candidate.name.toLowerCase() === wantedName)
    || voices.find((candidate) => candidate.name.split(" - ")[0].toLowerCase() === wantedName);
  if (!voice) throw new Error(`The voice "${voiceNameOrId}" is not on the ElevenLabs account: pass a voice name or id.`);
  return voice.voice_id;
}

async function synthesize(text, voiceId) {
  const response = await requestElevenLabs(`/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${outputFormat}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, model_id: modelId })
  }, 120000);
  return Buffer.from(await response.arrayBuffer());
}

(async () => {
  const doc = JSON.parse(fs.readFileSync(path.join(exportDirectory, docId + ".json"), "utf8"));
  fs.mkdirSync(narrationDirectory, { recursive: true });
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : {};
  const voiceId = await resolveVoiceId();
  const missing = Object.entries(doc.lines).filter(([lineId, line]) => {
    const clip = manifest[lineId];
    return !(clip && clip.text === line.text && clip.voice === voiceId && clip.model === modelId && fs.existsSync(path.join(arenaDirectory, clip.file)));
  });
  if (!missing.length) return console.log("all lines of " + docId + " already narrated");
  for (const [lineId, line] of missing) {
    const file = `narration/${lineId}.mp3`;
    const speechPath = path.join(narrationDirectory, lineId + ".speech.mp3");
    fs.writeFileSync(speechPath, await synthesize(spokenText(line.text), voiceId));
    try {
      execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", speechPath, "-af", trimSilence, "-b:a", "48k", path.join(arenaDirectory, file)], { timeout: 60000 });
    } finally { fs.rmSync(speechPath, { force: true }); }
    manifest[lineId] = { doc: docId, text: line.text, file, voice: voiceId, model: modelId };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    console.log("recorded " + lineId);
  }
})().catch((error) => { console.error(error.message); process.exit(1); });
