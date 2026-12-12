import { useEffect, useState } from "react";
import type { Track } from "../../shared/types/track";
import { TrackTable } from "../components/TrackTable";
import { ipc } from "../ipc/client";
import { plural } from "../lib/format";

/**
 * Loved: the tracks the user explicitly kept. Stored in the
 * `favorites` table, so it survives restarts and a track going missing — unloving is always
 * available from the row menu, and the rail count comes from library stats.
 */
export function LovedView() {
  const [tracks, setTracks] = useState<Track[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let alive = true;
    void ipc.favorites
      .list(0, 500)
      .then((page) => {
        if (alive) setTracks(page.items);
      })
      .catch((caught: unknown) => {
        if (alive) setError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      alive = false;
    };
  }, [reloadToken]);

  return (
    <main className="stage">
      <div className="page-head">
        <div>
          <div className="eyebrow">Library</div>
          <h1 className="page-title">Loved</h1>
          <div className="page-meta">
            <span>{tracks === null ? "—" : plural(tracks.length, "track")}</span>
          </div>
        </div>
      </div>

      {error !== null ? (
        <div className="stage-empty">
          <div className="es-title">The Loved list could not be read</div>
          <p className="es-sub">{error}</p>
        </div>
      ) : tracks === null ? (
        <div className="table" aria-busy="true">
          <div className="rows-static">
            {Array.from({ length: 6 }, (_, index) => (
              <div className="row" key={index}>
                <span className="cell-idx" />
                <div className="cell-main">
                  <span className="skel" style={{ width: 32, height: 32, borderRadius: 3 }} />
                  <div className="titles">
                    <span className="skel" style={{ width: 150 }} />
                    <span className="skel" style={{ width: 90, opacity: 0.7 }} />
                  </div>
                </div>
                <div className="cell-album" />
                <div className="cell-dur" />
                <div className="cell-more" />
              </div>
            ))}
          </div>
        </div>
      ) : tracks.length === 0 ? (
        <div className="stage-empty">
          <div className="es-title">Nothing loved yet</div>
          <p className="es-sub">Use a track’s menu to keep it here.</p>
        </div>
      ) : (
        <TrackTable
          tracks={tracks}
          sessionKey="loved"
          onToggleFavorite={() => setReloadToken((token) => token + 1)}
          onLibraryChanged={() => setReloadToken((token) => token + 1)}
        />
      )}
    </main>
  );
}
