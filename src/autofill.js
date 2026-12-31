// "Never-Ending Queue" monitor.
//
// When enabled, a single server-side loop watches the group's queue and tops it
// up with random songs before it runs dry. Running this server-side (rather than
// in the browser) means it works with no tab open and can't double-fire from
// multiple phones.
//
// Load is kept gentle on purpose: there is exactly one self-scheduling timer
// (never overlapping), each tick does one lean status read, and the interval
// adapts to how many songs are left, so we only check often as the queue nears
// empty and back off to once a minute when there's plenty queued.

import {
  getQueueStatus,
  addRandomFromPlaylists,
  clearQueue,
} from "./sonos.js";
import {
  loadSettings,
  saveSettings,
  getDiscoverySettings,
  getContentSettings,
  getRandomnessSettings,
  getRotationSettings,
  NEVER_ENDING_DEFAULT,
} from "./settings.js";
import {
  scheduleRefillAnnounce,
  checkPendingAnnounce,
  clearPendingAnnounce,
} from "./dj-voice.js";
import { clearRefillAnnounceGuard } from "./refill-announce-guard.js";
import { clearPendingAdds, whenPendingAddsDurable } from "./pending-adds.js";
import { cancelActiveDjVolumeHandoff } from "./dj-volume-handoff.js";
import {
  preemptQueueWork,
  queueWorkGeneration,
  queueWorkWasPreempted,
} from "./queue-preempt.js";
import { normalizeMood, moodPack, moodLabel } from "./moods.js";
import { holidayPack, selectableHolidayId } from "./holidays.js";
import { clearSpecialOccasion, readSpecialOccasion } from "./occasion-special.js";
import {
  presetGenres,
  presetIdForGenres,
  MOOD_PRESET_LABELS,
} from "./genre-presets.js";
import { eligiblePoolSize } from "./genres.js";
import {
  isAnnounceRampParkActive,
  onAnnounceRampParkEnd,
} from "./announce-ramp-park.js";

// Top up when this many (or fewer) songs remain AFTER the current one. Keeping
// it at 1 means we refill while a song is still queued, so playback never gaps.
const REFILL_THRESHOLD = 1;

// Adaptive check intervals (ms), chosen to minimize network/Sonos chatter.
// Most songs run ~3 min, so a deep queue barely needs watching: ~10 songs is
// over half an hour of music. We only tighten the cadence as the queue nears
// empty, and at 2 songs left we check every 30s so we reliably catch the
// next-to-last song starting and refill before playback can run dry.
const VERY_FAR_MS = 30 * 60_000; // 6+ songs left -> every 30 min
const FAR_MS = 20 * 60_000; // 5 songs left -> every 20 min
const MID_MS = 5 * 60_000; // 3-4 songs left -> every 5 min
const NEAR_MS = 30_000; // 2 left -> every 30s
// Hosts who mash Next can drain the last 1–2 songs faster than NEAR_MS;
// check often once we're on the final upcoming track.
const CRITICAL_MS = 5_000; // 0–1 left -> every 5s
const IDLE_MS = 60_000; // queue not the active source / not playing
const IDLE_MAX_MS = 5 * 60_000; // decayed ceiling for long-stopped deep queues
const AFTER_FILL_MS = 8_000; // brief cool-down after a refill
const ERROR_MS = 30_000; // back off after a failed check
const START_DELAY_MS = 10_000; // wait after boot (pool may still be warming)
const NUDGE_MS = 1_000; // skip/next asked us to re-check soon

// Safety clamp: the bands above can be longer than the music actually left in a
// smallish queue (e.g. 6 songs is ~18 min but the band is 30 min), which would
// let a fresh/low queue drain to silence before the next scan. So we also cap
// the wait at roughly half the estimated remaining playtime. Deep queues keep
// their long, low-load intervals; only the 5-9 song range gets tightened.
const SONG_MS = 3 * 60_000; // assumed average song length
const SAFETY = 0.5; // re-check by ~the halfway point of the music left

