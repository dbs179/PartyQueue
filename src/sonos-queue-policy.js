// Pure Sonos queue / display helpers (no SOAP, no manager).
// Kept separate so sonos.js can stay a thin facade while these stay easy to test.

import { spotifyTrackId, mixPlaylistAndDiscovery } from "./sampler.js";
import { isTrackInPlaylistPool } from "./spotify.js";
import {
  bucketsForArtistSync,
  GENRE_BUCKETS,
} from "./genres.js";
import { dominantBucket } from "./genre-flow.js";
import {
  originOf,
  originSnapshot,
  originMetaForOccurrence,
} from "./queue-origin.js";
import { isBakedAnnounceUri } from "./dj-announce-bake.js";
import { isOccasionShoutUri } from "./occasion-shouts.js";

// Pure: pick the zone group that matches a target room name (coordinator or any
// member, case-insensitive). Returns null when no match; callers fall back.
/** One line for logs when a queue write is refused mid-regroup. */
export function formatZoneTopology(groups) {
  if (!Array.isArray(groups) || !groups.length) return "(no groups)";
  return groups
    .map((group) => {
      const coordinator = group?.coordinator?.name || "unknown";
      const names = Array.isArray(group?.members)
        ? group.members.map((member) => member?.name).filter(Boolean)
        : [];
      const others = names.filter((name) => name !== coordinator);
      return others.length ? `${coordinator} + ${others.join(", ")}` : coordinator;
    })
    .join(" | ");
}

export function pickGroupByTarget(groups, targetRoom) {
  if (!groups?.length) return null;
  if (!targetRoom) return groups[0];
  const t = targetRoom.toLowerCase();
  return (
    groups.find((g) => g.coordinator?.name?.toLowerCase() === t) ||
    groups.find((g) => g.members?.some((m) => m.name?.toLowerCase() === t)) ||
    null
  );
}

/**
 * Pure: which group the /api/groups payload should present as the target.
 *
 * Three cases, and the third is the one that used to lie:
 *
 *   - nothing chosen yet: default to the first group, the way the picker has
 *     always opened on a fresh install;
 *   - the chosen room is in this topology: that group, resolved to its
 *     coordinator, because selecting a member targets its group;
 *   - the chosen room is NOT in this topology: no group at all.
 *
 * That last case is a room we cannot see right now, not a room the host
 * changed. It happens when a topology read fails over to another speaker
 * mid-degradation. Falling through to the first group there reported a room
 * nobody selected: the picker highlighted the wrong group while playback still
 * went to the stored target, which reads exactly like the select being ignored.
 *
 * @param {Array<{ isTarget?: boolean, coordinator?: string, label?: string }>} groups
 * @param {string|null|undefined} targetRoom the stored setting
 */
export function resolveTargetGroup(groups, targetRoom) {
  const list = Array.isArray(groups) ? groups : [];
  const matched = list.find((g) => g.isTarget) || null;
  if (matched) return { group: matched, visible: true };
  if (!targetRoom) return { group: list[0] || null, visible: !!list.length };
  return { group: null, visible: false };
}

// Pure: given the current 1-based track pointer, the range of already-played
// tracks to remove (everything before the current song). Returns null when
// nothing precedes the current track. Exported for unit testing.
export function removeRangeFor(track) {
  const t = Number(track) || 0;
  if (t <= 1) return null;
  return { StartingIndex: 1, NumberOfTracks: t - 1 };
}

/**
 * Max already-played tracks to drop in one maintenance tick. A DJ seek that
 * lands near the end of a leftover queue must not wipe the whole night in one
 * SOAP call; leftover history drains across ticks instead.
 */
export const TRIM_PLAYED_MAX_PER_TICK = 8;

/**
 * Consecutive maintenance ticks an armed announce may hold trim off. At the
 * 45s tick this is a couple of minutes of played rows, which is cheap; letting
 * it run forever is not, because a busy party never has zero announces armed.
 */
export const TRIM_ARMED_SKIP_LIMIT = 3;

