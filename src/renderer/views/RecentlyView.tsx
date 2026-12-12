import { useEffect, useState } from "react";
import type { Track } from "../../shared/types/track";
import { TrackTable } from "../components/TrackTable";
import { ipc } from "../ipc/client";
import { plural } from "../lib/format";

/**
 * Recently played: the tracks the user actually listened to, newest first. Backed by
 * `play_history`, not by a local array that dies with the app.
 * Plays only appear once a session finished, so the list never shows a track you bounced off
 * after a second — that is what the play-count threshold is for.
 */

export function RecentlyView() {
  const [tab, setTab] = useState<"recent" | "most">("recent");
  const [recent, setRecent] = useState<Track[] | null>(null);
  const [most, setMost] = useState<Track[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let alive = true;
    void Promise.all([ipc.history.listRecent(200), ipc.history.listMostPlayed(200)])
      .then(([recentTracks, mostTracks]) => {
        if (!alive) return;
        setRecent(recentTracks);
        setMost(mostTracks);
      })
      .catch((caught: unknown) => {
        if (alive) setError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      alive = false;
    };
  }, [reloadToken]);

  const tracks = tab === "recent" ? recent : most;

  return (
    <main className="stage">
      <div className="page-head">
        <div>
          <div className="eyebrow">Library</div>
          <h1 className="page-title">Recently played</h1>
          <div className="page-meta">
            <span>{tracks === null ? "—" : plural(tracks.length, "track")}</span>
          </div>
        </div>
      </div>

      <div className="chips">
        <button
          className={tab === "recent" ? "chip is-on" : "chip"}
          aria-pressed={tab === "recent"}
          onClick={() => setTab("recent")}
        >
          Recent
        </button>
        <button
          className={tab === "most" ? "chip is-on" : "chip"}
          aria-pressed={tab === "most"}
          onClick={() => setTab("most")}
        >
          Most played
        </button>
      </div>

      {error !== null ? (
        <div className="stage-empty">
          <div className="es-title">Play history could not be read</div>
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
                    <span className="skel" style={{ width: 160 }} />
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
          <div className="es-title">{tab === "recent" ? "Nothing played yet" : "No counted plays yet"}</div>
          <p className="es-sub">
            {tab === "recent"
              ? "Tracks appear here once a play finishes."
              : "A play counts once a track finishes or passes thirty seconds."}
          </p>
        </div>
      ) : (
        <TrackTable
          tracks={tracks}
          sessionKey={`history-${tab}`}
          showPlayCount={tab === "most"}
          onLibraryChanged={() => setReloadToken((token) => token + 1)}
        />
      )}
    </main>
  );
}