let enabled = false;
let playlistIds = null;
let genres = null;
let mood = null; // era Mood id ("80s", ...) or null = off
let holidayId = null; // Mood holiday chip; mutually exclusive with `mood`
// Playlist ids checked only because the current holiday chip is on.
// null = this install has never recorded an overlay (client may still apply one).
let holidayAutoPlaylistIds = null;
let timer = null;
let filling = false;
let stopping = false;
let activeTick = null;
let queueClearPauseCount = 0;
let idleStreak = 0; // consecutive not-playing ticks, drives the idle decay
let errorStreak = 0;

function clearTimer() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

// A parked shout freezes refills so the ramp → DJ → request block cannot be
// split. Nothing else would re-arm the timer chain afterward, so the park
// tells us the moment it lifts.
onAnnounceRampParkEnd(() => {
  if (!enabled || stopping || queueClearPauseCount > 0) return;
  idleStreak = 0;
  schedule(NUDGE_MS);
});

function schedule(ms) {
  clearTimer();
  if (!enabled || stopping || queueClearPauseCount > 0 || isAnnounceRampParkActive()) return;
  timer = setTimeout(() => {
    timer = null;
    const running = tick();
    activeTick = running;
    void running.finally(() => {
      if (activeTick === running) activeTick = null;
    });
  }, ms);
}

// The configured interval for a given number of upcoming songs.
function bandDelay(u) {
  if (u <= 1) return CRITICAL_MS; // last song / empty-upcoming — keep up with skips
  if (u <= 2) return NEAR_MS; // 30s
  if (u <= 4) return MID_MS; // 5 min
  if (u === 5) return FAR_MS; // 20 min
  return VERY_FAR_MS; // 6+ -> 30 min
}

/**
 * Pure: whether Never-Ending should top up now.
 * Only while music is actively playing from the queue and running low.
 * Never seeds an empty queue (fresh boot / Clear) — Sonos can still report
 * playingFromQueue after Clear with total=0, which used to revive the night.
 * Guests start with a request or Random; Never-Ending keeps it going mid-set.
 */
export function shouldAutofillRefill(
  status,
  threshold = REFILL_THRESHOLD
) {
  if (!status?.playingFromQueue || !status?.isPlaying) return false;
  const total = Number(status?.total) || 0;
  if (total <= 0) return false;
  const upcoming = Number(status?.upcoming);
  return Number.isFinite(upcoming) && upcoming <= threshold;
}

/**
 * Pure: adaptive poll delay. While playing, tighten as the queue empties.
 * When stopped/paused a refill can never fire (shouldAutofillRefill requires
 * active queue playback), so never burn CRITICAL_MS polls on a sleeping
 * speaker overnight: near-empty queues hold the 60s idle cadence (still
 * catches an externally resumed last song in time) and deep queues decay
 * toward IDLE_MAX_MS with `idleStreak`. nudgeAutoFill() snaps back instantly
 * for in-app transport/queue actions. Exported for tests.
 */
export function autofillNextDelayMs(
  status,
  threshold = REFILL_THRESHOLD,
  idleStreak = 0
) {
  const upcoming = Number(status?.upcoming);
  const u = Number.isFinite(upcoming) ? upcoming : 0;
  const total = Number(status?.total) || 0;
  const nearEmpty = u <= threshold || total === 0;

  if (status?.playingFromQueue && status?.isPlaying) {
    const cap = Math.max(NEAR_MS, u * SONG_MS * SAFETY);
    return Math.min(bandDelay(u), cap);
  }
  if (nearEmpty) return IDLE_MS;
  const streak = Math.min(Math.max(0, Number(idleStreak) || 0), 3);
  return Math.min(IDLE_MS * 2 ** streak, IDLE_MAX_MS);
}

// ---- "Random Mood" / "Random Decade" rotation between sets ----------------
//
// When enabled, each Never-Ending refill may first pick a new mood preset
// (party/chill/...) and/or decade before the set is built. Counters live in
// memory only: a restart just means the next due set rotates.

let setsSinceMoodRotation = 0;
let setsSinceDecadeRotation = 0;

/** Random pick from `pool`, never repeating `current`. Null when impossible. */
function pickRotation(pool, current) {
  const options = pool.filter((id) => id !== current);
  if (!options.length) return null;
  return options[Math.floor(Math.random() * options.length)];
}

