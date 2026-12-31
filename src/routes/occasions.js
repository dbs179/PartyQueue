// Host occasion packs: list, dry-run, install pre-built shout MP3s, and load
// the interleaved song + shout queue. Mix is left alone.

import { asyncHandler } from "../http/async-handler.js";
import { requireHost } from "../host-auth.js";
import { listOccasionPacks, readOccasionPack } from "../occasion-packs.js";
import { loadOccasionPack } from "../occasion-load.js";
import {
  listSpecialOccasions,
  setSpecialOccasion,
} from "../occasion-special.js";
import {
  readOccasionCursorRequest,
  writeOccasionCursorRequest,
} from "../occasion-cursor-request.js";
import { nudgePartySettingsStream } from "../party-settings-http.js";
import { savePickerSelection } from "../autofill.js";

function packSummary(pack) {
  if (pack.error) return { id: pack.id, error: pack.error };
  return {
    id: pack.id,
    label: pack.label,
    playlistName: pack.playlistName,
    playlistId: pack.playlistId,
    trackCount: pack.tracks.length,
    shoutCount: pack.shouts.length,
    shoutsReady: pack.shouts.every((s) => s.audioReady),
    guestLock: pack.guestLock,
    mix: pack.mix,
  };
}

/** @param {import('express').Express} app */
export function registerOccasionRoutes(app) {
  // Pool Special is on the public Vibe page, same as Mood / Genres / Playlists.
  app.get("/api/occasions/special", (_req, res) => {
    res.json(listSpecialOccasions());
  });

  app.post("/api/occasions/special", (req, res) => {
    try {
      const body = req.body ?? {};
      const state = setSpecialOccasion(
        "specialOccasion" in body ? body.specialOccasion : null
      );
      if (state.specialOccasion) savePickerSelection(undefined, undefined, null, null);
      nudgePartySettingsStream();
      res.json({ ok: true, ...state });
    } catch (err) {
      res.status(400).json({ error: err.message || "Could not save Special." });
    }
  });

  // Cursor on the party PC polls this flag. The Special page writes it.
  app.get("/api/occasions/special/request", (_req, res) => {
    res.json(readOccasionCursorRequest());
  });

  app.post("/api/occasions/special/request", (req, res) => {
    try {
      const body = req.body ?? {};
      const occasionId =
        "occasionId" in body ? body.occasionId : body.specialOccasion;
      const request = writeOccasionCursorRequest({
        occasionId,
        notes: body.notes,
      });
      const state = setSpecialOccasion(request.occasionId);
      savePickerSelection(undefined, undefined, null, null);
      nudgePartySettingsStream();
      res.json({ ok: true, request, ...state });
    } catch (err) {
      res.status(400).json({ error: err.message || "Could not send the Special request." });
    }
  });

  app.get("/api/occasions", requireHost, (_req, res) => {
    res.json({ packs: listOccasionPacks().map(packSummary) });
  });

  app.get("/api/occasions/:id", requireHost, (req, res) => {
    try {
      const pack = readOccasionPack(req.params.id);
      res.json({
        ...packSummary(pack),
        shouts: pack.shouts.map((s) => ({
          id: s.id,
          text: s.text,
          file: s.file,
          audioReady: s.audioReady,
        })),
        tracks: pack.tracks,
      });
    } catch (err) {
      res.status(404).json({ error: err.message || "Occasion pack not found." });
    }
  });

  app.post(
    "/api/occasions/:id/load",
    requireHost,
    asyncHandler(async (req, res) => {
      try {
        const result = await loadOccasionPack(req.params.id, {
          dryRun: !!req.body?.dryRun,
          refreshPlaylists: !!req.body?.refreshPlaylists,
        });
        res.json(result);
      } catch (err) {
        console.error("[occasions]", err.message);
        res.status(400).json({ error: err.message || "Could not load occasion pack." });
      }
    })
  );
}
