import { useEffect, useState } from "react";
import { Cover } from "../components/Cover";
import type { AlbumSummary } from "../../shared/types/album";
import { ipc } from "../ipc/client";
import { plural } from "../lib/format";
import { useLibrary } from "../stores/libraryStore";
import { useUiStore } from "../stores/uiStore";

/**
 * The album shelf: covers first, chrome quiet. Cards are real buttons (Enter/Space work
 * everywhere), the copy line is data only, and every card opens its album on the same route
 * the rest of the app uses. Geometry lives in app.css (`.album-grid`, `.album-card`).
 */

/**
 * Screen-local only: the skeleton pulse, the missing button focus ring, and the card meta
 * rhythm. `artist · year · N tracks` cannot fit one 180px line without an ellipsis that eats
 * the track count, so the card stacks it: artist on the first line, `year · N tracks` on the
 * second. Same data, same order, no clipped words.
 */
export const VIEW_CSS = `
  .album-grid .cover-sk { animation: skel 1.6s ease-in-out infinite; }
  @media (prefers-reduced-motion: reduce) { .album-grid .cover-sk { animation: none; opacity: .7; } }
  .stage .btn:focus-visible { outline: 2px solid var(--amber-hi); outline-offset: 2px; }
  .album-grid .album-meta { display: flex; flex-direction: column; gap: 1px; }
  .album-grid .album-meta-line { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
`;

type ShelfState =
  | { status: "loading" }
  | { status: "ready"; albums: AlbumSummary[]; total: number }
  | { status: "error"; message: string };

/** "Nils Frahm" over "2018 · 8 tracks" — every part comes from the album row. */
const albumMeta = (album: AlbumSummary, showArtist: boolean): string[] => {
  const detail = [
    album.year === null ? null : String(album.year),
    plural(album.trackCount, "track"),
  ].filter((part): part is string => part !== null);
  return showArtist ? [album.albumArtistName ?? "Unknown artist", detail.join(" · ")] : [detail.join(" · ")];
};

export function AlbumCard({ album, showArtist = true }: { album: AlbumSummary; showArtist?: boolean }) {
  const navigate = useUiStore((state) => state.navigate);
  return (
    <button
      type="button"
      className="album-card"
      onClick={() => navigate({ kind: "album", albumId: album.id })}
    >
      <Cover className="album-cover" artId={album.artId} seedId={album.id} loading="lazy" />
      <span className="album-name">{album.title}</span>
      <span className="album-meta">
        {albumMeta(album, showArtist).map((line, index) => (
          <span className="album-meta-line" key={index}>
            {line}
          </span>
        ))}
      </span>
    </button>
  );
}

/** The shelf's loading geometry: real card, real cover square, two text lines. */
export function AlbumGridSkeleton({ count = 10 }: { count?: number }) {
  return (
    <div className="album-grid" aria-busy="true" aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <div className="album-card" key={index}>
          <div className="album-cover cover-sk" />
          <span className="skel" style={{ width: `${74 - (index % 3) * 12}%`, height: 11 }} />
          <span className="skel" style={{ width: "52%", height: 10, opacity: 0.7 }} />
        </div>
      ))}
    </div>
  );
}

export function AlbumsView() {
  const roots = useLibrary((state) => state.roots);
  const addFolder = useLibrary((state) => state.addFolder);
  const rescan = useLibrary((state) => state.rescan);
  const notice = useLibrary((state) => state.notice);
  const scan = useLibrary((state) => state.scan);
  // A finished scan is the only moment the catalogue changes underneath an open shelf.
  const lastScanAt = useLibrary((state) => state.stats?.lastScanAt ?? null);
  const [state, setState] = useState<ShelfState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setState({ status: "loading" });
    void ipc.albums
      .list({ offset: 0, limit: 500, sort: { field: "title", dir: "asc" } })
      .then((page) => {
        if (alive) setState({ status: "ready", albums: page.items, total: page.total });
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

      <div className="page-head">
        <div>
          <div className="eyebrow">Library</div>
          <h1 className="page-title">Albums</h1>
          {state.status === "ready" && state.total > 0 ? (
            <div className="page-meta">
              <span>{plural(state.total, "album")}</span>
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
          <div className="es-title">The albums could not be read</div>
          <p className="es-sub">{state.message}</p>
          <div className="es-actions">
            <button className="btn btn-ghost" onClick={() => setAttempt((value) => value + 1)}>
              Try again
            </button>
          </div>
        </div>
      ) : state.status === "loading" ? (
        <AlbumGridSkeleton />
      ) : state.albums.length === 0 ? (
        <div className="stage-empty">
          <div className="es-title">No albums yet</div>
          <p className="es-sub">
            Zylph groups the tracks it finds into albums from their tags. Point it at a folder
            and the covers land here.
          </p>
          <div className="es-actions">{catalogueAction}</div>
        </div>
      ) : (
        <div className="album-grid">
          {state.albums.map((album) => (
            <AlbumCard key={album.id} album={album} />
          ))}
        </div>
      )}
    </main>
  );
}