/**
 * Maybe rotate the mood preset / decade ahead of the next set. Never throws
 * and never blocks a refill — worst case the set is built with the current
 * selection. Exported for tests.
 *
 * @param {{ poolSize?: typeof eligiblePoolSize }} [deps]
 * @returns {Promise<{ genres: string[]|null, mood: string|null } | null>}
 *   The applied change, or null when nothing rotated.
 */
export async function rotateSelectionIfDue(deps = {}) {
  try {
    const rot = getRotationSettings();
    // A holiday chip is the mood. Don't rotate Party/Chill or a decade under it.
    const moodOn = rot.randomMoodEnabled && !holidayId;
    const decadeOn = rot.randomDecadeEnabled && !holidayId;
    if (!moodOn) setsSinceMoodRotation = 0;
    if (!decadeOn) setsSinceDecadeRotation = 0;
    if (!moodOn && !decadeOn) return null;
    // Kids Lock pins the Kids mood — never rotate underneath it.
    if (getContentSettings().kidsLock) return null;

    // Validate pools against the live registries (settings stores raw ids).
    const moodPool = rot.randomMoodPool.filter((id) => presetGenres(id));
    const decadePool = rot.randomDecadePool.filter((id) => normalizeMood(id));

    const pickBoth = () => {
      let nextPreset; // undefined = unchanged
      let nextDecade; // undefined = unchanged
      if (moodOn && moodPool.length >= 2) {
        if (setsSinceMoodRotation + 1 >= rot.randomMoodEverySets) {
          nextPreset = pickRotation(moodPool, presetIdForGenres(genres));
          if (nextPreset == null) nextPreset = undefined;
        }
      }
      if (decadeOn && decadePool.length >= 2) {
        if (setsSinceDecadeRotation + 1 >= rot.randomDecadeEverySets) {
          nextDecade = pickRotation(decadePool, mood);
          if (nextDecade == null) nextDecade = undefined;
        }
      }
      return { nextPreset, nextDecade };
    };

    let { nextPreset, nextDecade } = pickBoth();
    if (nextPreset === undefined && nextDecade === undefined) {
      // Not due yet (or pools too small) — count this set and move on.
      if (moodOn) setsSinceMoodRotation += 1;
      if (decadeOn) setsSinceDecadeRotation += 1;
      return null;
    }

    // Soft guardrail: if the picked combo leaves the playlist pool thinner
    // than one batch, re-roll once. Shortfalls are still fine (era top-up and
    // Discover cover them) — this just avoids obviously starved combos.
    const poolSize = deps.poolSize || eligiblePoolSize;
    try {
      const candGenres =
        nextPreset !== undefined ? presetGenres(nextPreset) : genres;
      const candMood = nextDecade !== undefined ? nextDecade : mood;
      const { tracks } = await poolSize({
        playlistIds,
        genres: candGenres,
        years: moodPack(candMood)?.years ?? null,
      });
      const { endlessQueueCount } = getRandomnessSettings();
      if (tracks < endlessQueueCount) {
        ({ nextPreset, nextDecade } = pickBoth());
      }
    } catch {
      /* pool probe is best-effort */
    }

    const applied = savePickerSelection(
      undefined,
      nextPreset !== undefined ? presetGenres(nextPreset) : undefined,
      nextDecade !== undefined ? nextDecade : undefined
    );
    if (nextPreset !== undefined) setsSinceMoodRotation = 0;
    else if (moodOn) setsSinceMoodRotation += 1;
    if (nextDecade !== undefined) setsSinceDecadeRotation = 0;
    else if (decadeOn) setsSinceDecadeRotation += 1;

    // Dynamic import avoids a cycle (party-settings-http reads autofill state).
    import("./party-settings-http.js")
      .then((m) => m.nudgePartySettingsStream())
      .catch(() => {});

    console.log(
      "[rotate] " +
        [
          nextPreset !== undefined ? `mood -> ${nextPreset}` : null,
          nextDecade !== undefined ? `decade -> ${nextDecade}` : null,
        ]
          .filter(Boolean)
          .join(", ")
    );
    return {
      genres: applied.genres,
      mood: applied.mood,
      rotatedMood:
        nextPreset !== undefined
          ? MOOD_PRESET_LABELS[nextPreset] || nextPreset
          : null,
      rotatedDecade:
        nextDecade !== undefined ? moodLabel(nextDecade) || nextDecade : null,
    };
  } catch (err) {
    console.error("[rotate] failed:", err.message);
    return null;
  }
}

