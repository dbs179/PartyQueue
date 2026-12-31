// Resolve an occasion pack's song list from locked URIs or a named Spotify playlist.

import {
  getPlaylists,
  getPlaylistTracks,
  isUserConnected,
  rewarmCaches,
} from "./spotify.js";

export async function resolvePackTracks(pack, { refresh = false } = {}) {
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
    explicit: !!t.explicit,
  }));
}