/**
 * Whether maintenance may strip tracks behind the playhead.
 * Skip when the DJ handoff owns the room, when an announce is armed but has not
 * reached the playhead yet, when GetQueue failed (empty length with a playhead
 * past 1), or when Track is ahead of the reported queue — those are the windows
 * that looked like a host Clear Queue.
 *
 * Trimming removes tracks from index 1, so every remaining index slides down.
 * An armed announce is still holding the absolute indices it was given when the
 * block was enqueued, so a trim in that window is what made the handoff seek
 * past its own DJ clip and strand guest requests behind the playhead.
 *
 * That skip is bounded by `djSkipStreak`, the number of consecutive ticks the
 * DJ has already held trim off for any reason. A busy party always has some
 * announce armed or playing, so an unbounded skip grows the Sonos queue for the
 * rest of the night. Past TRIM_ARMED_SKIP_LIMIT we trim anyway and rely on the
 * handoff's position shift and live clip lookup to stay on the right rows.
 *
 * @param {{
 *   track?: number,
 *   queueLength?: number,
 *   handoffActive?: boolean,
 *   handoffArmed?: boolean,
 *   djSkipStreak?: number,
 *   currentUri?: string,
 *   currentTitle?: string,
 *   playingFromQueue?: boolean,
 * }} [opts]
 * @returns {{
 *   action: "trim"|"skip",
 *   reason?: string,
 *   StartingIndex?: number,
 *   NumberOfTracks?: number,
 * }}
 */
export function trimPlayedDecision({
  track,
  queueLength,
  handoffActive = false,
  handoffArmed = false,
  djSkipStreak = 0,
  currentUri = "",
  currentTitle = "",
  playingFromQueue = true,
} = {}) {
  if (!playingFromQueue) return { action: "skip", reason: "not-queue" };
  if (handoffActive) return { action: "skip", reason: "dj-handoff" };
  if (handoffArmed && djSkipStreak < TRIM_ARMED_SKIP_LIMIT) {
    return { action: "skip", reason: "dj-announce-armed" };
  }
  if (isAnnounceQueuePad(currentUri, currentTitle)) {
    return { action: "skip", reason: "announce-pad" };
  }
  const t = Math.floor(Number(track) || 0);
  const n = Math.floor(Number(queueLength) || 0);
  if (t <= 1) return { action: "skip", reason: "nothing-behind" };
  if (n <= 0) return { action: "skip", reason: "queue-unread" };
  if (t > n) return { action: "skip", reason: "stale-pointer" };
  const want = t - 1;
  const capped = Math.min(want, TRIM_PLAYED_MAX_PER_TICK, Math.max(0, n - 1));
  if (capped < 1) return { action: "skip", reason: "nothing-behind" };
  return {
    action: "trim",
    StartingIndex: 1,
    NumberOfTracks: capped,
  };
}

/** True when Sonos PlayMode includes shuffle (order is not queue index order). */
export function isShufflePlayMode(mode) {
  return /SHUFFLE/.test(String(mode || ""));
}

/**
 * Strip shuffle from a Sonos PlayMode while preserving repeat.
 * PartyQueue inserts / Skip / DJ pads use absolute queue indices — Shuffle
 * breaks that contract.
 */
export function orderedPlayMode(mode) {
  switch (String(mode || "NORMAL")) {
    case "SHUFFLE":
      return "REPEAT_ALL";
    case "SHUFFLE_REPEAT_ONE":
      return "REPEAT_ONE";
    case "SHUFFLE_NOREPEAT":
      return "NORMAL";
    default:
      return isShufflePlayMode(mode) ? "NORMAL" : String(mode || "NORMAL");
  }
}

/** Arc / Beam HDMI or SPDIF. Reports PLAYING while the TV is the source. */
export function isHomeTheaterStream(uri) {
  return /^x-sonos-htastream:/i.test(String(uri || "").trim());
}

