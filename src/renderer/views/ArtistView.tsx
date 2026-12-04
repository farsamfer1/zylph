import { useEffect, useState } from "react";
import type { ArtistDetail } from "../../shared/types/artist";
import { ipc } from "../ipc/client";
import { plural } from "../lib/format";
import { useUiStore } from "../stores/uiStore";
import { AlbumCard, AlbumGridSkeleton, VIEW_CSS } from "./AlbumsView";

/**
 * Artist detail: the header states who this is and how much of the library they account for,
 * then their albums as the same shelf used everywhere else. No biography, no top-tracks strip.
 */

type ArtistState =
  | { status: "loading" }
  | { status: "missing" }
  | { status: "ready"; artist: ArtistDetail }
  | { status: "error"; message: string };

function HeadSkeleton() {
  return (
    <div className="page-head">
      <div>
        <div className="eyebrow">Library</div>
        <span className="skel" style={{ display: "block", width: 248, height: 28, marginTop: 6 }} />
        <div className="page-meta">
          <span className="skel" style={{ width: 148 }} />
        </div>
      </div>
    </div>
  );
}

export function ArtistView({ artistId }: { artistId: number }) {
  const navigate = useUiStore((state) => state.navigate);
  const [state, setState] = useState<ArtistState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setState({ status: "loading" });
    void ipc.artists
      .get(artistId)
      .then((detail) => {
        if (!alive) return;
        setState(detail === null ? { status: "missing" } : { status: "ready", artist: detail });
      })
      .catch((cause: unknown) => {
        if (alive) {
          setState({ status: "error", message: cause instanceof Error ? cause.message : String(cause) });
        }
      });
    return () => {
      alive = false;
    };
  }, [artistId, attempt]);

  if (state.status === "error" || state.status === "missing") {
    return (
      <main className="stage">
        <style>{VIEW_CSS}</style>
        <div className="stage-empty">
          <div className="es-title">
            {state.status === "missing" ? "This artist is not in the library" : "The artist could not be read"}
          </div>
          <p className="es-sub">
            {state.status === "missing"
              ? "A rescan may have dropped the credit. The list still has the rest."
              : state.message}
          </p>
          <div className="es-actions">
            {state.status === "missing" ? (
              <button className="btn btn-ghost" onClick={() => navigate({ kind: "artists" })}>
                All artists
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
        <HeadSkeleton />
        <AlbumGridSkeleton count={6} />
      </main>
    );
  }

  const artist = state.artist;

  return (
    <main className="stage">
      <style>{VIEW_CSS}</style>

      <div className="page-head">
        <div>
          <div className="eyebrow">Library</div>
          <h1 className="page-title">{artist.name}</h1>
          <div className="page-meta">
            <span>{plural(artist.albumCount, "album")}</span>
            <span className="sep">/</span>
            <span>{plural(artist.trackCount, "track")}</span>
          </div>
        </div>
      </div>

      {artist.albums.length === 0 ? (
        <div className="stage-empty">
          <div className="es-title">No albums for this artist</div>
          <p className="es-sub">
            Their tracks are credited here, but none of them are attached to an album in your
            files&rsquo; tags.
          </p>
          <div className="es-actions">
            <button className="btn btn-ghost" onClick={() => navigate({ kind: "artists" })}>
              All artists
            </button>
          </div>
        </div>
      ) : (
        <div className="album-grid">
          {artist.albums.map((album) => (
            <AlbumCard key={album.id} album={album} showArtist={false} />
          ))}
        </div>
      )}
    </main>
  );
}
