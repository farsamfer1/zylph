import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../../../src/main/db/migrate";
import {
  PLAY_COUNT_MIN_MS,
  listMostPlayedTracks,
  listRecentTracks,
  recordPlay,
} from "../../../src/main/db/queries/history";
import { openMemoryDatabase, type DatabaseHandle } from "../../../src/main/db/open";
import { seedRoot, seedTrack } from "../../fixtures/dbSeed";

/**
 * Play history: every finished session is written, only a real
 * play moves the aggregates, and the two read queries order by what they promise.
 */

const T0 = 1_700_000_000_000;

describe("play history", () => {
  let db: DatabaseHandle;
  let rootId: number;
  let alpha: number;
  let beta: number;
  let gamma: number;

  beforeEach(() => {
    db = openMemoryDatabase();
    migrate(db);
    rootId = seedRoot(db, { path: "/music" });
    alpha = seedTrack(db, { rootId, path: "/music/a.flac", title: "Alpha", durationMs: 200_000 });
    beta = seedTrack(db, { rootId, path: "/music/b.flac", title: "Beta", durationMs: 200_000 });
    gamma = seedTrack(db, { rootId, path: "/music/c.flac", title: "Gamma", durationMs: 200_000 });
  });

  afterEach(() => db.close());

  const count = (trackId: number): number =>
    Number(db.prepare<{ play_count: number }>("SELECT play_count FROM tracks WHERE id = :trackId").get({ trackId })?.play_count ?? 0);

  const historyRows = (): number =>
    Number(db.prepare<{ n: number }>("SELECT count(*) AS n FROM play_history").get()?.n ?? 0);

  it("writes history for a skipped play without counting it", () => {
    const result = recordPlay(db, {
      trackId: alpha,
      playedAt: T0,
      msPlayed: 5_000,
      completed: false,
      source: "library",
    });
    expect(result).toMatchObject({ recorded: true, countsAsPlay: false, playCount: 0, lastPlayedAt: null });
    expect(historyRows()).toBe(1);
    expect(count(alpha)).toBe(0);
  });

  it("counts a play at the threshold, and a completed one regardless of length", () => {
    const short = recordPlay(db, {
      trackId: alpha,
      playedAt: T0,
      msPlayed: PLAY_COUNT_MIN_MS,
      completed: false,
      source: "album",
    });
    expect(short).toMatchObject({ countsAsPlay: true, playCount: 1, lastPlayedAt: T0 });

    const completed = recordPlay(db, {
      trackId: beta,
      playedAt: T0 + 1_000,
      msPlayed: 900,
      completed: true,
      source: "queue",
    });
    expect(completed).toMatchObject({ countsAsPlay: true, playCount: 1, lastPlayedAt: T0 + 1_000 });
    expect(historyRows()).toBe(2);
    expect(count(beta)).toBe(1);
  });

  it("drops a play for a track that left the index instead of inventing a row", () => {
    const result = recordPlay(db, {
      trackId: 9_999,
      playedAt: T0,
      msPlayed: 60_000,
      completed: true,
      source: "search",
    });
    expect(result).toEqual({ recorded: false, countsAsPlay: false, playCount: 0, lastPlayedAt: null });
    expect(historyRows()).toBe(0);
  });

  it("lists recent tracks once per track, newest play first, excluding missing", () => {
    recordPlay(db, { trackId: alpha, playedAt: T0 + 10, msPlayed: 1_000, completed: false, source: "library" });
    recordPlay(db, { trackId: beta, playedAt: T0 + 20, msPlayed: 1_000, completed: false, source: "library" });
    recordPlay(db, { trackId: alpha, playedAt: T0 + 30, msPlayed: 1_000, completed: false, source: "library" });

    expect(listRecentTracks(db, { limit: 10 }).map((track) => track.id)).toEqual([alpha, beta]);

    db.prepare("UPDATE tracks SET missing = 1 WHERE id = :id").run({ id: beta });
    expect(listRecentTracks(db, { limit: 10 }).map((track) => track.id)).toEqual([alpha]);
  });

  it("lists most played by count, and honours the since window", () => {
    recordPlay(db, { trackId: alpha, playedAt: T0, msPlayed: 0, completed: true, source: "library" });
    recordPlay(db, { trackId: alpha, playedAt: T0 + 1, msPlayed: 0, completed: true, source: "library" });
    recordPlay(db, { trackId: gamma, playedAt: Date.now() - 1_000, msPlayed: 0, completed: true, source: "library" });
    recordPlay(db, { trackId: beta, playedAt: T0 + 2, msPlayed: 0, completed: true, source: "library" });

    expect(listMostPlayedTracks(db, { limit: 10 }).map((track) => track.id)).toEqual([alpha, gamma, beta]);

    const recent = listMostPlayedTracks(db, { limit: 10, sinceDays: 1 }).map((track) => track.id);
    expect(recent).toEqual([gamma]);
  });

  it("clamps the limit and tolerates an empty history", () => {
    expect(listRecentTracks(db, { limit: 0 })).toEqual([]);
    expect(listMostPlayedTracks(db, { limit: 0 })).toEqual([]);
    expect(listRecentTracks(db, { limit: 10 })).toEqual([]);
  });
});