// Pure: decide whether adding a song should kick off playback.
//   "skip"  -> leave playback alone: the queue is already playing, a real
//              external source (radio/SiriusXM/line-in) is playing and we won't
//              hijack it, or the host deliberately paused.
//   "start" -> the system is idle/stopped, or the Arc is on TV audio, so resume
//              the queue in order. TV audio is not a chosen stream.
// Exported for unit testing.
export function autoStartDecision(state, opts = {}) {
  const currentUri = typeof opts === "string" ? opts : opts?.currentUri;
  const s = String(state || "").toUpperCase();
  // PLAYING here is the TV input, not the party. A paused TV stays paused:
  // that matches a deliberate pause and we do not resume over it.
  if (
    isHomeTheaterStream(currentUri) &&
    (s === "PLAYING" || s === "TRANSITIONING")
  ) {
    return "start";
  }
  if (s === "PLAYING") return "skip";
  if (s === "PAUSED_PLAYBACK" || s === "PAUSED") return "skip";
  if (s === "TRANSITIONING") return "skip";
  return "start";
}

/** True when Sonos is actively playing or transitioning (do not Pause). */
export function isTransportPlaying(state) {
  const s = String(state || "").toUpperCase();
  return s === "PLAYING" || s === "TRANSITIONING";
}

/**
 * After Clear / last-track Stop, Sonos often keeps the last song's DIDL on an
 * empty x-rincon-queue URI (NrTracks=0). That leftover must not stay on Now
 * Playing while the room is idle.
 */
export function shouldHideGhostNowPlaying({
  playingFromQueue = false,
  state = "",
  nrTracks = null,
  currentUri = "",
  forceIdle = false,
} = {}) {
  const n = Number(nrTracks);
  if (!Number.isFinite(n) || n > 0) return false;
  // Host Clear seeds idle immediately; leftover PLAYING+NrTracks=0 SOAP must
  // not restore the last title during that window.
  if (forceIdle) return true;
  if (isTransportPlaying(state)) return false;
  if (playingFromQueue) return true;
  // Wipe sometimes clears CurrentURI but leaves TrackMetaData on the last song.
  return !String(currentUri || "").trim();
}

/**
 * Empty-queue DJ hold / Play-from-shout is only safe when nothing is playing.
 * Set Request and mid-party adds must never Pause a song in progress.
 */
export function shoutPlaybackHoldDecision({
  queueWasEmpty = false,
  transportState = "",
  currentUri = "",
  djShoutReady = false,
} = {}) {
  // TV audio looks like PLAYING. Hold for the DJ the same way we would if the
  // room were stopped. Radio and line-in still count as already playing.
  if (isTransportPlaying(transportState) && !isHomeTheaterStream(currentUri)) {
    return { holdIdle: false, startPlayback: false, alreadyPlaying: true };
  }
  if (queueWasEmpty && djShoutReady) {
    return { holdIdle: true, startPlayback: true, alreadyPlaying: false };
  }
  return { holdIdle: false, startPlayback: false, alreadyPlaying: false };
}

// Pure: whether Random+DJ may wipe the Sonos queue before enqueueing a fresh
// set. Only safe when the queue is already empty (clear still runs Stop() to
// reset the playhead). Never clear when tracks are waiting — guest requests
// must survive Random. An older check also cleared on !isPlaying or
// !playingFromQueue, which deleted searched songs during DJ pause/transition
// windows. Exported for unit testing.
export function shouldClearQueueForRandomDj(status) {
  const total = Number(status?.total) || 0;
  if (total > 0) return false;
  const uri = String(status?.currentUri || "");
  const title = String(status?.currentTitle || "");
  // GetQueue said 0 but the playhead is still on a DJ/pad row — believe the
  // playhead. Clearing then wipes a live party (ramps + requests).
  if (isAnnounceQueuePad(uri, title)) return false;
  // Empty GetQueue + leftover music pointer is a ghost playhead. Stop/clear
  // is a no-op wipe and resets the pointer so a fresh set is not sitting
  // behind last night's song (American Pie / Home Team).
  return true;
}

/**
 * Pure: how Random+DJ should announce after tracks were appended.
 * - Empty / cleared queue + idle → fresh set at #1 and start playback.
 * - Queue already had tracks → set announce immediately before the new batch
 *   (session_refill), never at #1 (that would land ahead of guest requests).
 * - Idle with leftover queue → still before-batch; caller may resume Play
 *   without seeking to the announce.
 * Exported for unit testing.
 */
