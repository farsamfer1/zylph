import { useEffect, useState } from "react";
import { Cover } from "../components/Cover";
import type { AlbumDetail } from "../../shared/types/album";
import { TrackTable } from "../components/TrackTable";
import { ipc } from "../ipc/client";
import { formatSpan, plural } from "../lib/format";
import { usePlayerStore } from "../stores/playerStore";
import { useUiStore } from "../stores/uiStore";
import { VIEW_CSS } from "./AlbumsView";

/**
 * Album detail. Composition: 216px cover on the flat canvas,
 * type does the hierarchy, nothing behind the header. Play starts the record in track order;
 * Shuffle is the same queue with shuffle latched on. The tracklist reuses TrackTable with the
 * album column dropped — repeating "All Melody" on every row of All Melody is noise.
 */

const HERO_CSS = `
  .hero-art.sk-art { background: var(--raise); box-shadow: inset 0 0 0 1px var(--rule-soft); }
  /* On an album's own page the album column is gone, so drop the per-row artist credit too:
     twenty rows of the same name is noise, not information. */
  .stage .table-narrow .t-sub { display: none; }
`;

type AlbumState =
  | { status: "loading" }
  | { status: "missing" }
  | { status: "ready"; album: AlbumDetail }
  | { status: "error"; message: string };

function HeroSkeleton() {
  return (
    <div className="hero">
      <div className="hero-body">
        <div className="hero-art sk-art" aria-hidden />
        <div className="hero-text" aria-hidden>
          <span className="skel" style={{ width: 84 }} />
          <span className="skel" style={{ width: 292, height: 38, marginTop: 12 }} />
          <span className="skel" style={{ width: 232, marginTop: 14 }} />
          <div className="hero-actions">
            <span className="skel" style={{ width: 92, height: 33, borderRadius: 8 }} />
            <span className="skel" style={{ width: 116, height: 33, borderRadius: 8 }} />
          </div>
        </div>
      </div>
    </div>
  );
}

function TracklistSkeleton() {
  return (
    <div className="table table-narrow" aria-busy="true" aria-hidden="true">
      <div className="thead">
        <span className="num">#</span>
        <span>Title</span>
        <span className="end">Time</span>
        <span />
      </div>
      <div className="rows-static">
        {Array.from({ length: 8 }, (_, index) => (
          <div className="row" key={index}>
            <span className="cell-idx">
              <span className="skel" style={{ width: 12, marginLeft: "auto" }} />
            </span>
            <div className="cell-main">
              <div className="titles">
                <span className="skel" style={{ width: 180 - (index % 3) * 26 }} />
              </div>
            </div>
            <div className="cell-dur">
              <span className="skel" style={{ width: 28, marginLeft: "auto" }} />
            </div>
            <div className="cell-more" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function AlbumView({ albumId }: { albumId: number }) {
  const navigate = useUiStore((state) => state.navigate);
  const [state, setState] = useState<AlbumState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setState({ status: "loading" });
    void ipc.albums
      .get(albumId)
      .then((detail) => {
        if (!alive) return;
        setState(detail === null ? { status: "missing" } : { status: "ready", album: detail });
      })
      .catch((cause: unknown) => {
        if (alive) {
          setState({ status: "error", message: cause instanceof Error ? cause.message : String(cause) });
        }
      });
    return () => {
      alive = false;
    };
  }, [albumId, attempt]);

  const play = (shuffle: boolean): void => {
    if (state.status !== "ready" || state.album.tracks.length === 0) return;
    const player = usePlayerStore.getState();
    player.setShuffle(shuffle);
    void player.playTracks(state.album.tracks, 0, "album");
  };

  if (state.status === "error" || state.status === "missing") {
    return (
      <main className="stage">
        <style>{VIEW_CSS}</style>
        <div className="stage-empty">
          <div className="es-title">
            {state.status === "missing" ? "This album is not in the library" : "The album could not be read"}
          </div>
          <p className="es-sub">
            {state.status === "missing"
              ? "It may have been removed by a rescan. The shelf still has the rest."
              : state.message}
          </p>
          <div className="es-actions">
            {state.status === "missing" ? (
              <button className="btn btn-ghost" onClick={() => navigate({ kind: "albums" })}>
                All albums
              </button>
            ) : (
              <button className="btn btn-ghost" onClick={() => setAttempt((value) => value + 1)}>
                Try again
              </button>
            )}
          </div>
        </div>
      </main>
    );
  }

  if (state.status === "loading") {
    return (
      <main className="stage" aria-busy="true">
        <style>{VIEW_CSS}</style>
        <style>{HERO_CSS}</style>
        <HeroSkeleton />
        <TracklistSkeleton />
      </main>
    );
  }

  const album = state.album;
  const empty = album.tracks.length === 0;

  return (
    <main className="stage">
      <style>{VIEW_CSS}</style>
      <style>{HERO_CSS}</style>

      <div className="hero">
        <div className="hero-body">
          <Cover
            className="hero-art"
            artId={album.artId}
            seedId={album.id}
            alt={`${album.title} cover art`}
          />

          <div className="hero-text">
            <div className="hero-kicker">
              Album
              {album.year === null ? null : (
                <>
                  <span className="dot" />
                  {album.year}
                </>
              )}
            </div>
            <h1 className="hero-title">{album.title}</h1>
            <div className="hero-sub">
              <b>{album.albumArtistName ?? "Unknown artist"}</b>
              <span className="sep">·</span>
              <span>{plural(album.trackCount, "track")}</span>
              <span className="sep">·</span>
              <span>{formatSpan(album.durationMs)}</span>
            </div>
            <div className="hero-actions">
              <button className="btn btn-primary" onClick={() => play(false)} disabled={empty}>
                <svg className="icon">
                  <use href="#i-play" />
                </svg>
                Play
              </button>
              <button className="btn btn-ghost" onClick={() => play(true)} disabled={empty}>
                <svg className="icon">
                  <use href="#i-shuffle" />
                </svg>
                Shuffle
              </button>
            </div>
          </div>
        </div>
      </div>

      {empty ? (
        <div className="stage-empty">
          <div className="es-title">No playable tracks</div>
          <p className="es-sub">
            Every file on this album is missing from disk. A rescan will pick it up again once the
            files are back.
          </p>
          <div className="es-actions">
            <button className="btn btn-ghost" onClick={() => navigate({ kind: "albums" })}>
              All albums
            </button>
          </div>
        </div>
      ) : (
        <TrackTable
          tracks={album.tracks}
          showAlbum={false}
          onLibraryChanged={() => setAttempt((value) => value + 1)}
        />
      )}
    </main>
  );
}
