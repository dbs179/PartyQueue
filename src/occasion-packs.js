// Occasion packs live in /occasions/<id>/pack.json plus pre-built shout MP3s.
// Load copies those MP3s into data/occasions so Sonos can fetch them.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isOccasionShoutUri,
  normalizeOccasionPackId,
  occasionShoutFileName,
  OCCASION_SHOUT_FILE_RE,
} from "./occasion-shouts.js";
import { SHOUT_GAP_MAX, SHOUT_GAP_MIN } from "./occasion-plan.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const OCCASION_PACKS_DIR =
  process.env.PARTYQUEUE_OCCASION_PACKS_DIR ||
  path.join(__dirname, "..", "occasions");

export const OCCASION_MEDIA_DIR =
  process.env.PARTYQUEUE_OCCASION_MEDIA_DIR ||
  path.join(__dirname, "..", "data", "occasions");

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function shoutFilePath(packDir, file) {
  return path.join(packDir, "shouts", file);
}

/**
 * @param {unknown} raw
 * @param {string} packDir
 */
export function normalizeOccasionPack(raw, packDir) {
  const id = normalizeOccasionPackId(raw?.id);
  if (!id) throw new Error("Occasion pack needs a lowercase id.");
  const shoutsIn = Array.isArray(raw?.shouts) ? raw.shouts : [];
  if (!shoutsIn.length) throw new Error(`Occasion pack ${id} has no shout-outs.`);
  const shouts = shoutsIn.map((row, i) => {
    const text = String(row?.text || "").trim();
    if (!text) throw new Error(`Occasion pack ${id} shout ${i + 1} has no text.`);
    const file = String(row?.file || occasionShoutFileName(id, i + 1));
    if (!OCCASION_SHOUT_FILE_RE.test(file)) {
      throw new Error(`Occasion pack ${id} shout file ${file} is not allowed.`);
    }
    const audioPath = shoutFilePath(packDir, file);
    return {
      id: String(i + 1).padStart(2, "0"),
      text,
      file,
      audioPath,
      audioReady: fs.existsSync(audioPath) && fs.statSync(audioPath).size > 0,
    };
  });
  const tracks = [];
  for (const row of Array.isArray(raw?.tracks) ? raw.tracks : []) {
    const uri = String(row?.uri || "").trim();
    if (!uri.startsWith("spotify:track:")) continue;
    tracks.push({
      uri,
      name: String(row?.name || "").trim(),
      artist: String(row?.artist || "").trim(),
    });
  }
  const min = Math.max(1, Math.floor(Number(raw?.shoutEvery?.min) || SHOUT_GAP_MIN));
  const max = Math.max(min, Math.floor(Number(raw?.shoutEvery?.max) || SHOUT_GAP_MAX));
  return {
    id,
    label: String(raw?.label || id).trim() || id,
    playlistName: String(raw?.playlistName || "").trim() || null,
    playlistId: String(raw?.playlistId || "").trim() || null,
    tracks,
    shouts,
    shoutEvery: { min, max },
    guestLock: raw?.guestLock !== false,
    clearQueue: raw?.clearQueue === true,
    mix: raw?.mix === "merge" ? "merge" : "leave",
    packDir,
  };
}

export function listOccasionPacks({ packsDir = OCCASION_PACKS_DIR } = {}) {
  if (!fs.existsSync(packsDir)) return [];
  const out = [];
  for (const name of fs.readdirSync(packsDir).sort()) {
    const packDir = path.join(packsDir, name);
    const file = path.join(packDir, "pack.json");
    if (!fs.existsSync(file)) continue;
    try {
      out.push(normalizeOccasionPack(readJson(file), packDir));
    } catch (err) {
      out.push({
        id: name,
        error: err.message || "Could not read occasion pack.",
      });
    }
  }
  return out;
}

export function readOccasionPack(packId, { packsDir = OCCASION_PACKS_DIR } = {}) {
  const id = normalizeOccasionPackId(packId);
  if (!id) throw new Error("Unknown occasion pack.");
  const packDir = path.join(packsDir, id);
  const file = path.join(packDir, "pack.json");
  if (!fs.existsSync(file)) throw new Error(`Occasion pack ${id} was not found.`);
  return normalizeOccasionPack(readJson(file), packDir);
}

export function occasionMediaPath(packId, file, { mediaDir = OCCASION_MEDIA_DIR } = {}) {
  const id = normalizeOccasionPackId(packId);
  if (!id || !OCCASION_SHOUT_FILE_RE.test(String(file || ""))) return null;
  const full = path.join(mediaDir, id, file);
  const resolved = path.resolve(full);
  const root = path.resolve(mediaDir);
  if (!resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

/**
 * Copy pack MP3s into the served media folder. Does not touch the live queue.
 */
export function installOccasionShoutMedia(
  pack,
  { mediaDir = OCCASION_MEDIA_DIR } = {}
) {
  const destDir = path.join(mediaDir, pack.id);
  fs.mkdirSync(destDir, { recursive: true });
  const copied = [];
  for (const shout of pack.shouts) {
    if (!shout.audioReady) {
      throw new Error(`Missing pre-built MP3 for ${pack.id} shout ${shout.id}.`);
    }
    const dest = path.join(destDir, shout.file);
    fs.copyFileSync(shout.audioPath, dest);
    copied.push(shout.file);
  }
  return { dir: destDir, files: copied };
}

export function occasionShoutPublicUrl(publicBaseUrl, packId, file) {
  const base = String(publicBaseUrl || "").replace(/\/$/, "");
  return `${base}/media/occasions/${packId}/${file}`;
}

export { isOccasionShoutUri };
