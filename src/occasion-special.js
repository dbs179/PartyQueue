// Pool "Special" selection: one occasion at a time. When it is on, Random and
// Never-Ending draw from that occasion playlist and Mood is ignored.

import { loadSettings, saveSettings } from "./settings.js";
import { listOccasionPacks, readOccasionPack } from "./occasion-packs.js";
import { resolvePackTracks } from "./occasion-tracks.js";
import { normalizeOccasionPackId } from "./occasion-shouts.js";

export const SPECIAL_OCCASION_IDS = ["christmas", "owen-bday", "nye"];
const SPECIAL_ID_SET = new Set(SPECIAL_OCCASION_IDS);

export function normalizeSpecialOccasion(id) {
  const clean = normalizeOccasionPackId(id);
  return clean && SPECIAL_ID_SET.has(clean) ? clean : null;
}

export function readSpecialOccasion() {
  return normalizeSpecialOccasion(loadSettings().specialOccasion);
}

export function listSpecialOccasions() {
  const selected = readSpecialOccasion();
  const packs = [];
  for (const id of SPECIAL_OCCASION_IDS) {
    try {
      const pack = readOccasionPack(id);
      packs.push({
        id: pack.id,
        label: pack.label,
        playlistName: pack.playlistName,
        shoutCount: pack.shouts.length,
        selected: pack.id === selected,
      });
    } catch (err) {
      packs.push({
        id,
        label: id,
        error: err.message || "Occasion pack missing.",
        selected: false,
      });
    }
  }
  const active = packs.find((p) => p.id === selected) || null;
  return {
    specialOccasion: selected,
    label: active?.label || null,
    packs,
  };
}

/**
 * @param {unknown} id null/empty clears Special
 */
export function setSpecialOccasion(id) {
  const next = id == null || id === "" ? null : normalizeSpecialOccasion(id);
  if (id != null && id !== "" && !next) {
    throw new Error("Unknown special occasion.");
  }
  if (next) readOccasionPack(next);
  const current = loadSettings();
  saveSettings({
    ...current,
    specialOccasion: next,
    // Special overrides Mood / holiday while it is on.
    ...(next
      ? { mood: null, holidayId: null, holidayMode: false }
      : {}),
  });
  return listSpecialOccasions();
}

export function clearSpecialOccasion() {
  if (!readSpecialOccasion()) return listSpecialOccasions();
  return setSpecialOccasion(null);
}

/**
 * Tracks for the active Special occasion, or null when Special is off.
 * @param {{ refresh?: boolean }} [opts]
 */
export async function specialOccasionTracks(opts = {}) {
  const id = readSpecialOccasion();
  if (!id) return null;
  const pack = readOccasionPack(id);
  const tracks = await resolvePackTracks(pack, { refresh: !!opts.refresh });
  if (!tracks.length) {
    throw new Error(`Special occasion ${pack.label} has no songs.`);
  }
  return {
    id: pack.id,
    label: pack.label,
    tracks: tracks.map((t) => ({
      uri: t.uri,
      name: t.name || "",
      artist: t.artist || "",
      explicit: !!t.explicit,
    })),
  };
}

export function specialOccasionLabel(id = readSpecialOccasion()) {
  if (!id) return null;
  try {
    return readOccasionPack(id).label;
  } catch {
    return id;
  }
}

// Keep listOccasionPacks referenced for tests that stub the packs dir.
export { listOccasionPacks };
