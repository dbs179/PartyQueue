// Occasion shout clips are pre-built MP3s served from /media/occasions.
// They are DJ rows for display and skip, but they are not live TTS pads:
// guest-request announces must not strip them, and volume handoff ignores them.

export const OCCASION_SHOUT_FILE_RE =
  /^occasion-[a-z0-9]+(?:-[a-z0-9]+)*-\d{2}\.mp3$/i;

export const OCCASION_PACK_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * True when this URI is a pre-built occasion shout.
 * Matches the media path or the filename marker so a rewritten Sonos URI
 * still counts.
 * @param {string|null|undefined} uri
 */
export function isOccasionShoutUri(uri) {
  const value = String(uri || "");
  if (!value) return false;
  if (/\/media\/occasions\//i.test(value)) return true;
  const file = value.split("?")[0].split("/").pop() || "";
  return OCCASION_SHOUT_FILE_RE.test(file);
}

/**
 * @param {string|null|undefined} packId
 * @returns {string|null}
 */
export function normalizeOccasionPackId(packId) {
  const id = String(packId || "")
    .trim()
    .toLowerCase();
  return OCCASION_PACK_ID_RE.test(id) ? id : null;
}

/**
 * @param {string} packId
 * @param {number} index 1-based shout number
 */
export function occasionShoutFileName(packId, index) {
  const id = normalizeOccasionPackId(packId);
  const n = Math.floor(Number(index) || 0);
  if (!id || n < 1 || n > 99) {
    throw new Error("Occasion shout file needs a pack id and a 1-based index.");
  }
  return `occasion-${id}-${String(n).padStart(2, "0")}.mp3`;
}