/** Test hook: reset the in-memory rotation counters. */
export function resetRotationCounters() {
  setsSinceMoodRotation = 0;
  setsSinceDecadeRotation = 0;
}

async function tick() {
  if (!enabled || queueClearPauseCount > 0 || isAnnounceRampParkActive()) return;
  const workGeneration = queueWorkGeneration();
  try {
    const status = await getQueueStatus();
    errorStreak = 0;
    if (queueWorkWasPreempted(workGeneration)) return;

    // Fire a scheduled set-boundary announce when playback crosses into the
    // next Never-Ending set (after the previous set's last song).
    try {
      await checkPendingAnnounce(status);
    } catch (err) {
      console.error("[autofill] dj-voice check failed:", err.message);
    }

    const shouldRefill = shouldAutofillRefill(status);

    if (shouldRefill && !filling) {
      filling = true;
      try {
        const rotated = await rotateSelectionIfDue();
        if (queueWorkWasPreempted(workGeneration)) return;
        // Honor the host's current discovery + content + refill size settings.
        const { discoverEnabled, similarCount } = getDiscoverySettings();
        const { filterExplicit } = getContentSettings();
        const { endlessQueueCount } = getRandomnessSettings();
        // Current track is the last song of the active set; announce after it.
        const boundaryTrack = status.track;
        const res = await addRandomFromPlaylists(
          endlessQueueCount,
          playlistIds,
          genres,
          {
            similarCount: discoverEnabled ? similarCount : 0,
            filterExplicit,
            preemptGeneration: workGeneration,
            mood: readSpecialOccasion() ? null : mood,
            holidayId: readSpecialOccasion() ? null : holidayId,
          }
        );
        if (queueWorkWasPreempted(workGeneration)) return;
        // addRandomFromPlaylists auto-starts when transport is STOPPED/idle
        // (respects deliberate pause via autoStartDecision).
        console.log(
          `[autofill] topped up: added ${res.added} song(s)` +
            (res.started ? " + started" : "") +
            (res.similarAdded
              ? ` (${res.added - res.similarAdded} playlists + ${res.similarAdded} discoveries)`
              : "") +
            (res.relaxedMemory
              ? ` [relaxed memory: ${res.memoryReuseCount}]`
              : res.relaxedArtist
                ? " [relaxed artist cap]"
                : "")
        );
        if (res.added > 0 && !queueWorkWasPreempted(workGeneration)) {
          if (rotated?.rotatedMood || rotated?.rotatedDecade) {
            res.rotation = {
              mood: rotated.rotatedMood || null,
              decade: rotated.rotatedDecade || null,
            };
          }
          await scheduleRefillAnnounce(res, {
            boundaryTrack,
            upcoming: status.upcoming,
            preemptGeneration: workGeneration,
          });
        }
      } catch (err) {
        console.error("[autofill] refill failed:", err.message);
      } finally {
        filling = false;
      }
      schedule(AFTER_FILL_MS);
      return;
    }

    const delay = autofillNextDelayMs(status, REFILL_THRESHOLD, idleStreak);
    if (status?.playingFromQueue && status?.isPlaying) idleStreak = 0;
    else idleStreak += 1;
    schedule(delay);
  } catch (err) {
    errorStreak += 1;
    const errorDelay = Math.min(
      ERROR_MS * 2 ** Math.min(errorStreak - 1, 3),
      2 * 60_000
    );
    console.error("[autofill] check failed:", err.message);
    schedule(errorDelay);
  }
}

export function getAutoFillState() {
  return {
    enabled,
    playlistIds,
    genres,
    mood,
    holidayMode: !!holidayId,
    holidayId,
    holidayAutoPlaylistIds,
  };
}

