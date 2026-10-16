import { withSonosTransportLane } from "./sonos-lock.js";
import {
  getManager,
  resolveCoordinator,
  clearZoneCache,
  isTransportRefusalError,
} from "./sonos-core.js";
import {
  announceHoldIsLive,
  getQueueList,
  invalidateSonosSnapshots,
  parseSonosTime,
  QUEUE_SOAP_TIMEOUT_MS,
  clearLastHeardIf,
  shouldPreserveAnnounceHoldOnPlay,
} from "./sonos-snapshots.js";
import { assertManualVolumeAvailable } from "./sonos-volume.js";
import { spotifyTrackId } from "./sampler.js";
import { withTimeout } from "./with-timeout.js";
import { isSonosUnreachableError } from "./sonos-reachability.js";
import { noteSpeakerHealthFailure } from "./sonos-speaker-health.js";
import { recordSkip } from "./play-history.js";
import { originOf, moodOf, clearConsumedDedication } from "./queue-origin.js";
import { memoryRequesterIdentityOf } from "./memory-requester.js";
import {
  cancelActiveDjVolumeHandoff,
  getDjVolumeHandoffState,
  isDjVolumeHandoffActive,
} from "./dj-volume-handoff.js";
import {
  isAnnounceQueuePad,
  isShufflePlayMode,
  orderedPlayMode,
} from "./sonos-queue-policy.js";
import {
  SEEK_END_LEAD_SEC,
  decideSkipAnnounceAction,
  findNextMusicTrackNumber,
  formatSonosRelTime,
  queueItemsFromUpcoming,
  snapshotMatchesPlayhead,
} from "./skip-announce-policy.js";
import { isDjVolumeHandoffArmed } from "./dj-volume-handoff-state.js";

/**
 * If the coordinator is in a Shuffle PlayMode, force ordered playback
 * (preserving repeat). Safe to call under the write lock or transport lane.
 * @param {{ AVTransportService: { GetTransportSettings: Function, SetPlayMode: Function } }} coordinator
 */
export async function ensureOrderedPlayModeOn(coordinator) {
  if (!coordinator?.AVTransportService) {
    return { changed: false, playMode: "NORMAL", shuffle: false };
  }
  let current = "NORMAL";
  try {
    const settings = await withTimeout(
      coordinator.AVTransportService.GetTransportSettings({
        InstanceID: 0,
      }),
      2_000,
      "Sonos play mode read timed out"
    );
    current = settings.PlayMode || "NORMAL";
  } catch (err) {
    console.warn("[playmode] read failed:", err?.message || err);
    return { changed: false, playMode: current, shuffle: false };
  }
  if (!isShufflePlayMode(current)) {
    return { changed: false, playMode: current, shuffle: false };
  }
  const next = orderedPlayMode(current);
  try {
    await coordinator.AVTransportService.SetPlayMode({
      InstanceID: 0,
      NewPlayMode: next,
    });
    invalidateSonosSnapshots();
    console.warn(
      `[playmode] cleared Shuffle (${current} → ${next}) — PartyQueue needs queue order`
    );
    return { changed: true, playMode: next, shuffle: false };
  } catch (err) {
    console.error("[playmode] clear Shuffle failed:", err?.message || err);
    return { changed: false, playMode: current, shuffle: true };
  }
}

/**
 * Live queue context for DJ volume handoff: current track index, next URI,
 * and seconds left on the current track. Used to boost *before* a queued DJ
 * clip starts and to pause briefly when a mid-set shout would race the playhead.
 */