export function randomDjAnnouncePlan({
  djReady = false,
  added = 0,
  queueTotalBefore = 0,
  clearForDj = false,
  deferredStart = false,
  firstAppendPosition = 0,
} = {}) {
  if (!djReady || !(Number(added) > 0)) {
    return { action: "none" };
  }
  const fresh = !!clearForDj || (Number(queueTotalBefore) || 0) === 0;
  if (fresh) {
    if (!deferredStart) return { action: "none" };
    return {
      action: "fresh_set",
      queuePosition: 1,
      startPlayback: true,
      resumePlay: false,
    };
  }
  const pos = Math.max(
    1,
    Number(firstAppendPosition) || (Number(queueTotalBefore) || 0) + 1
  );
  return {
    action: "before_batch",
    queuePosition: pos,
    startPlayback: false,
    resumePlay: !!deferredStart,
  };
}

export function isDjVoiceUri(uri) {
  return (
    isBakedAnnounceUri(uri) ||
    isOccasionShoutUri(uri) ||
    /tts_proxy|\/media\/tts\//i.test(String(uri || ""))
  );
}

// Quiet pads around a DJ clip (pre-ramp + post-restore). Still /media/tts
// URLs; UI hides these from the queue and keeps DJ branding in Now Playing.
export function isDjSilenceUri(uri) {
  return /silence-ramp-\d+(?:\.\d+)?s\.mp3|silence-\d+(?:\.\d+)?s\.mp3|dj-silence/i.test(
    String(uri || "")
  );
}

export function isDjSilenceTrack(uri, title = "") {
  return (
    isDjSilenceUri(uri) ||
    /PartyQueue Silence Bridge|PartyQueue Volume Ramp/i.test(
      String(title || "")
    )
  );
}

/** DJ ramp silence + TTS clips sitting in the Sonos queue around announces. */
export function isAnnounceQueuePad(uri, title = "") {
  return (
    isDjSilenceUri(uri) ||
    isDjVoiceUri(uri) ||
    isOccasionShoutUri(uri) ||
    /PartyQueue Silence Bridge|PartyQueue Volume Ramp/i.test(String(title || ""))
  );
}

// Pure: 1-based queue position at which to insert a searched song so it lands
// at the bottom of the request block (after any waiting searched songs) and
// still ahead of filler (Random/Never-Ending/discoveries). If all upcoming
// music is already searched we return 0 (append). `searchedIds` is a Set of
// Spotify track IDs known to be guest requests. Exported for unit testing.
//
// Announce pads that sit immediately before filler stay glued to that filler
// batch (Random refill / fresh-set intros). Inserting between those pads and
// the songs they introduce made the DJ announce Random, then play a Set
// Request. Pads that introduce an existing request stay ahead of that request
// — we only pull back across pads that directly precede the filler boundary.
export function findInsertPosition(items, { currentTrack = 0, playingFromQueue = false, searchedIds }) {
  const list = Array.isArray(items) ? items : [];
  const set = searchedIds instanceof Set ? searchedIds : new Set(searchedIds || []);
  // Upcoming starts just after the current track when the queue is the live
  // source; otherwise consider the whole queue.
  const start = playingFromQueue && currentTrack >= 1 ? currentTrack : 0;

  let fillerIndex = -1;
  for (let i = start; i < list.length; i++) {
    const it = list[i];
    const uri = it.TrackUri ?? it.uri;
    const title = it.Title ?? it.title ?? "";
    if (isAnnounceQueuePad(uri, title)) continue;
    const id = spotifyTrackId(uri);
    // First non-searched music track = end of the request block / start of filler.
    if (!id || !set.has(id)) {
      fillerIndex = i;
      break;
    }
  }
  if (fillerIndex < 0) {
    return 0; // everything upcoming (music) is already searched -> append (FIFO)
  }

  // Keep a trailing announce block glued to filler: insert before those pads.
  let insertAt = fillerIndex;
  while (insertAt > start) {
    const prev = list[insertAt - 1];
    const uri = prev.TrackUri ?? prev.uri;
    const title = prev.Title ?? prev.title ?? "";
    if (!isAnnounceQueuePad(uri, title)) break;
    insertAt -= 1;
  }
  return insertAt + 1;
}

