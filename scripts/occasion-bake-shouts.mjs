#!/usr/bin/env node
// Pre-build occasion shout MP3s: TTS speech wrapped in the same 3s silence
// pads DJ Voice uses, so Party Queue can serve them with no live generation.
//
//   node scripts/occasion-bake-shouts.mjs
//   node scripts/occasion-bake-shouts.mjs nye
//
// Needs ffmpeg. Speech comes from edge-tts when that CLI is on PATH.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listOccasionPacks } from "../src/occasion-packs.js";
import { concatWithFfmpeg } from "../src/dj-announce-bake.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const VOICE = process.env.OCCASION_TTS_VOICE || "en-US-GuyNeural";
const SILENCE = path.join(ROOT, "public", "dj-silence-3s.mp3");

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} failed (${code}): ${err.trim()}`));
    });
  });
}

async function speak(text, outFile) {
  const edge = process.env.EDGE_TTS_BIN || "edge-tts";
  await run(edge, ["--voice", VOICE, "--text", text, "--write-media", outFile]);
}

async function bakePack(pack) {
  const shoutDir = path.join(pack.packDir, "shouts");
  fs.mkdirSync(shoutDir, { recursive: true });
  if (!fs.existsSync(SILENCE)) {
    throw new Error("Missing public/dj-silence-3s.mp3");
  }
  for (const shout of pack.shouts) {
    const dest = path.join(shoutDir, shout.file);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pq-occasion-"));
    const speech = path.join(tmpDir, "speech.mp3");
    try {
      await speak(shout.text, speech);
      await concatWithFfmpeg([SILENCE, speech, SILENCE], dest);
      console.log(`baked ${pack.id} ${shout.file}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

const want = process.argv[2] ? String(process.argv[2]).trim().toLowerCase() : null;
const packs = listOccasionPacks().filter((p) => !p.error && (!want || p.id === want));
if (!packs.length) {
  console.error(want ? `No occasion pack named ${want}` : "No occasion packs found.");
  process.exit(1);
}
for (const pack of packs) {
  await bakePack(pack);
}