export async function getAnnouncePlaybackContext() {
  const m = await getManager();
  const coordinator = await resolveCoordinator(m);
  const started = Date.now();
  let transport;
  let pos;
  let media;
  let queue;
  try {
    [transport, pos, media, queue] = await withTimeout(
      Promise.all([
        coordinator.AVTransportService.GetTransportInfo().catch(() => ({
          CurrentTransportState: "",
        })),
        coordinator.AVTransportService.GetPositionInfo().catch(() => ({
          Track: 0,
          RelTime: "",
          TrackDuration: "",
          TrackURI: "",
        })),
        coordinator.AVTransportService.GetMediaInfo({ InstanceID: 0 }).catch(() => ({
          CurrentURI: "",
        })),
        coordinator.GetQueue().catch(() => ({ Result: [], TotalMatches: 0 })),
      ]),
      QUEUE_SOAP_TIMEOUT_MS,
      "Sonos announce context timed out"
    );
  } catch (err) {
    // Inner calls swallow their own faults, so a resolved read is not proof
    // the speaker answered. Only the outer timeout is a health signal, and
    // only when it looks like a communication failure.
    if (isSonosUnreachableError(err)) {
      noteSpeakerHealthFailure(coordinator, err, { latencyMs: Date.now() - started });
    }
    throw err;
  }
  const items = Array.isArray(queue.Result) ? queue.Result : [];
  const track = Number(pos.Track) || 0;
  const playingFromQueue = /^x-rincon-queue:/.test(media.CurrentURI || "");
  const positionSec = parseSonosTime(pos.RelTime) || 0;
  const durationSec = parseSonosTime(pos.TrackDuration) || 0;
  const remainingSec =
    durationSec > 0 ? Math.max(0, durationSec - positionSec) : null;
  // Next absolute queue item (1-based track N → items[N]).
  const nextItem =
    playingFromQueue && track >= 1 && track < items.length
      ? items[track]
      : null;
  const nextUri = String(nextItem?.TrackUri || nextItem?.uri || "");
  return {
    state: String(transport.CurrentTransportState || ""),
    isPlaying: transport.CurrentTransportState === "PLAYING",
    playingFromQueue,
    track,
    total: Number(queue.TotalMatches) || items.length,
    currentUri: String(pos.TrackURI || ""),
    nextUri,
    remainingSec,
    positionSec,
    durationSec,
    items,
  };
}

/** Sonos returns 701 after SwitchToQueue when the queue has already started. */
export function playRefusalAlreadyMoving(state) {
  const s = String(state || "").toUpperCase();
  return s === "PLAYING" || s === "TRANSITIONING";
}

async function playCoordinator(coordinator) {
  try {
    await coordinator.Play();
  } catch (err) {
    if (!isTransportRefusalError(err)) throw err;
    let state = "";
    try {
      const transport = await coordinator.AVTransportService.GetTransportInfo();
      state = transport?.CurrentTransportState || "";
    } catch {
      throw err;
    }
    if (playRefusalAlreadyMoving(state)) {
      console.warn(`[play] Play refused but transport is ${state}`);
      return;
    }
    throw err;
  }
}

async function retryOnTransportRefusal(label, run) {
  try {
    return await run();
  } catch (err) {
    if (!isTransportRefusalError(err)) throw err;
    console.warn(
      `[${label}] ${err.message}; invalidating topology and retrying once`
    );
    clearZoneCache();
    return run();
  }
}

export async function play(...args) {
  return withSonosTransportLane(() => playUnlocked(...args));
}

async function playUnlocked({ trackNumber } = {}) {
  return retryOnTransportRefusal("play", () => playOnce({ trackNumber }));
}

async function playOnce({ trackNumber } = {}) {
  const m = await getManager();
  const coordinator = await resolveCoordinator(m);

  // Switch the coordinator to its own queue when another source is active
  // (SiriusXM, radio, line-in, etc.) so Play starts the PartyQueue instead of
  // resuming that source. When the queue is ALREADY the active source (e.g.
  // resuming after pause), skip the switch — re-setting the AVTransport URI
  // resets Sonos to queue track 1, which replayed an earlier song on resume.
  let onQueue = false;
  let currentTrack = 0;
  try {
    const [media, pos] = await Promise.all([
      coordinator.AVTransportService.GetMediaInfo({ InstanceID: 0 }),
      coordinator.AVTransportService.GetPositionInfo().catch(() => ({
        Track: 0,
      })),
    ]);
    onQueue = /^x-rincon-queue:/.test(media.CurrentURI || "");
    currentTrack = Number(pos.Track) || 0;
  } catch {
    /* best-effort — fall back to switching below */
  }
  if (!onQueue) {
    await coordinator.SwitchToQueue();
    // SetAVTransportURI often starts the queue and then rejects an immediate Play.
    await new Promise((r) => setTimeout(r, 300));
  }
  await ensureOrderedPlayModeOn(coordinator);
  const n = Number(trackNumber);
  const alreadyOnTarget =
    onQueue && Number.isFinite(n) && n >= 1 && currentTrack === n;
  if (Number.isFinite(n) && n >= 1 && !alreadyOnTarget) {
    try {
      await coordinator.SeekTrack(n);
      // Seek often leaves the transport paused/idle until a later Play.
      await new Promise((r) => setTimeout(r, 250));
    } catch (err) {
      if (isTransportRefusalError(err)) throw err;
      console.error("[play] SeekTrack failed:", err.message);
      // Playing the leftover row is last night's skip: the DJ clip sits
      // in the queue while the room stays on Home Team / American Pie.
      throw err;
    }
  }
  await playCoordinator(coordinator);
  await new Promise((r) => setTimeout(r, 200));
  try {
    const transport = await coordinator.AVTransportService.GetTransportInfo();
    const state = String(transport.CurrentTransportState || "");
    // Only retry when clearly idle. TRANSITIONING/PLAYING means the first Play
    // took — a second Play can restart the current track (e.g. DJ TTS twice).
    if (state === "STOPPED" || state === "PAUSED_PLAYBACK") {
      await playCoordinator(coordinator);
    }
  } catch (err) {
    if (isTransportRefusalError(err)) throw err;
  }

  invalidateSonosSnapshots({
    preserveAnnounceHold: shouldPreserveAnnounceHoldOnPlay(trackNumber),
  });
  return { room: coordinator.Name };
}