/**
 * Which upcoming announce pads a new insert may replace.
 * The contiguous pad run at the insert slot plus the run glued immediately
 * before it (this track's existing shout / dedication). Earlier request
 * shouts with music between them and the insert stay put — wiping those
 * caused empty DJ clips and songs landing in the wrong spot.
 * No beforePosition (startup reconcile) still returns every listed index.
 */
export function announcePadsToSupersede(indices, beforePosition) {
  const list = (Array.isArray(indices) ? indices : [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n >= 1);
  const before = Number(beforePosition) || 0;
  if (before < 1) return list;
  const indexSet = new Set(list);
  const atOrAfter = list.filter((i) => {
    if (i < before) return false;
    for (let j = before; j <= i; j++) {
      if (!indexSet.has(j)) return false;
    }
    return true;
  });
  // Dedication / re-shout inserts at the song. The original shout sits in
  // the three pads immediately ahead of that song — those must go too.
  const gluedBefore = [];
  for (let i = before - 1; i >= 1; i--) {
    if (!indexSet.has(i)) break;
    gluedBefore.push(i);
  }
  gluedBefore.reverse();
  return [...gluedBefore, ...atOrAfter];
}

/** Sonos may echo a clip URL escaped or with a different query; match loosely. */
export function clipUrlMatchesQueueUri(uri, clipUrl) {
  const want = String(clipUrl || "");
  const value = String(uri || "");
  if (!want || !value) return false;
  if (value === want) return true;
  const segment = want.split("/").pop() || "";
  if (segment && value.includes(segment)) return true;
  const fileName = segment.split("?")[0] || "";
  return !!fileName && value.includes(fileName);
}

/** True when a queue row is the same song or clip as `wantUri`. */
export function queueItemMatchesWantedUri(item, wantUri) {
  const itUri = item?.TrackUri ?? item?.uri ?? "";
  const want = String(wantUri || "").trim();
  if (!want || !itUri) return false;
  if (itUri === want) return true;
  const wantId = spotifyTrackId(want);
  if (wantId && spotifyTrackId(itUri) === wantId) return true;
  return clipUrlMatchesQueueUri(itUri, want);
}

/**
 * Contiguous upcoming announce-pad run that contains `clipUrl` (typically a
 * waiting refill TTS). Skips a block that is already playing so Skip / restore
 * can finish. Empty when the clip is gone or still on the playhead.
 */
export function announcePadsForClipUrl(
  items,
  clipUrl,
  { currentTrack = 0, playingFromQueue = false } = {}
) {
  const list = Array.isArray(items) ? items : [];
  if (!String(clipUrl || "").trim()) return [];
  const upcoming = findUpcomingAnnouncePadIndices(items, {
    currentTrack,
    playingFromQueue,
  });
  const upcomingSet = new Set(upcoming);
  let hit = 0;
  for (const pos of upcoming) {
    const item = list[pos - 1];
    if (clipUrlMatchesQueueUri(item?.TrackUri ?? item?.uri ?? "", clipUrl)) {
      hit = pos;
      break;
    }
  }
  if (!hit) return [];
  const run = [];
  for (let i = hit; upcomingSet.has(i); i--) run.push(i);
  run.reverse();
  for (let i = hit + 1; upcomingSet.has(i); i++) run.push(i);
  return run;
}

/**
 * Live 1-based queue index of an upcoming track. Prefer URI / Spotify id so a
 * shout stays glued to the request that triggered it; fall back to title+artist.
 * Duplicate copies pick the match nearest `expected` when provided.
 * `includeCurrent` also considers the now-playing row — the announce-ramp park
 * needs it because the request it belongs to may have already started.
 */
export function findUpcomingTrackPositionInItems(
  items,
  {
    name = "",
    artist = "",
    uri = null,
    expected = null,
    currentTrack = 0,
    currentUri = "",
    playingFromQueue = false,
    includeCurrent = false,
  } = {}
) {
  const list = Array.isArray(items) ? items : [];
  const track = Math.floor(Number(currentTrack) || 0);
  const playheadItem =
    playingFromQueue && track >= 1 && track <= list.length
      ? list[track - 1]
      : null;
  const playheadUri = String(currentUri || "").trim();
  const playheadMatches =
    !!playheadItem &&
    (!playheadUri ||
      queueItemMatchesWantedUri(playheadItem, playheadUri));
  // A leftover pointer (American Pie after Clear) can still report an
  // in-range Track number. Searching "after the playhead" then skips the
  // new request and the shout lands on filler.
  const playheadLive = !!playheadItem && (!playheadUri || playheadMatches);
  let start = 0;
  if (playheadLive) {
    start = includeCurrent ? track - 1 : track;
  }
  const wantUri = String(uri || "").trim();
  const wantId = spotifyTrackId(wantUri);
  const wantExpected = Number(expected);
  const nearest = (matches) => {
    if (!matches.length) return null;
    if (matches.length === 1 || !Number.isFinite(wantExpected)) return matches[0];
    return matches.reduce((best, p) =>
      Math.abs(p - wantExpected) < Math.abs(best - wantExpected) ? p : best
    );
  };

  if (wantUri || wantId) {
    const matches = [];
    for (let i = start; i < list.length; i++) {
      const itUri = list[i]?.TrackUri ?? list[i]?.uri ?? "";
      if (wantUri && itUri === wantUri) matches.push(i + 1);
      else if (wantId && spotifyTrackId(itUri) === wantId) matches.push(i + 1);
    }
    const hit = nearest(matches);
    if (hit != null) return hit;
  }

  const want = songMatchKey(name, artist);
  if (!want) return null;
  const matches = [];
  for (let i = start; i < list.length; i++) {
    const it = list[i];
    if (
      songMatchKey(it.Title ?? it.title, it.Artist ?? it.artist) === want
    ) {
      matches.push(i + 1);
    }
  }
  return nearest(matches);
}

// Pure: 1-based queue indices of unplayed DJ ramp/TTS pads (after the current
// track when playing from the queue). Insert replaces the pad run at the
// target slot plus any shout glued immediately before it. Exported for tests.
export function findUpcomingAnnouncePadIndices(
  items,
  { currentTrack = 0, playingFromQueue = false } = {}
) {
  const list = Array.isArray(items) ? items : [];
  let start = playingFromQueue && currentTrack >= 1 ? currentTrack : 0;
  // If an announce block is already playing, preserve every contiguous pad in
  // that active block. Supersede may remove later, wholly-unplayed blocks only.
  const currentIndex = Number(currentTrack) - 1;
  if (
    playingFromQueue &&
    currentIndex >= 0 &&
    currentIndex < list.length &&
    isAnnounceQueuePad(
      list[currentIndex].TrackUri ?? list[currentIndex].uri,
      list[currentIndex].Title ?? list[currentIndex].title ?? ""
    )
  ) {
    while (start < list.length) {
      const item = list[start];
      if (
        !isAnnounceQueuePad(
          item.TrackUri ?? item.uri,
          item.Title ?? item.title ?? ""
        )
      ) {
        break;
      }
      start += 1;
    }
  }
  const indices = [];
  for (let i = start; i < list.length; i++) {
    const it = list[i];
    const uri = it.TrackUri ?? it.uri;
    const title = it.Title ?? it.title ?? "";
    // Occasion shouts stay in the queue when a live guest shout supersedes
    // leftover TTS pads. They are still pads for skip and insert glue.
    if (isAnnounceQueuePad(uri, title) && !isOccasionShoutUri(uri)) {
      indices.push(i + 1);
    }
  }
  return indices;
}

// Pure: a loose "same song" key from title + primary artist. Spotify often has
// several track IDs for one song (album vs single vs remaster), so matching by
// ID alone misses dupes. Normalizing title+artist lets us treat them as one
// when deciding whether to promote an existing copy rather than add another.
// Returns "" when there isn't enough to match safely. Exported for testing.
export function songMatchKey(title, artist) {
  const norm = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/\(.*?\)|\[.*?\]/g, " ") // (feat. ...), [live]
      .replace(/\s[-\u2013]\s.*$/, " ") // " - Remastered 2011" / " - Live"
      .replace(/\bfeat\.?\b.*$/, " ") // trailing "feat ..."
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const t = norm(title);
  const a = norm(String(artist || "").split(",")[0]); // primary artist only
  return t && a ? `${t}|${a}` : "";
}