/**
 * The holiday chip the host selected, if any. The date does not pick it.
 * @returns {{ cleared: false, holidayMode: boolean, holidayLabel: string|null, holidayId: string|null }}
 */
export function readHolidaySelection() {
  const holiday = holidayPack(holidayId);
  return {
    cleared: false,
    holidayMode: !!holiday,
    holidayLabel: holiday?.label ?? null,
    holidayId: holiday?.id ?? null,
  };
}

function persistHoliday(id) {
  holidayId = selectableHolidayId(id);
}

/** Keep only real playlist ids. Non-arrays mean "leave the saved overlay alone". */
function cleanAutoPlaylistIds(value) {
  if (!Array.isArray(value)) return undefined;
  const ids = [];
  const seen = new Set();
  for (const id of value) {
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function applyMoodAndHoliday(moodId, holidayIdArg) {
  if (moodId !== undefined) {
    mood = normalizeMood(moodId);
    if (mood) holidayId = null;
  }
  if (holidayIdArg !== undefined) {
    persistHoliday(holidayIdArg);
    if (holidayId) mood = null;
  }
}

/** Re-check soon after a skip/drain so Never-Ending can't lag behind Next. */
export function nudgeAutoFill() {
  if (!enabled || filling || stopping || queueClearPauseCount > 0 || isAnnounceRampParkActive()) return false;
  idleStreak = 0;
  schedule(NUDGE_MS);
  return true;
}

/**
 * Pause Never-Ending across a multi-step speaker change. The returned
 * function releases the pause and lets a refill schedule again.
 */
export function holdNeverEnding() {
  queueClearPauseCount += 1;
  clearTimer();
  let released = false;
  return function releaseNeverEndingHold() {
    if (released) return;
    released = true;
    queueClearPauseCount = Math.max(0, queueClearPauseCount - 1);
    if (queueClearPauseCount === 0 && enabled && !stopping) {
      idleStreak = 0;
      schedule(CRITICAL_MS);
    }
  };
}

/**
 * Clear the Sonos queue without allowing an already-approved Never-Ending
 * refill to land afterward. Cancel pending work and the active DJ handoff, then
 * clear through the Sonos write lock. Any refill already holding that lock
 * finishes first; Clear runs next and stale work is barred from later DJ inserts.
 *
 * `options` exists for deterministic race tests; production callers omit it.
 * @param {{
 *   clear?: () => Promise<unknown>,
 *   cancelDj?: (reason: string) => Promise<unknown>,
 * }} [options]
 */
export async function clearQueueWithoutAutoRefill(options = {}) {
  // Immediate cancel token so announce pad inserts / Random can abort before
  // this function even acquires the Sonos write lock.
  preemptQueueWork();
  // Guest adds that have not reached the speaker yet must not repopulate the
  // queue the host just emptied. This is the ONLY place pending adds are
  // discarded — last call bumps the preempt generation too, but it deliberately
  // keeps real requests, so cancellation cannot be inferred from that.
  const dropped = clearPendingAdds();
  await whenPendingAddsDurable();
  if (dropped) {
    console.log(`[queue] Clear Queue dropped ${dropped} add(s) not yet placed`);
  }
  queueClearPauseCount += 1;
  clearTimer();
  try {
    clearPendingAnnounce();
    clearRefillAnnounceGuard();
    const cancelDj = options.cancelDj || cancelActiveDjVolumeHandoff;
    await cancelDj("queue cleared by host");
    clearTimer();
    // Re-bump after cancel work in case a long handoff cancel overlapped a
    // newly started announce that sampled the earlier generation.
    preemptQueueWork();
    const clear = options.clear || clearQueue;
    return await clear();
  } finally {
    queueClearPauseCount = Math.max(0, queueClearPauseCount - 1);
    if (queueClearPauseCount === 0 && enabled && !stopping) {
      idleStreak = 0;
      schedule(CRITICAL_MS);
    }
  }
}

/** Stop the monitor without changing the persisted Never-Ending setting. */
export function stopAutoFillMonitor() {
  stopping = true;
  clearTimer();
  return activeTick ?? Promise.resolve();
}

// Timestamp of the last time "Closing Time" was added (last call). Broadcast in
// the Now Playing poll so every client can announce it once.
let closingTimeAt = 0;
let lastPartyRecap = null;
export function markClosingTime(recap = null) {
  closingTimeAt = Date.now();
  lastPartyRecap = recap && typeof recap === "object" ? recap : null;
}
export function getClosingTimeAt() {
  return closingTimeAt;
}
/** Tonight's party recap from the latest Closing Time add (or null). */
export function getLastPartyRecap() {
  return lastPartyRecap;
}

// Enable/disable the monitor and persist the choice. `ids` is the set of
// playlists to draw from (null/omitted = all) and `genreIds` the enabled genre
// buckets; each is only updated when an array is given, so a plain on/off
// doesn't wipe a saved selection.
export function setAutoFill(on, ids, genreIds, moodId, holidayFlag, holidayAutoIds) {
  enabled = !!on;
  if (Array.isArray(ids)) {
    playlistIds = ids.length ? ids : null;
  }
  if (Array.isArray(genreIds)) {
    genres = genreIds.length ? genreIds : null;
  }
  // Like the arrays: only update when explicitly provided (null clears).
  applyMoodAndHoliday(moodId, holidayFlag);
  if (moodId || holidayFlag) clearSpecialOccasion();
  const autoIds = cleanAutoPlaylistIds(holidayAutoIds);
  if (autoIds !== undefined) holidayAutoPlaylistIds = autoIds;
  // Merge over the existing file so toggling the monitor doesn't wipe the host's
  // other saved settings (song memory, discovery, explicit filter, etc.).
  saveSettings({
    ...loadSettings(),
    neverEnding: enabled,
    playlistIds,
    genres,
    mood,
    holidayMode: !!holidayId,
    holidayId,
    holidayAutoPlaylistIds,
  });

  clearTimer();
  idleStreak = 0;
  if (enabled) {
    schedule(2_000); // first check shortly after enabling
  }
  return getAutoFillState();
}

// Persist playlist + genre selection for Random / Never-Ending without changing
// the monitor on/off state. Keeps every phone and the server on the same pool.
export function savePickerSelection(ids, genreIds, moodId, holidayFlag, holidayAutoIds) {
  if (Array.isArray(ids)) {
    playlistIds = ids.length ? ids : null;
  }
  if (Array.isArray(genreIds)) {
    genres = genreIds.length ? genreIds : null;
  }
  applyMoodAndHoliday(moodId, holidayFlag);
  if (moodId || holidayFlag) clearSpecialOccasion();
  const autoIds = cleanAutoPlaylistIds(holidayAutoIds);
  if (autoIds !== undefined) holidayAutoPlaylistIds = autoIds;
  saveSettings({
    ...loadSettings(),
    playlistIds,
    genres,
    mood,
    holidayMode: !!holidayId,
    holidayId,
    holidayAutoPlaylistIds,
  });
  return {
    playlistIds,
    genres,
    mood,
    holidayMode: !!holidayId,
    holidayId,
    holidayAutoPlaylistIds,
  };
}

// Restore the saved state at startup and resume monitoring if it was on.
export function initAutoFill() {
  stopping = false;
  const s = loadSettings();
  enabled =
    typeof s.neverEnding === "boolean" ? s.neverEnding : NEVER_ENDING_DEFAULT;
  playlistIds = Array.isArray(s.playlistIds) ? s.playlistIds : null;
  genres = Array.isArray(s.genres) ? s.genres : null;
  mood = normalizeMood(s.mood);
  persistHoliday(s.holidayId);
  holidayAutoPlaylistIds = Array.isArray(s.holidayAutoPlaylistIds)
    ? cleanAutoPlaylistIds(s.holidayAutoPlaylistIds)
    : null;
  if (s.holidayMode === true && !holidayId) {
    saveSettings({ ...loadSettings(), holidayMode: false, holidayId: null });
  } else if (holidayId) {
    mood = null;
  }
  if (enabled) schedule(START_DELAY_MS);
}