/** Resume the current queue item without SwitchToQueue/SeekTrack (keeps index). */
export async function resumeQueuePlayback(...args) {
  return withSonosTransportLane(() => resumeQueuePlaybackUnlocked(...args));
}

async function resumeQueuePlaybackUnlocked() {
  const m = await getManager();
  const coordinator = await resolveCoordinator(m);
  await coordinator.Play();
  invalidateSonosSnapshots({
    preserveAnnounceHold: announceHoldIsLive(),
  });
  return { room: coordinator.Name };
}

export async function pause(...args) {
  return withSonosTransportLane(() =>
    retryOnTransportRefusal("pause", () => pauseUnlocked(...args))
  );
}

async function pauseUnlocked() {
  // Host Skip already cancels the 150ms DJ volume watcher; Pause must too,
  // or the loop keeps SOAP-polling (and sometimes Play/Next) after the room
  // is supposed to be stopped.
  await cancelActiveDjVolumeHandoff("host pause");
  return pausePlaybackUnlocked();
}

/** Raw Pause for DJ volume handoff pad holds (must not cancel that handoff). */
export async function pausePlayback() {
  return withSonosTransportLane(() =>
    retryOnTransportRefusal("pause", () => pausePlaybackUnlocked())
  );
}

async function pausePlaybackUnlocked() {
  const m = await getManager();
  const coordinator = await resolveCoordinator(m);
  await coordinator.Pause();
  invalidateSonosSnapshots();
  return { room: coordinator.Name };
}

// Transport: skip to the next track in the group's queue. Treats the skip as
// DJ feedback: the current song enters song memory and its artist is cooled
// down for a few upcoming auto-picks so Random doesn't lean on them again.
//
// Announce-aware policy (see skip-announce-policy.js):
// - Music with next = announce pad → seek near end (natural handoff into DJ).
// - Already on announce pads / volume-locked handoff → jump to next music.
//
// Pass `{ announceAware: false }` (or use advanceQueueTrack) for internal
// handoff advances — announce-aware Skip must never run from inside the
// volume handoff (it would cancel itself and leave the room paused).
export async function next(...args) {
  return withSonosTransportLane(() =>
    retryOnTransportRefusal("next", () => nextUnlocked(...args))
  );
}

/** Raw Sonos Next() for DJ volume handoff pad advances (no announce policy). */
export async function advanceQueueTrack() {
  return withSonosTransportLane(() =>
    nextUnlocked({ announceAware: false })
  );
}

function rememberSkippedTrack(skipped) {
  if (!skipped?.id) return;
  const source = originOf(skipped.id) || null;
  recordSkip({
    ...skipped,
    source,
    mood: source === "mood" ? moodOf(skipped.id) : null,
    ...(source === "searched" ? memoryRequesterIdentityOf(skipped.id) : {}),
  });
  clearConsumedDedication(skipped.id);
  clearLastHeardIf(skipped.id);
}

