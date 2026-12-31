import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildOccasionQueuePlan,
  shoutAfterSongCounts,
} from "../src/occasion-plan.js";
import { isOccasionShoutUri, occasionShoutFileName } from "../src/occasion-shouts.js";
import {
  isAnnounceQueuePad,
  isDjVoiceUri,
  findInsertPosition,
  findUpcomingAnnouncePadIndices,
} from "../src/sonos-queue-policy.js";
import { findUpcomingAnnounceHandoffPlan } from "../src/skip-announce-policy.js";
import { shouldStripOrphanAnnouncePads } from "../src/startup-reconcile.js";

test("shout gaps stay between 7 and 12 and never land after the last song", () => {
  const slots = shoutAfterSongCounts(40, { seed: "nye" });
  assert.ok(slots.length >= 2);
  let prev = 0;
  for (const slot of slots) {
    const gap = slot - prev;
    assert.ok(gap >= 7 && gap <= 12, `gap ${gap} at song ${slot}`);
    assert.ok(slot < 40);
    prev = slot;
  }
  assert.deepEqual(shoutAfterSongCounts(40, { seed: "nye" }), slots);
});

test("occasion plan keeps song order and inserts prebuilt shout files", () => {
  const tracks = Array.from({ length: 20 }, (_, i) => ({
    uri: `spotify:track:${String(i + 1).padStart(22, "0")}`,
    name: `Song ${i + 1}`,
    artist: "Artist",
  }));
  const plan = buildOccasionQueuePlan({
    id: "nye",
    tracks,
    shouts: [
      { text: "One", file: "occasion-nye-01.mp3" },
      { text: "Two", file: "occasion-nye-02.mp3" },
    ],
  });
  const songs = plan.rows.filter((r) => r.kind === "song");
  assert.deepEqual(
    songs.map((s) => s.name),
    tracks.map((t) => t.name)
  );
  assert.equal(plan.shoutCount, plan.shoutAfter.length);
  for (const row of plan.rows.filter((r) => r.kind === "shout")) {
    assert.match(row.file, /^occasion-nye-0[12]\.mp3$/);
    assert.ok(row.text);
  }
});

test("occasion shout URIs count as DJ rows and survive live pad cleanup", () => {
  const shout = "http://pq.local:8088/media/occasions/nye/occasion-nye-01.mp3";
  const song = "spotify:track:1111111111111111111111";
  const baked = "http://pq.local:8088/media/tts/dj-announce-0123456789abcdef.mp3";

  assert.equal(isOccasionShoutUri(shout), true);
  assert.equal(isDjVoiceUri(shout), true);
  assert.equal(isAnnounceQueuePad(shout), true);
  assert.equal(occasionShoutFileName("nye", 1), "occasion-nye-01.mp3");

  const items = [
    { TrackUri: song, Title: "Playing" },
    { TrackUri: shout, Title: "DJ Holy Roller" },
    { TrackUri: "spotify:track:2222222222222222222222", Title: "Next" },
    { TrackUri: baked, Title: "DJ Holy Roller" },
    { TrackUri: "spotify:track:3333333333333333333333", Title: "Later" },
  ];
  assert.deepEqual(
    findUpcomingAnnouncePadIndices(items, { currentTrack: 1, playingFromQueue: true }),
    [4]
  );
  assert.equal(shouldStripOrphanAnnouncePads(items, 1, true), false);
  const plan = findUpcomingAnnounceHandoffPlan(items, 1);
  assert.equal(plan?.ttsUri, baked);
});

test("guest inserts stay ahead of an occasion shout glued to filler", () => {
  const shout = "http://pq.local:8088/media/occasions/nye/occasion-nye-01.mp3";
  const items = [
    { TrackUri: "spotify:track:aaaaaaaaaaaaaaaaaaaaaa" },
    { TrackUri: shout },
    { TrackUri: "spotify:track:bbbbbbbbbbbbbbbbbbbbbb" },
  ];
  const pos = findInsertPosition(items, {
    currentTrack: 1,
    playingFromQueue: true,
    searchedIds: new Set(["aaaaaaaaaaaaaaaaaaaaaa"]),
  });
  assert.equal(pos, 2);
});