// Spread discovery songs through playlist picks (compat export name).
// Prefer mixPlaylistAndDiscovery for new call sites.
export function interleave(base, extra) {
  return mixPlaylistAndDiscovery(base, extra);
}

/**
 * Find the TTS clip that belongs with a silence pad in an announce block
 * (ramp → TTS → restore). Looks forward from a ramp, backward from restore.
 * @param {Array<{ TrackUri?: string, uri?: string, Title?: string, title?: string }>} items
 * @param {number} currentIndex 0-based index of the silence pad
 * @returns {string|null}
 */
export function findCompanionDjTtsUri(items, currentIndex) {
  const list = Array.isArray(items) ? items : [];
  const idx = Math.floor(Number(currentIndex));
  if (!Number.isFinite(idx) || idx < 0 || idx >= list.length) return null;

  const uriOf = (item) => item?.TrackUri ?? item?.uri ?? null;
  const titleOf = (item) => item?.Title ?? item?.title ?? "";
  const isTts = (item) => {
    const u = uriOf(item);
    return isDjVoiceUri(u) && !isDjSilenceTrack(u, titleOf(item));
  };
  const isPad = (item) => isDjSilenceTrack(uriOf(item), titleOf(item));

  for (let i = idx + 1; i < list.length; i++) {
    if (isPad(list[i])) continue;
    if (isTts(list[i])) return uriOf(list[i]);
    break;
  }
  for (let i = idx - 1; i >= 0; i--) {
    if (isPad(list[i])) continue;
    if (isTts(list[i])) return uriOf(list[i]);
    break;
  }
  return null;
}