async function nextUnlocked(opts = {}) {
  const announceAware = opts?.announceAware !== false;
  const m = await getManager();
  const coordinator = await resolveCoordinator(m);
  await ensureOrderedPlayModeOn(coordinator);

  if (!announceAware) {
    await coordinator.Next();
    invalidateSonosSnapshots();
    return { room: coordinator.Name, skipped: false, raw: true };
  }

  let skipped = null;
  let decision = { action: "normalNext" };
  let queueItems = [];
  let track = 0;
  let playingFromQueue = false;
  let currentIsAnnouncePad = false;

  try {
    // A slow context read must not consume the transport lane. Skip still
    // falls through to one Next() when this times out.
    const [pos, media] = await withTimeout(
      Promise.all([
        coordinator.AVTransportService.GetPositionInfo(),
        coordinator.AVTransportService.GetMediaInfo({ InstanceID: 0 }).catch(
          () => ({ CurrentURI: "" })
        ),
      ]),
      2_000,
      "Sonos skip context timed out"
    );
    const meta = typeof pos.TrackMetaData === "object" ? pos.TrackMetaData : null;
    const uri = pos.TrackURI ?? null;
    const title = meta?.Title ?? "";
    const id = spotifyTrackId(uri);
    if (id) {
      skipped = {
        id,
        artist: meta?.Artist ?? "",
        name: title,
      };
    }
    currentIsAnnouncePad = isAnnounceQueuePad(uri, title);

    track = Number(pos.Track) || 0;
    playingFromQueue = /^x-rincon-queue:/.test(media.CurrentURI || "");
    const peeked = getQueueList.peek?.();
    const aligned =
      peeked?.fresh &&
      snapshotMatchesPlayhead(peeked.value, track, playingFromQueue);
    const upcoming = aligned ? peeked.value : null;
    const nextRow = upcoming?.[0] || null;
    decision = decideSkipAnnounceAction({
      currentUri: uri,
      currentTitle: title,
      nextUri: nextRow?.uri ?? "",
      nextTitle: nextRow?.title ?? "",
      durationSec: parseSonosTime(pos.TrackDuration),
      positionSec: parseSonosTime(pos.RelTime),
      volumeLocked: isDjVolumeHandoffActive(),
    });
    // A normal skip is one Next(). Browse the queue only when the decision
    // has to jump a DJ pad, and prefer the snapshot we already have.
    if (decision.action === "jumpAnnounce" && upcoming) {
      queueItems = queueItemsFromUpcoming(upcoming);
    } else if (decision.action !== "normalNext") {
      const queue = await coordinator.GetQueue().catch(() => ({ Result: [] }));
      queueItems = Array.isArray(queue.Result) ? queue.Result : [];
    }
  } catch (err) {
    console.error("[next] announce context failed:", err.message);
    decision = { action: "normalNext" };
  }

  if (decision.action === "seekNearEnd") {
    try {
      // Pads can survive a container restart while the in-memory volume session
      // does not. Re-arm before we roll into the ramp so volume still bumps.
      // Use phase (not volumeLocked): a waiting handoff is unlocked until the
      // ramp pad is seen, but must not be superseded here.
      if (
        getDjVolumeHandoffState().phase === "idle" &&
        !isDjVolumeHandoffArmed()
      ) {
        try {
          const { rearmDjVolumeHandoffFromQueue } = await import(
            "./dj-voice.js"
          );
          const rearm = await rearmDjVolumeHandoffFromQueue({
            queueItems,
            currentTrack: track,
          });
          if (rearm?.ok) {
            console.info("[next] rearmed DJ volume handoff before seek-near-end");
          }
        } catch (rearmErr) {
          console.warn(
            "[next] could not rearm DJ volume handoff:",
            rearmErr?.message || rearmErr
          );
        }
      }
      if (!decision.alreadyNearEnd) {
        await coordinator.SeekPosition(
          formatSonosRelTime(decision.targetSec)
        );
      }
      // Keep transport rolling into the handoff pads.
      try {
        const transport =
          await coordinator.AVTransportService.GetTransportInfo();
        const state = String(transport.CurrentTransportState || "");
        if (state === "STOPPED" || state === "PAUSED_PLAYBACK") {
          await coordinator.Play();
        }
      } catch {
        /* best-effort */
      }
      rememberSkippedTrack(skipped);
      invalidateSonosSnapshots();
      console.info(
        `[next] seek-near-end into announce (lead=${SEEK_END_LEAD_SEC}s` +
          `${decision.alreadyNearEnd ? ", already-near-end" : ""})`
      );
      return {
        room: coordinator.Name,
        skipped: !!skipped,
        seekNearEnd: true,
        alreadyNearEnd: !!decision.alreadyNearEnd,
      };
    } catch (err) {
      console.error(
        "[next] seek-near-end failed; jumping announce:",
        err.message
      );
      decision = { action: "jumpAnnounce" };
    }
  }

  if (decision.action === "jumpAnnounce") {
    try {
      await cancelActiveDjVolumeHandoff("host skip announce");
      const musicTrack = playingFromQueue
        ? findNextMusicTrackNumber(queueItems, track)
        : null;
      if (musicTrack != null) {
        await playUnlocked({ trackNumber: musicTrack });
      } else {
        // No music ahead — leave the pad/handoff cancelled at baseline.
        try {
          await coordinator.Play();
        } catch {
          /* ignore */
        }
      }
      // Pads / DJ clips are not song skips for DJ memory. Jumping *from*
      // music (e.g. missing duration before an announce) still counts.
      if (skipped && !currentIsAnnouncePad) {
        rememberSkippedTrack(skipped);
      }
      invalidateSonosSnapshots();
      return {
        room: coordinator.Name,
        skipped: !!(skipped && !currentIsAnnouncePad),
        abortedAnnounce: true,
        jumpedToTrack: musicTrack,
      };
    } catch (err) {
      console.error("[next] jump announce failed:", err.message);
      // Fall through to raw Next only as last resort.
    }
  }

  await coordinator.Next();

  rememberSkippedTrack(skipped);

  invalidateSonosSnapshots();
  if (isDjVolumeHandoffArmed() || isDjVolumeHandoffActive()) {
    try {
      const { markAnnouncePlaybackImminent } = await import(
        "./dj-announce-volume.js"
      );
      markAnnouncePlaybackImminent();
    } catch {
      /* volume driver is optional for Skip */
    }
  }
  return { room: coordinator.Name, skipped: !!skipped };
}

