import { useEffect, useState } from "react";
import type { ArtistSummary } from "../../shared/types/artist";
import { ipc } from "../ipc/client";
import { plural } from "../lib/format";
import { useLibrary } from "../stores/libraryStore";
import { useUiStore } from "../stores/uiStore";
import { VIEW_CSS } from "./AlbumsView";

/**
 * Artists: a plain list. No invented avatars, no monograms, no genre colour — the name on the
 * left and the two counts on the right are the whole row, and the row is a button like every
 * other browse target.
 */

/** Screen-local: counts align to the right edge, rows get the same hairline as the table. */
const LIST_CSS = `
  .artist-list .result-row { justify-content: space-between; box-shadow: 0 1px 0 var(--rule-soft); }
  .artist-list .result-counts { flex: none; padding-left: var(--s-3); font-variant-numeric: tabular-nums; }
`;

type ArtistsState =
  | { status: "loading" }
  | { status: "ready"; artists: ArtistSummary[]; total: number }
  | { status: "error"; message: string };

const artistCounts = (artist: ArtistSummary): string =>
  `${plural(artist.albumCount, "album")} · ${plural(artist.trackCount, "track")}`;

export function ArtistsView() {
  const navigate = useUiStore((state) => state.navigate);
  const roots = useLibrary((state) => state.roots);
  const addFolder = useLibrary((state) => state.addFolder);
  const rescan = useLibrary((state) => state.rescan);
  const notice = useLibrary((state) => state.notice);
  const scan = useLibrary((state) => state.scan);
  // A finished scan is the only moment the catalogue changes underneath an open list.
  const lastScanAt = useLibrary((state) => state.stats?.lastScanAt ?? null);
  const [state, setState] = useState<ArtistsState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setState({ status: "loading" });
    void ipc.artists
      .list({ offset: 0, limit: 500 })
      .then((page) => {
        if (alive) setState({ status: "ready", artists: page.items, total: page.total });
      })
      .catch((cause: unknown) => {
        if (alive) {
          setState({ status: "error", message: cause instanceof Error ? cause.message : String(cause) });
        }
      });
    return () => {
      alive = false;
    };
  }, [attempt, lastScanAt]);

  const scanning = scan?.state === "running" || scan?.state === "cancelling";
  const catalogueAction =
    roots.length === 0 ? (
      <button className="btn btn-primary" onClick={() => void addFolder()}>
        Add folder
      </button>
    ) : (
      <button className="btn btn-ghost" onClick={() => void rescan()} disabled={scanning} aria-busy={scanning}>
        {scanning ? "Scanning" : "Rescan"}
      </button>
    );

  return (
    <main className="stage">
      <style>{VIEW_CSS}</style>
      <style>{LIST_CSS}</style>

      <div className="page-head">
        <div>
          <div className="eyebrow">Library</div>
          <h1 className="page-title">Artists</h1>
          {state.status === "ready" && state.total > 0 ? (
            <div className="page-meta">
              <span>{plural(state.total, "artist")}</span>
            </div>
          ) : null}
        </div>
      </div>

      {notice ? (
        <p className="page-notice" role="status">
          {notice}
        </p>
      ) : null}

      {state.status === "error" ? (
        <div className="stage-empty">
          <div className="es-title">The artists could not be read</div>
          <p className="es-sub">{state.message}</p>
          <div className="es-actions">
            <button className="btn btn-ghost" onClick={() => setAttempt((value) => value + 1)}>
              Try again
            </button>
          </div>
        </div>
      ) : state.status === "loading" ? (
        <div className="search-results artist-list" aria-busy="true" aria-hidden="true">
          {Array.from({ length: 10 }, (_, index) => (
            <div className="result-row" key={index}>
              <span className="skel" style={{ width: 156 + (index % 4) * 22 }} />
              <span className="skel" style={{ width: 104, opacity: 0.7 }} />
            </div>
          ))}
        </div>
      ) : state.artists.length === 0 ? (
        <div className="stage-empty">
          <div className="es-title">No artists yet</div>
          <p className="es-sub">
            Zylph lists the artists credited in your files. Point it at a folder and they appear
            here with their album and track counts.
          </p>
          <div className="es-actions">{catalogueAction}</div>
        </div>
      ) : (
        <div className="search-results">
          <div className="result-list artist-list">
            {state.artists.map((artist) => (
              <button
                key={artist.id}
                type="button"
                className="result-row"
                onClick={() => navigate({ kind: "artist", artistId: artist.id })}
              >
                <span className="result-text">
                  <span className="t-title">{artist.name}</span>
                </span>
                <span className="t-sub result-counts">{artistCounts(artist)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </main>
  );
}
