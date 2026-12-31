// Public Sonos API barrel.
// Implementation lives in sonos-*.js modules; this file re-exports the stable surface
// so existing `from "./sonos.js"` and `import("./sonos.js")` importers keep working.

export {
  pickGroupByTarget,
  removeRangeFor,
  trimPlayedDecision,
  TRIM_PLAYED_MAX_PER_TICK,
  autoStartDecision,
  isHomeTheaterStream,
  isTransportPlaying,
  shoutPlaybackHoldDecision,
  isShufflePlayMode,
  orderedPlayMode,
  shouldClearQueueForRandomDj,
  shouldHideGhostNowPlaying,
  randomDjAnnouncePlan,
  findInsertPosition,
  findUpcomingAnnouncePadIndices,
  announcePadsToSupersede,
  announcePadsForClipUrl,
  clipUrlMatchesQueueUri,
  findUpcomingTrackPositionInItems,
  songMatchKey,
  formatZoneTopology,
  interleave,
  findCompanionDjTtsUri,
  isDjVoiceUri,
  isDjSilenceUri,
  queueTrackGenreFields,
  queueTrackFromPlaylist,
  visibleUpcomingQueueItems,
  upcomingGenreHintFromQueueItems,
} from "./sonos-queue-policy.js";

export {
  makeCachedReader,
  GROUPS_TTL_MS,
  NOW_PLAYING_TTL_MS,
  SNAPSHOT_TTL_MS,
} from "./sonos-cache.js";

export {
  getManager,
  resolveCoordinator,
  resolveGroup,
  isNotCoordinatorError,
  isTransportRefusalError,
  resetSonosManager,
  closeSonosManager,
  resolveRegion,
} from "./sonos-core.js";

export {
  getNowPlaying,
  getNowPlayingFresh,
  getTransportTick,
  peekCoordinatorTransport,
  waitForCoordinatorTransport,
  holdAnnounceNowPlaying,
  buildDjNowPlayingSnapshot,
  buildIdleNowPlayingSnapshot,
  holdIdleNowPlaying,
  idleHoldIsLive,
  idleNowPlayingHoldForTests,
  idleHoldShouldYieldTo,
  NOW_PLAYING_IDLE_HOLD_MS,
  NOW_PLAYING_IDLE_HOLD_MAX_MS,
  resetAnnounceNowPlayingHoldForTests,
  announceNowPlayingHoldForTests,
  lastMusicNowPlayingForTests,
  rememberLastMusicNowPlayingForTests,
  announceHoldIsLive,
  announceHoldShouldYieldTo,
  shouldPreserveAnnounceHoldOnPlay,
  getQueueList,
  listGroups,
  getQueueStatus,
  invalidateSonosSnapshots,
  onSonosSnapshotsInvalidated,
  findUpcomingTrackPosition,
} from "./sonos-snapshots.js";

export {
  play,
  pause,
  pausePlayback,
  resumeQueuePlayback,
  next,
  advanceQueueTrack,
  previous,
  toggleShuffle,
  toggleMute,
  getAnnouncePlaybackContext,
  ensureOrderedPlayModeOn,
} from "./sonos-transport.js";

export {
  getGroupVolume,
  setGroupVolume,
  setGroupVolumeFast,
  volumeUp,
  volumeDown,
  getCachedGroupVolume,
  seedGroupVolumeForDisplay,
  resolveVolumeForDisplay,
  volumeGetPayload,
} from "./sonos-volume.js";

export {
  pauseQueueTrim,
  trimPlayedTracks,
  addTrackToQueue,
  addSetRequestToQueue,
  readLiveQueueForInsert,
  SET_REQUEST_SIZE,
  filterSetRequestTracks,
  addPlaylistToQueue,
  enqueueMeta,
  enqueueHttpAudio,
  insertAnnounceClip,
  parkAnnounceRamp,
  completeParkedAnnounce,
  releaseParkedRamp,
  removeQueueTrack,
  removeUpcomingAnnouncePads,
  removeUpcomingFillerTracks,
  ensureShoutLeadBuffer,
  reorderQueueTrack,
  clearQueue,
} from "./sonos-queue-mutations.js";

export {
  SHOUT_LEAD_BUFFER_SEC,
  IMMINENT_ANNOUNCE_PAUSE_SEC,
  TRACK_END_ANNOUNCE_HOLD_SEC,
  ANNOUNCE_RAMP_PARK_SEC,
  ANNOUNCE_RAMP_RESTART_MAX_SEC,
  needsShoutLeadBuffer,
  shouldPauseForImminentAnnounce,
  shouldHoldAtTrackEndForAnnounce,
  shouldParkOnRampForAnnounce,
  shouldSeekRampNow,
  findShoutBufferTrackNumber,
  requestPosAfterShoutBuffer,
} from "./shout-lead-buffer.js";

export {
  listRooms,
  selectGroup,
  groupAll,
  joinSpeakerToTarget,
  leaveSpeakerGroup,
  ungroupAll,
  isKnownSonosHost,
} from "./sonos-groups.js";

export {
  addRandomFromPlaylists,
  planRandomFromPlaylists,
  enqueueRandomBatch,
} from "./sonos-random.js";