// Transport: go back to the previous track in the group's queue.
export async function previous(...args) {
  return withSonosTransportLane(() =>
    retryOnTransportRefusal("previous", () => previousUnlocked(...args))
  );
}

async function previousUnlocked() {
  await cancelActiveDjVolumeHandoff("host previous");
  const m = await getManager();
  const coordinator = await resolveCoordinator(m);
  await coordinator.Previous();
  invalidateSonosSnapshots();
  return { room: coordinator.Name };
}

// Transport control: turn Shuffle off when it is on. Enabling Shuffle is
// refused — PartyQueue inserts and DJ pads use absolute queue positions, which
// Sonos Shuffle ignores.
export async function toggleShuffle(...args) {
  return withSonosTransportLane(() => toggleShuffleUnlocked(...args));
}

async function toggleShuffleUnlocked() {
  const m = await getManager();
  const coordinator = await resolveCoordinator(m);

  const settings = await coordinator.AVTransportService.GetTransportSettings({
    InstanceID: 0,
  });
  const current = settings.PlayMode || "NORMAL";
  if (!isShufflePlayMode(current)) {
    const err = new Error(
      "Shuffle breaks guest request order and DJ announces. Leave it off while PartyQueue runs the night."
    );
    err.statusCode = 409;
    err.code = "shuffle_disabled";
    throw err;
  }

  const next = orderedPlayMode(current);
  await coordinator.AVTransportService.SetPlayMode({
    InstanceID: 0,
    NewPlayMode: next,
  });

  invalidateSonosSnapshots();
  return { shuffle: false, playMode: next, cleared: true };
}

export async function toggleMute(...args) {
  return withSonosTransportLane(() => {
    assertManualVolumeAvailable();
    return toggleMuteUnlocked(...args);
  });
}

async function toggleMuteUnlocked() {
  const m = await getManager();
  const coordinator = await resolveCoordinator(m);
  const current = await coordinator.GroupRenderingControlService.GetGroupMute({
    InstanceID: 0,
  });
  const desired = !current.CurrentMute;
  await coordinator.GroupRenderingControlService.SetGroupMute({
    InstanceID: 0,
    DesiredMute: desired,
  });
  invalidateSonosSnapshots();
  return { muted: desired };
}
