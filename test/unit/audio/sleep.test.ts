/**
 * Sleep timer decisions are pure functions over a minimal playback snapshot: no engine,
 * no React, no zustand, no timers. The store only wires these to the player subscription.
 */
import { describe, expect, it } from "vitest";
import {
  SLEEP_TRACK_END_THRESHOLD_MS,
  albumAnchorFor,
  isSleepPlaybackStopped,
  shouldStopForAlbum,
  shouldStopForTrack,
  type PlaybackSnapshotLike,
  type SleepAlbumAnchor,
} from "../../../src/renderer/stores/sleepStore";

const DURATION_MS = 200_000;
const ANCHOR: SleepAlbumAnchor = { trackId: 7, albumTitle: "Album A" };

function snapshot(overrides: Partial<PlaybackSnapshotLike> = {}): PlaybackSnapshotLike {
  return {
    status: "playing",
    trackId: 1,
    albumTitle: "Album A",
    durationMs: DURATION_MS,
    positionMs: 0,
    ...overrides,
  };
}

describe("shouldStopForTrack", () => {
  it("uses a 500 ms window before the end", () => {
    expect(SLEEP_TRACK_END_THRESHOLD_MS).toBe(500);
  });

  it("fires within the last 500 ms of a playing track", () => {
    expect(shouldStopForTrack(snapshot({ positionMs: DURATION_MS - 500 }))).toBe(true);
    expect(shouldStopForTrack(snapshot({ positionMs: DURATION_MS - 1 }))).toBe(true);
    expect(shouldStopForTrack(snapshot({ positionMs: DURATION_MS }))).toBe(true);
  });

  it("does not fire one tick early (2 s still remaining)", () => {
    expect(shouldStopForTrack(snapshot({ positionMs: DURATION_MS - 2_000 }))).toBe(false);
    expect(shouldStopForTrack(snapshot({ positionMs: DURATION_MS - 501 }))).toBe(false);
  });

  it("only fires while playing", () => {
    const nearEnd = DURATION_MS - 100;
    expect(shouldStopForTrack(snapshot({ status: "paused", positionMs: nearEnd }))).toBe(false);
    expect(shouldStopForTrack(snapshot({ status: "loading", positionMs: nearEnd }))).toBe(false);
    expect(shouldStopForTrack(snapshot({ status: "idle", positionMs: 0 }))).toBe(false);
    expect(shouldStopForTrack(snapshot({ status: "ended", positionMs: DURATION_MS }))).toBe(false);
  });

  it("does not fire when the duration is unknown", () => {
    expect(shouldStopForTrack(snapshot({ durationMs: 0, positionMs: 0 }))).toBe(false);
    expect(shouldStopForTrack(snapshot({ durationMs: 0, positionMs: 10_000 }))).toBe(false);
  });
});

describe("shouldStopForAlbum", () => {
  it("fires when a playing snapshot belongs to another album", () => {
    expect(shouldStopForAlbum(snapshot({ trackId: 8, albumTitle: "Album B" }), ANCHOR)).toBe(true);
    expect(shouldStopForAlbum(snapshot({ trackId: 7, albumTitle: "Album B" }), ANCHOR)).toBe(true);
  });

  it("keeps playing through the next track of the same album", () => {
    expect(shouldStopForAlbum(snapshot({ trackId: 8, albumTitle: "Album A" }), ANCHOR)).toBe(false);
  });

  it("does not fire on an unknown album on either side", () => {
    expect(shouldStopForAlbum(snapshot({ trackId: 8, albumTitle: null }), ANCHOR)).toBe(false);
    expect(
      shouldStopForAlbum(snapshot({ trackId: 8, albumTitle: "Album B" }), {
        trackId: 7,
        albumTitle: null,
      }),
    ).toBe(false);
  });

  it("stays quiet until the first playing snapshot supplies an anchor", () => {
    // Anchor null means "nothing playing was armed yet": the store waits, then anchors.
    expect(shouldStopForAlbum(snapshot({ trackId: 8, albumTitle: "Album B" }), null)).toBe(false);
  });

  it("only fires while playing", () => {
    const changed = { trackId: 8, albumTitle: "Album B" };
    expect(shouldStopForAlbum(snapshot({ ...changed, status: "paused" }), ANCHOR)).toBe(false);
    expect(shouldStopForAlbum(snapshot({ ...changed, status: "loading" }), ANCHOR)).toBe(false);
    expect(shouldStopForAlbum(snapshot({ ...changed, status: "ended" }), ANCHOR)).toBe(false);
  });
});

describe("album anchors", () => {
  it("anchors a playing snapshot from its track and album", () => {
    expect(albumAnchorFor(snapshot({ trackId: 4, albumTitle: "Album D" }))).toEqual({
      trackId: 4,
      albumTitle: "Album D",
    });
    expect(albumAnchorFor(snapshot({ status: "paused", trackId: 4, albumTitle: "Album D" }))).toEqual({
      trackId: 4,
      albumTitle: "Album D",
    });
  });

  it("refuses to anchor a trackless or finished snapshot", () => {
    expect(albumAnchorFor(snapshot({ trackId: null }))).toBeNull();
    expect(albumAnchorFor(snapshot({ status: "idle", trackId: null }))).toBeNull();
    expect(albumAnchorFor(snapshot({ status: "ended" }))).toBeNull();
  });

  it("treats idle and ended playback as stopped, everything else as live", () => {
    expect(isSleepPlaybackStopped({ status: "idle" })).toBe(true);
    expect(isSleepPlaybackStopped({ status: "ended" })).toBe(true);
    expect(isSleepPlaybackStopped({ status: "playing" })).toBe(false);
    expect(isSleepPlaybackStopped({ status: "paused" })).toBe(false);
    expect(isSleepPlaybackStopped({ status: "loading" })).toBe(false);
    expect(isSleepPlaybackStopped({ status: "error" })).toBe(false);
  });
});
