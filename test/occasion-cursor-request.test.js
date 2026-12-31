import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pq-occasion-cursor-"));
process.env.PARTYQUEUE_SETTINGS_FILE = path.join(tmpRoot, "settings.json");
process.env.PARTYQUEUE_OCCASION_PACKS_DIR = path.join(tmpRoot, "packs");
process.env.PARTYQUEUE_OCCASION_REQUEST_FILE = path.join(
  tmpRoot,
  "occasion-cursor-request.json"
);

function writePack(id, label, playlistName) {
  const packDir = path.join(tmpRoot, "packs", id);
  fs.mkdirSync(path.join(packDir, "shouts"), { recursive: true });
  fs.writeFileSync(
    path.join(packDir, "pack.json"),
    JSON.stringify({
      id,
      label,
      playlistName,
      guestLock: true,
      tracks: [],
      shouts: [{ text: `${label} shout.`, file: `occasion-${id}-01.mp3` }],
    })
  );
  fs.writeFileSync(
    path.join(packDir, "shouts", `occasion-${id}-01.mp3`),
    "ID3fake"
  );
}

writePack("christmas", "Christmas", "Christmas");
writePack("owen-bday", "Owen's Birthday", "Owen Bday");
writePack("nye", "New Years", "New Years");

let requestStore;

before(async () => {
  requestStore = await import("../src/occasion-cursor-request.js");
});

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.PARTYQUEUE_SETTINGS_FILE;
  delete process.env.PARTYQUEUE_OCCASION_PACKS_DIR;
  delete process.env.PARTYQUEUE_OCCASION_REQUEST_FILE;
});

beforeEach(() => {
  fs.rmSync(process.env.PARTYQUEUE_OCCASION_REQUEST_FILE, { force: true });
});

test("cursor request starts idle", () => {
  const flag = requestStore.readOccasionCursorRequest();
  assert.equal(flag.status, "idle");
  assert.equal(flag.occasionId, null);
});

test("cursor request stores the occasion and free-form notes", () => {
  const flag = requestStore.writeOccasionCursorRequest({
    occasionId: "nye",
    notes: "  Keep it loud after 11.  ",
  });
  assert.equal(flag.status, "pending");
  assert.equal(flag.occasionId, "nye");
  assert.equal(flag.label, "New Years");
  assert.equal(flag.playlistName, "New Years");
  assert.equal(flag.notes, "Keep it loud after 11.");
  assert.equal(requestStore.readOccasionCursorRequest().id, flag.id);
});

test("cursor request needs a known occasion", () => {
  assert.throws(
    () => requestStore.writeOccasionCursorRequest({ occasionId: "halloween" }),
    /Pick a special occasion first/
  );
});
