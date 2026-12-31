// Load an occasion pack onto the live queue: install pre-built shout MP3s,
// append songs in order, and drop a shout in every 7–12 songs. Mix stays put
// unless the pack asks to merge. The current queue stays unless clearQueue.

import { MetaDataHelper } from "@svrooij/sonos";
import {
  getPlaylists,
  getPlaylistTracks,
  isUserConnected,
  rewarmCaches,
} from "./spotify.js";
import { getPublicBaseUrl } from "./dj-voice.js";
import { rememberDjClipScript } from "./dj-night-memory.js";
import { setRequestsPaused } from "./party-rituals.js";
import { getContentSettings } from "./settings.js";
import { clearQueueWithoutAutoRefill } from "./autofill.js";
import {
  enqueueHttpAudio,
  enqueueMeta,
  getManager,
  resolveRegion,
} from "./sonos.js";
import { buildOccasionQueuePlan } from "./occasion-plan.js";
import {
  installOccasionShoutMedia,
  occasionShoutPublicUrl,
  readOccasionPack,
} from "./occasion-packs.js";

async function resolvePackTracks(pack, { refresh = false } = {}) {
  if (pack.tracks.length) return pack.tracks;
  if (!isUserConnected()) {
    throw new Error("Connect Spotify, or lock track URIs into the occasion pack.");
  }
  if (refresh) await rewarmCaches();
  const playlists = await getPlaylists({ force: refresh });
  const wantId = pack.playlistId;
  const wantName = String(pack.playlistName || "").trim().toLowerCase();
  const match = playlists.find((pl) => {
    if (wantId && pl.id === wantId) return true;
    return wantName && String(pl.name || "").trim().toLowerCase() === wantName;
  });
  if (!match) {
    throw new Error(
      pack.playlistName
        ? `Spotify playlist "${pack.playlistName}" was not found. Refresh the playlist cache after creating it.`
        : `Occasion pack ${pack.id} has no tracks or playlist.`
    );
  }
  const tracks = await getPlaylistTracks(match.id);
  return tracks.map((t) => ({
    uri: t.uri,
    name: t.name || "",
    artist: t.artist || "",
  }));
}

function snapshotParty() {
  const content = getContentSettings();
  return {
    requestsPaused: !!content.requestsPaused,
  };
}

/**
 * @param {string} packId
 * @param {{
 *   dryRun?: boolean,
 *   refreshPlaylists?: boolean,
 *   ops?: object,
 * }} [opts]
 */
export async function loadOccasionPack(packId, opts = {}) {
  const pack = readOccasionPack(packId);
  const missingAudio = pack.shouts.filter((s) => !s.audioReady);
  if (missingAudio.length) {
    throw new Error(
      `Occasion pack ${pack.id} is missing ${missingAudio.length} pre-built shout MP3(s).`
    );
  }
  const resolveTracks = opts.ops?.resolveTracks || resolvePackTracks;
  const tracks = await resolveTracks(pack, { refresh: !!opts.refreshPlaylists });
  if (!tracks.length) {
    throw new Error(`Occasion pack ${pack.id} resolved to an empty song list.`);
  }
  const plan = buildOccasionQueuePlan({
    ...pack,
    packId: pack.id,
    tracks,
  });
  const snapshot = snapshotParty();
  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      pack: { id: pack.id, label: pack.label },
      snapshot,
      guestLock: pack.guestLock,
      clearQueue: pack.clearQueue,
      mix: pack.mix,
      plan,
    };
  }

  const install = opts.ops?.installMedia || installOccasionShoutMedia;
  install(pack);

  const publicBaseUrl = opts.ops?.publicBaseUrl || getPublicBaseUrl();
  const remember = opts.ops?.rememberScript || rememberDjClipScript;
  for (const shout of pack.shouts) {
    const url = occasionShoutPublicUrl(publicBaseUrl, pack.id, shout.file);
    remember(url, shout.text, { alsoUris: [shout.file] });
  }

  if (pack.guestLock) {
    const pause = opts.ops?.setRequestsPaused || setRequestsPaused;
    pause(true);
  }

  if (pack.clearQueue) {
    const clear = opts.ops?.clearQueue || clearQueueWithoutAutoRefill;
    await clear();
  }

  const enqueueSong =
    opts.ops?.enqueueSong ||
    (async (uri) => {
      const m = await getManager();
      const meta = MetaDataHelper.GuessMetaDataAndTrackUri(uri, resolveRegion());
      await enqueueMeta(m, meta);
    });
  const enqueueShout = opts.ops?.enqueueShout || enqueueHttpAudio;

  let songs = 0;
  let shouts = 0;
  for (const row of plan.rows) {
    if (row.kind === "song") {
      await enqueueSong(row.uri);
      songs += 1;
      continue;
    }
    const url = occasionShoutPublicUrl(publicBaseUrl, pack.id, row.file);
    await enqueueShout(url);
    shouts += 1;
  }

  return {
    ok: true,
    dryRun: false,
    pack: { id: pack.id, label: pack.label },
    snapshot,
    guestLock: pack.guestLock,
    songs,
    shouts,
    plan,
  };
}