const GENRE_LABEL_BY_ID = new Map(GENRE_BUCKETS.map((b) => [b.id, b.label]));

function emptyQueueGenreFields() {
  return {
    genreLane: null,
    genreLabel: null,
    genreLanes: [],
    genreLabels: [],
  };
}

function labelForGenreLane(lane) {
  if (!lane || lane === "other") return null;
  return GENRE_LABEL_BY_ID.get(lane) || String(lane);
}

/**
 * Genre pill fields for an Up Next row.
 * Prefers the enqueue set lane ("matched" genre), else the artist's dominant
 * cached bucket. One pill only — a second genre slot is reserved for
 * "From Playlists".
 */
export function queueTrackGenreFields(
  artist,
  meta,
  { djClip = false, bucketsFor = bucketsForArtistSync } = {}
) {
  if (djClip) return emptyQueueGenreFields();
  const source = meta?.source ?? null;
  if (
    source &&
    source !== "filler" &&
    source !== "discovered" &&
    source !== "mood" &&
    source !== "searched"
  ) {
    return emptyQueueGenreFields();
  }
  // Crowd special sets are reaction/request-flavored, not genre-laned.
  if (
    meta?.reactionSet === "loved" ||
    meta?.reactionSet === "hated" ||
    meta?.reactionSet === "requested"
  ) {
    return emptyQueueGenreFields();
  }

  const resolveBuckets =
    typeof bucketsFor === "function" ? bucketsFor : bucketsForArtistSync;

  // Keep the full mapped set until we prioritize the enqueue lane — slicing
  // first can drop the set lane when two Last.fm tags expand to 3 buckets
  // (e.g. Yellowcard: pop punk + punk rock → punk/pop/rock).
  let lanes = [
    ...new Set(
      (resolveBuckets(artist) || []).filter((b) => b && b !== "other")
    ),
  ];

  const setLane =
    typeof meta?.genreLane === "string" &&
    meta.genreLane &&
    meta.genreLane !== "other"
      ? meta.genreLane
      : null;

  // Legacy / untagged: keep a single pill from the set lane if we have one.
  if (!lanes.length && source !== "searched" && setLane) {
    lanes = [setLane];
  }
  if (!lanes.length) {
    const dom = dominantBucket(resolveBuckets(artist));
    if (dom && dom !== "other") lanes = [dom];
  }

  // Matched set-lane genre wins when the artist maps to it.
  if (setLane && lanes.includes(setLane)) {
    lanes = [setLane];
  } else {
    lanes = lanes.slice(0, 1);
  }

  const labels = lanes.map(labelForGenreLane).filter(Boolean);
  if (!labels.length) return emptyQueueGenreFields();
  return {
    genreLane: lanes[0] || null,
    genreLabel: labels[0] || null,
    genreLanes: lanes,
    genreLabels: labels,
  };
}

