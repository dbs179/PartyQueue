// Flag for Cursor on the party PC: occasion + free-form notes from the Special page.
// Lives in data/ so the Unraid share and Docker volume both keep it.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./atomic-write.js";
import { readOccasionPack } from "./occasion-packs.js";
import { normalizeSpecialOccasion } from "./occasion-special.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const OCCASION_CURSOR_REQUEST_FILE =
  process.env.PARTYQUEUE_OCCASION_REQUEST_FILE ||
  path.join(__dirname, "..", "data", "occasion-cursor-request.json");

const NOTES_MAX = 2000;

function emptyRequest() {
  return {
    status: "idle",
    id: null,
    occasionId: null,
    label: null,
    playlistName: null,
    notes: "",
    requestedAt: null,
  };
}

export function readOccasionCursorRequest() {
  try {
    const raw = JSON.parse(fs.readFileSync(OCCASION_CURSOR_REQUEST_FILE, "utf8"));
    if (!raw || typeof raw !== "object") return emptyRequest();
    return {
      status: raw.status === "pending" ? "pending" : "idle",
      id: typeof raw.id === "string" && raw.id ? raw.id : null,
      occasionId: normalizeSpecialOccasion(raw.occasionId),
      label: typeof raw.label === "string" ? raw.label : null,
      playlistName: typeof raw.playlistName === "string" ? raw.playlistName : null,
      notes: typeof raw.notes === "string" ? raw.notes : "",
      requestedAt: typeof raw.requestedAt === "string" ? raw.requestedAt : null,
    };
  } catch {
    return emptyRequest();
  }
}

/**
 * @param {{ occasionId?: unknown, notes?: unknown }} input
 */
export function writeOccasionCursorRequest(input = {}) {
  const occasionId = normalizeSpecialOccasion(input.occasionId);
  if (!occasionId) throw new Error("Pick a special occasion first.");
  const notes = String(input.notes ?? "").trim();
  if (notes.length > NOTES_MAX) {
    throw new Error(`Notes must be ${NOTES_MAX} characters or fewer.`);
  }
  const pack = readOccasionPack(occasionId);
  const request = {
    status: "pending",
    id: `${Date.now()}-${occasionId}`,
    occasionId,
    label: pack.label,
    playlistName: pack.playlistName,
    notes,
    requestedAt: new Date().toISOString(),
  };
  writeFileAtomic(
    OCCASION_CURSOR_REQUEST_FILE,
    JSON.stringify(request, null, 2)
  );
  return request;
}
