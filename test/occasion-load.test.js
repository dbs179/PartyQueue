import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pq-occasion-load-"));
process.env.PARTYQUEUE_OCCASION_PACKS_DIR = path.join(tmpRoot, "packs");
process.env.PARTYQUEUE_OCCASION_MEDIA_DIR = path.join(tmpRoot, "media");
process.env.PARTYQUEUE_SETTINGS_FILE = path.join(tmpRoot, "settings.json");
process.env.PARTYQUEUE_GUESTS_FILE = path.join(tmpRoot, "guests.json");
process.env.PARTYQUEUE_DJ_MEMORY_FILE = path.join(tmpRoot, "dj-memory.json");

const packDir = path.join(tmpRoot, "packs", "nye");
fs.mkdirSync(path.join(packDir, "shouts"), { recursive: true });
fs.writeFileSync(
  path.join(packDir, "pack.json"),
  JSON.stringify({
    id: "nye",
    label: "New Years",
    guestLock: true,
    tracks: Array.from({ length: 16 }, (_, i) => ({
      uri: `spotify:track:${String(i + 1).padStart(22, "a")}`,
      name: `Song ${i + 1}`,
      artist: "Artist",
    })),
    shouts: [
      { text: "Last night of the year.", file: "occasion-nye-01.mp3" },
      { text: "Stay loud until midnight.", file: "occasion-nye-02.mp3" },
    ],
  })
);
fs.writeFileSync(path.join(packDir, "shouts", "occasion-nye-01.mp3"), "ID3fake-one");
fs.writeFileSync(path.join(packDir, "shouts", "occasion-nye-02.mp3"), "ID3fake-two");

const { loadOccasionPack } = await import("../src/occasion-load.js");
const { occasionMediaPath } = await import("../src/occasion-packs.js");

test("dry-run plans shouts without touching the queue", async () => {
  const queued = [];
  const result = await loadOccasionPack("nye", {
    dryRun: true,
    ops: {
      enqueueSong: async (uri) => queued.push(uri),
      enqueueShout: async (url) => queued.push(url),
    },
  });
  assert.equal(result.dryRun, true);
  assert.equal(queued.length, 0);
  assert.equal(result.plan.songCount, 16);
  assert.ok(result.plan.shoutCount >= 1);
});

test("load installs MP3s, pauses requests, and appends songs with shouts", async () => {
  const songs = [];
  const shouts = [];
  let paused = null;
  const result = await loadOccasionPack("nye", {
    ops: {
      publicBaseUrl: "http://pq.local:8080",
      setRequestsPaused: (on) => {
        paused = on;
      },
      rememberScript: () => {},
      enqueueSong: async (uri) => songs.push(uri),
      enqueueShout: async (url) => shouts.push(url),
    },
  });
  assert.equal(result.ok, true);
  assert.equal(paused, true);
  assert.equal(songs.length, 16);
  assert.equal(shouts.length, result.shouts);
  assert.ok(shouts[0].includes("/media/occasions/nye/occasion-nye-"));
  const installed = occasionMediaPath("nye", "occasion-nye-01.mp3", {
    mediaDir: process.env.PARTYQUEUE_OCCASION_MEDIA_DIR,
  });
  assert.equal(fs.readFileSync(installed, "utf8"), "ID3fake-one");
});