/**
 * True when the queued track came from (or also lives in) the host's playlists.
 * Random/filler is always playlist-sourced; requests consult the warmed pool.
 */
export function queueTrackFromPlaylist(id, meta) {
  const source = meta?.source ?? null;
  if (source === "filler") return true;
  if (source === "discovered" || source === "mood") return false;
  if (!id) return false;
  return isTrackInPlaylistPool(id);
}

/**
 * Guest-facing view of the upcoming queue. Silence pads are always hidden
 * (they stay in the Sonos queue for volume handoff). DJ TTS rows are kept so
 * people see the announce coming — except while the announce block itself is
 * playing: the block is ramp → TTS → restore (or ramp → lead TTS → punch TTS
 * → restore for banter) but should read as ONE DJ entry, so once any segment
 * is the current track the rest of that contiguous block is hidden too.
 * @param {Array<{ TrackUri?: string, Title?: string }>} items full Sonos queue
 * @param {number} offset 1-based index of the current track (0 = show all)
 * @returns {Array<{ t: object, absoluteIndex: number }>}
 */
export function visibleUpcomingQueueItems(items, offset) {
  const list = Array.isArray(items) ? items : [];
  const start = Number.isFinite(Number(offset)) && offset > 0 ? Math.floor(offset) : 0;
  const isDjItem = (t) =>
    isDjVoiceUri(t?.TrackUri) || isDjSilenceTrack(t?.TrackUri, t?.Title);
  const current = start >= 1 ? list[start - 1] : null;
  let inPlayingDjBlock = !!current && isDjItem(current);
  const upcoming = [];
  for (let i = start; i < list.length; i++) {
    const t = list[i];
    if (inPlayingDjBlock && isDjItem(t)) continue;
    inPlayingDjBlock = false;
    if (isDjSilenceTrack(t?.TrackUri, t?.Title)) continue;
    upcoming.push({ t, absoluteIndex: i + 1 });
  }
  return upcoming;
}

/**
 * First non-DJ music track after the current queue position, shaped for the
 * Now Playing genre header during announce/silence pads. Built from a raw
 * GetQueue result so silence-path NP can reuse the companion-URI fetch.
 *
 * @param {object[]} items
 * @param {number} trackNum 1-based Sonos Track index of the current item
 */
export function upcomingGenreHintFromQueueItems(items, trackNum) {
  const track = Math.floor(Number(trackNum) || 0);
  const offset = track >= 1 ? track : 0;
  const upcoming = visibleUpcomingQueueItems(items, offset);
  const rollup = originSnapshot();
  for (const { t } of upcoming) {
    const uri = t?.TrackUri ?? null;
    if (!uri) continue;
    // Up Next still lists the TTS clip; genre follows the song after the pad.
    if (isDjVoiceUri(uri) && !isDjSilenceTrack(uri, t?.Title)) continue;
    const title = t?.Title ?? "";
    const artist = t?.Artist ?? "";
    if (!title && !artist) continue;
    const id = spotifyTrackId(uri);
    const meta = id
      ? originMetaForOccurrence(id, 0) || rollup.get(id) || null
      : null;
    const source = meta?.source ?? (id ? originOf(id) : null);
    return {
      uri,
      title: title || null,
      artist: artist || null,
      origin: source,
      genreLane:
        source === "filler" ||
        source === "discovered" ||
        source === "mood"
          ? meta?.genreLane || null
          : null,
    };
  }
  return null;
}
