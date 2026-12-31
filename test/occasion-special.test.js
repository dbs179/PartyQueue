import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pq-occasion-special-"));
process.env.PARTYQUEUE_SETTINGS_FILE = path.join(tmpRoot, "settings.json");
process.env.PARTYQUEUE_OCCASION_PACKS_DIR = path.join(tmpRoot, "packs");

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
      tracks: [
        {
          uri: "spotify:track:aaaaaaaaaaaaaaaaaaaaaa",
          name: `${label} song`,
          artist: "Artist",
        },
      ],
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

let settings;
let special;
let autofill;

before(async () => {
  settings = await import("../src/settings.js");
  settings.bustSettingsCache();
  special = await import("../src/occasion-special.js");
  autofill = await import("../src/autofill.js");
});

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.PARTYQUEUE_SETTINGS_FILE;
  delete process.env.PARTYQUEUE_OCCASION_PACKS_DIR;
  settings?.bustSettingsCache();
});

beforeEach(() => {
  if (fs.existsSync(process.env.PARTYQUEUE_SETTINGS_FILE)) {
    fs.unlinkSync(process.env.PARTYQUEUE_SETTINGS_FILE);
  }
  settings.bustSettingsCache();
  autofill.savePickerSelection(undefined, undefined, null, null);
  special.clearSpecialOccasion();
});

test("Special lists the three occasions and starts off", () => {
  const state = special.listSpecialOccasions();
  assert.equal(state.specialOccasion, null);
  assert.deepEqual(
    state.packs.map((p) => p.id),
    ["christmas", "owen-bday", "nye"]
  );
  assert.equal(state.packs.every((p) => p.selected === false), true);
});

test("Special keeps only one occasion selected", () => {
  special.setSpecialOccasion("christmas");
  const next = special.setSpecialOccasion("nye");
  assert.equal(next.specialOccasion, "nye");
  assert.equal(next.label, "New Years");
  assert.deepEqual(
    next.packs.filter((p) => p.selected).map((p) => p.id),
    ["nye"]
  );
});

test("tapping the selected occasion again turns Special off", () => {
  special.setSpecialOccasion("owen-bday");
  const off = special.setSpecialOccasion(null);
  assert.equal(off.specialOccasion, null);
  assert.equal(special.readSpecialOccasion(), null);
});

test("turning Special on clears Mood and holiday", () => {
  autofill.savePickerSelection(undefined, undefined, "80s", "christmas");
  special.setSpecialOccasion("christmas");
  const saved = settings.loadSettings();
  assert.equal(saved.specialOccasion, "christmas");
  assert.equal(saved.mood, null);
  assert.equal(saved.holidayId, null);
});

test("picking a Mood turns Special off", () => {
  special.setSpecialOccasion("nye");
  autofill.savePickerSelection(undefined, undefined, "party", null);
  assert.equal(special.readSpecialOccasion(), null);
});

test("unknown Special ids are rejected", () => {
  assert.throws(() => special.setSpecialOccasion("halloween"), /Unknown special occasion/);
});

test("Special tracks come from the selected occasion pack", async () => {
  special.setSpecialOccasion("christmas");
  const pool = await special.specialOccasionTracks();
  assert.equal(pool.id, "christmas");
  assert.equal(pool.tracks.length, 1);
  assert.equal(pool.tracks[0].name, "Christmas song");
});
