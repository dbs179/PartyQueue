// Build the interleaved occasion queue: songs in pack order, with a pre-built
// shout after every 7–12 songs. The same pack id always yields the same gaps.

import { occasionShoutFileName } from "./occasion-shouts.js";

export const SHOUT_GAP_MIN = 7;
export const SHOUT_GAP_MAX = 12;

/**
 * Mulberry32 — tiny seeded PRNG so a pack's shout slots stay stable.
 * @param {number} seed
 */
export function occasionRng(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/** @param {string} text */
export function hashOccasionSeed(text) {
  let h = 2166136261;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Song counts after which a shout is inserted. No shout after the last song.
 * Gaps are inclusive  min..max. A leftover shorter than min gets no extra shout.
 *
 * @param {number} songCount
 * @param {{ min?: number, max?: number, seed?: string|number }} [opts]
 * @returns {number[]}
 */
export function shoutAfterSongCounts(songCount, opts = {}) {
  const total = Math.max(0, Math.floor(Number(songCount) || 0));
  const min = Math.max(1, Math.floor(Number(opts.min) || SHOUT_GAP_MIN));
  const max = Math.max(min, Math.floor(Number(opts.max) || SHOUT_GAP_MAX));
  const rand =
    typeof opts.seed === "number"
      ? occasionRng(opts.seed)
      : occasionRng(hashOccasionSeed(opts.seed || "occasion"));
  const slots = [];
  let played = 0;
  while (played < total) {
    const gap = min + Math.floor(rand() * (max - min + 1));
    played += gap;
    if (played >= total) break;
    slots.push(played);
  }
  return slots;
}

/**
 * @param {{
 *   packId: string,
 *   tracks: Array<{ uri: string, name?: string, artist?: string }>,
 *   shouts: Array<{ text: string, file?: string }>,
 *   shoutEvery?: { min?: number, max?: number },
 * }} pack
 */
export function buildOccasionQueuePlan(pack) {
  const packId = String(pack?.packId || pack?.id || "");
  const tracks = Array.isArray(pack?.tracks) ? pack.tracks : [];
  const shouts = Array.isArray(pack?.shouts) ? pack.shouts : [];
  const slots = shoutAfterSongCounts(tracks.length, {
    min: pack?.shoutEvery?.min,
    max: pack?.shoutEvery?.max,
    seed: packId,
  });
  const slotSet = new Set(slots);
  const rows = [];
  let shoutIndex = 0;
  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i];
    rows.push({
      kind: "song",
      uri: track.uri,
      name: track.name || "",
      artist: track.artist || "",
    });
    const songNumber = i + 1;
    if (!slotSet.has(songNumber) || !shouts.length) continue;
    const shout = shouts[shoutIndex % shouts.length];
    shoutIndex += 1;
    const file = shout.file || occasionShoutFileName(packId, ((shoutIndex - 1) % shouts.length) + 1);
    rows.push({
      kind: "shout",
      file,
      text: String(shout.text || "").trim(),
      shoutNumber: shoutIndex,
    });
  }
  return {
    packId,
    songCount: tracks.length,
    shoutCount: rows.filter((r) => r.kind === "shout").length,
    shoutAfter: slots,
    rows,
  };
}
