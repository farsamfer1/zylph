import { useEffect, useState } from "react";
import type { AppInfo } from "../../shared/ipc";
import type {
  ScanProgress,
  ScanRoot,
  ScanSkipCounts,
  ScanSkipReason,
  ScanStage,
  ScanStatus,
  ScanSummary,
  WatchStatus,
} from "../../shared/types/scan";
import { RootList } from "../components/RootList";
import { ipc } from "../ipc/client";
import { count, formatDuration, formatSpan } from "../lib/format";
import { useLibrary } from "../stores/libraryStore";

/**
 * Folders: the one screen where the user decides what Zylph may read and sees what the index actually contains. Four quiet sections, hairlines between,
 * no cards — the numbers are the interface.
 *
 * Data comes from the library store where it lives there (roots, stats, scan state and the
 * coalesced progress event), and from the roots/scan channels directly for the two actions the
 * store does not model yet: removing a single root and rescanning a single root. Removing a
 * root deletes index rows only (SQLite cascade); files on disk are never touched, which the
 * confirm copy and the e2e spec both pin down.
 *
 * `ipc.client` has no `roots.remove` / `app.info` wrapper, so those two calls go through
 * `window.zylph` directly, as App.tsx already does for bridge-only calls.
 */

export const VIEW_CSS = `
  /* Settings: a two-column ledger at the design width, hairline-separated sections, no cards. */
  .settings {
    flex: 1; min-height: 0; overflow-y: auto;
    padding: 0 var(--gutter) var(--s-10);
  }
  .settings-inner {
    display: flex; align-items: flex-start; gap: var(--s-14);
    max-width: 1040px;
  }
  .set-column { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; }
  .set-column:first-child { flex: 1.12 1 0; }
  .set-section {
    padding: var(--s-6) 0 var(--s-5);
    border-top: 1px solid var(--rule-soft);
  }
  .set-section:first-child { border-top: 0; padding-top: var(--s-1); }
  .set-section > .result-heading { margin-bottom: var(--s-3); }
  /* Below the rail-collapse breakpoint the columns become one scrolling column. */
  @media (max-width: 1080px) {
    .settings-inner { display: block; }
    .set-column + .set-column { margin-top: var(--s-2); }
  }

  .set-note {
    margin: 0; font-size: var(--t-12); color: var(--paper-3);
    letter-spacing: -0.004em; max-width: 62ch;
  }
  .set-note b {
    font-family: var(--font-mono); font-size: var(--t-11);
    font-weight: 500; color: var(--paper-2); letter-spacing: 0;
  }
  .set-note + .set-note { margin-top: 6px; }
  .set-error { margin-bottom: var(--s-3); }

  /* folders */
  .set-roots { display: flex; flex-direction: column; }
  .set-root-group { border-bottom: 1px solid var(--rule-soft); }
  .set-root {
    display: flex; align-items: center; gap: var(--s-4);
    min-height: 56px; padding: 10px 0;
  }
  .set-root-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .set-root-path {
    font-size: var(--t-13); color: var(--paper); letter-spacing: -0.008em;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .set-root-meta {
    display: flex; align-items: center; gap: 6px;
    font-size: var(--t-12); color: var(--paper-3); letter-spacing: -0.004em;
  }
  .set-root-meta b { font-weight: 500; color: var(--paper-2); }
  .set-root-meta .sep { color: var(--paper-4); }
  .set-root-actions { display: flex; align-items: center; gap: var(--s-1); flex: none; }

  .set-action {
    height: 28px; padding: 0 var(--s-2); border-radius: var(--r-4);
    font-size: var(--t-12); font-weight: 500; color: var(--paper-3);
  }
  .set-action:hover:not(:disabled) { background: var(--hover); color: var(--paper); }
  .set-action:focus-visible { outline: 2px solid var(--amber-hi); outline-offset: 2px; }
  .set-danger { color: var(--danger); }
  .set-danger:hover:not(:disabled) { color: var(--danger); background: var(--hover); }

  .set-confirm { display: flex; align-items: center; gap: var(--s-4); padding: 0 0 var(--s-4); }
  .set-confirm p {
    flex: 1; min-width: 0; margin: 0; font-size: var(--t-12);
    color: var(--paper-3); max-width: 52ch;
  }
  .set-confirm p .mono { color: var(--paper-2); font-size: var(--t-11); }
  .set-confirm-actions { display: flex; align-items: center; gap: var(--s-1); flex: none; }

  .set-add { margin-top: var(--s-4); display: flex; gap: var(--s-2); flex-wrap: wrap; }
  .set-root-file {
    font-family: var(--font-mono); font-size: var(--t-10); color: var(--paper-4);
    border: 1px solid var(--rule); border-radius: 2px; padding: 1px 4px; line-height: 1.3;
  }
  .set-empty {
    display: flex; flex-direction: column; align-items: flex-start;
    gap: var(--s-4); padding: var(--s-1) 0 0;
  }
  .set-empty-line { margin: 0; font-size: var(--t-13); color: var(--paper-3); max-width: 54ch; }

  /* scan */
  .set-scan { display: flex; flex-direction: column; gap: var(--s-2); }
  .set-scan-line {
    display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 12px;
    font-size: var(--t-13); color: var(--paper-2);
  }
  .set-live { display: inline-flex; align-items: center; gap: 7px; color: var(--amber); font-weight: 500; }
  .set-live i { width: 5px; height: 5px; border-radius: 50%; background: var(--amber); flex: none; }
  .set-figures {
    margin-left: auto; display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--s-3);
    font-size: var(--t-12); color: var(--paper-3); letter-spacing: -0.004em;
  }
  .set-figures b {
    font-family: var(--font-mono); font-size: var(--t-11);
    font-weight: 500; color: var(--paper-2); letter-spacing: 0;
  }
  .set-recovery {
    margin: 0 0 var(--s-5); padding: var(--s-3) var(--s-4);
    border-left: 2px solid var(--amber); background: var(--raise);
    font-size: var(--t-12); line-height: 1.5; color: var(--paper-2);
    border-radius: 0 var(--r-4) var(--r-4) 0;
  }
  .set-recovery .mono { font-size: 10px; color: var(--paper-3); }
  .set-root-missing { color: var(--amber); }
  .set-root-scanning {
    display: inline-flex; align-items: center; gap: 6px; color: var(--amber);
  }
  .set-root-scanning i {
    width: 5px; height: 5px; border-radius: 50%; background: var(--amber);
  }
  .set-scan-cancel {
    height: 24px; padding: 0 10px; font-size: var(--t-11); align-self: center;
    border-color: var(--rule);
  }
  .set-bar { height: 2px; border-radius: 2px; background: var(--rule); overflow: hidden; margin-top: var(--s-1); }
  .set-bar i { display: block; height: 100%; border-radius: 2px; background: var(--amber); }

  /* stat + about rows */
  .set-stats { margin-top: var(--s-1); }
  .set-stats .srow { height: 33px; }
  .set-stats .lbl { color: var(--paper-3); }
  .set-stats .val { color: var(--paper-2); font-size: var(--t-12); }
  .set-about { margin-top: var(--s-1); }
  .set-wordmark {
    font-family: var(--font-display); font-size: var(--t-22); font-weight: 600;
    letter-spacing: -0.02em; line-height: 1.1; color: var(--paper);
  }
  .set-about-line { margin: var(--s-2) 0 0; font-size: var(--t-13); color: var(--paper-3); max-width: 54ch; }
  .set-about .set-stats { margin-top: var(--s-3); }
  .set-about-path {
    font-family: var(--font-mono); font-size: 10px; letter-spacing: 0;
    max-width: 34ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
`;

const STAGE_LABEL: Record<ScanStage, string> = {
  enumerate: "Finding files",
  diff: "Comparing with the library",
  extract: "Reading tags",
  upsert: "Writing the index",
  prune: "Dropping missing files",
  finalize: "Finishing up",
  done: "Finished",
  cancelled: "Stopped",
  failed: "Failed",
};

const SKIP_REASON_ORDER: readonly ScanSkipReason[] = [
  "unsupported-extension",
  "unreadable",
  "corrupt",
  "no-audio",
  "zero-duration",
];

const SKIP_REASON_LABEL: Record<ScanSkipReason, string> = {
  "unsupported-extension": "unsupported format",
  unreadable: "unreadable",
  corrupt: "damaged",
  "no-audio": "no audio track",
  "zero-duration": "zero length",
};

/** "2 unsupported format, 1 damaged" — only reasons that actually happened. Empty when none. */
const skipBreakdown = (counts: ScanSkipCounts): string =>
  SKIP_REASON_ORDER.filter((reason) => (counts[reason] ?? 0) > 0)
    .map((reason) => `${count(counts[reason] ?? 0)} ${SKIP_REASON_LABEL[reason]}`)
    .join(", ");

/** "Nov 29, 9:53 PM" — absolute, so a paused screenshot stays deterministic. */
const formatWhen = (epochMs: number): string =>
  new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(epochMs);

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function ScanSection({
  scan,
  progress,
  onCancel,
}: {
  scan: ScanStatus | null;
  progress: ScanProgress | null;
  onCancel: () => void;
}) {
  // The progress stream is the freshest truth: a scan can be in flight before (or without)
  // the store's status snapshot catching up, and the screen must never say "idle" mid-scan.
  const running =
    scan?.state === "running" ||
    scan?.state === "cancelling" ||
    progress?.state === "running" ||
    progress?.state === "cancelling";
  const summary: ScanSummary | null = scan?.lastSummary ?? null;
  const total = progress?.filesTotal ?? null;
  const percent =
    progress && total !== null && total > 0
      ? Math.min(100, Math.round((progress.filesProcessed / total) * 100))
      : null;

  if (running) {
    const stage = progress ? STAGE_LABEL[progress.stage] : "Starting";
    return (
      <div className="set-scan">
        <div className="set-scan-line">
          <span className="set-live">
            <i aria-hidden="true" />
            {scan?.state === "cancelling" ? "Stopping" : "Scanning"}
          </span>
          <span className="dim">{stage}</span>
          {scan?.state === "running" ? (
            <button className="btn btn-ghost set-scan-cancel" onClick={onCancel}>
              Stop
            </button>
          ) : null}
          <span className="set-figures">
            {progress ? (
              <>
                <span>
                  <b>{count(progress.filesProcessed)}</b>
                  {total !== null ? (
                    <>
                      {" of "}
                      <b>{count(total)}</b>
                    </>
                  ) : null}{" "}
                  {total === 1 ? "file" : "files"}
                </span>
                <span>
                  <b>{count(progress.tracksAdded)}</b> added
                </span>
                <span>
                  <b>{formatDuration(progress.elapsedMs)}</b> elapsed
                </span>
                {progress.skipped > 0 ? (
                  <span>
                    <b>{count(progress.skipped)}</b> skipped
                  </span>
                ) : null}
              </>
            ) : null}
          </span>
        </div>
        {percent !== null ? (
          <div
            className="set-bar"
            role="progressbar"
            aria-label="Scan progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <i style={{ width: `${percent}%` }} />
          </div>
        ) : null}
        {progress && progress.errorCount > 0 ? (
          <p className="set-note">
            <b>{count(progress.errorCount)}</b> files could not be read
          </p>
        ) : null}
      </div>
    );
  }

  const reasons = summary ? skipBreakdown(summary.skipReasons) : "";
  return (
    <div className="set-scan">
      {summary ? (
        <>
          <div className="set-scan-line">
            <span>{summary.state === "cancelled" ? "Last scan stopped" : "Last scan"}</span>
            <span className="dim">{formatWhen(summary.endedAt)}</span>
            <span className="set-figures">
              <span>
                <b>{count(summary.tracksAdded)}</b> added
              </span>
              <span>
                <b>{count(summary.tracksRemoved)}</b> missing
              </span>
              {summary.skipped > 0 ? (
                <span>
                  <b>{count(summary.skipped)}</b> skipped
                </span>
              ) : null}
            </span>
          </div>
          <p className="set-note">
            <b>{count(summary.filesTotal)}</b> files
            {summary.elapsedMs >= 1_000 ? (
              <>
                {" in "}
                <b>{formatDuration(summary.elapsedMs)}</b>
              </>
            ) : null}
            {reasons === "" ? "" : ` · ${reasons}`}
          </p>
        </>
      ) : (
        <p className="set-note">No scan has run yet.</p>
      )}
      {scan?.lastError ? <p className="set-note">Last scan failed. {scan.lastError}</p> : null}
    </div>
  );
}

export function FoldersView() {
  const roots = useLibrary((state) => state.roots);
  const stats = useLibrary((state) => state.stats);
  const scan = useLibrary((state) => state.scan);
  const progress = useLibrary((state) => state.progress);
  const addFolder = useLibrary((state) => state.addFolder);
  const addFiles = useLibrary((state) => state.addFiles);
  const cancelScan = useLibrary((state) => state.cancelScan);
  const removeFolder = useLibrary((state) => state.removeFolder);

  const [info, setInfo] = useState<AppInfo | null>(null);
  const [confirmingId, setConfirmingId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [watch, setWatch] = useState<WatchStatus | null>(null);
  const [relinking, setRelinking] = useState(false);
  const [relinkNotice, setRelinkNotice] = useState<string | null>(null);

  const scanning =
    scan?.state === "running" ||
    scan?.state === "cancelling" ||
    progress?.state === "running" ||
    progress?.state === "cancelling";

  useEffect(() => {
    let alive = true;
    // Re-read the roots: a folder can disappear (unplugged drive, renamed directory) while
    // the app is running, and this screen is where that has to be visible.
    void Promise.all([ipc.app.info(), ipc.roots.list()]).then(([appInfo, freshRoots]) => {
      if (!alive) return;
      setInfo(appInfo);
      useLibrary.setState({ roots: freshRoots });
    });
    return () => {
      alive = false;
    };
  }, []);

  // Watcher status follows root changes; a failed read just hides the line.
  useEffect(() => {
    let alive = true;
    void ipc
      .watchStatus()
      .then((status) => {
        if (alive) setWatch(status);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [roots.length]);

  const relink = async (): Promise<void> => {
    setRelinking(true);
    setRelinkNotice(null);
    setError(null);
    try {
      const outcome = await ipc.relinkMissing();
      if (outcome.result.canceled) return;
      const { relinked, stillMissing } = outcome.result;
      const parts: string[] = [];
      if (relinked === 0) {
        parts.push("No matching files were found in that folder.");
      } else {
        parts.push(
          `Relinked ${count(relinked)} ${relinked === 1 ? "track" : "tracks"}${
            outcome.addedRoot ? " and added the folder to the library" : ""
          }.`,
        );
      }
      if (stillMissing > 0) parts.push(`${count(stillMissing)} still missing.`);
      setRelinkNotice(parts.join(" "));
      useLibrary.setState({ roots: await ipc.roots.list() });
      await useLibrary.getState().refresh();
    } catch (caught) {
      setError(`Couldn't relink files. ${message(caught)}`);
    } finally {
      setRelinking(false);
    }
  };

  const rescanRoot = async (root: ScanRoot): Promise<void> => {
    if (scanning || root.available === false) return;
    setError(null);
    try {
      // Full scan: a per-folder rescan must also notice files deleted while the app was closed.
      const status = await ipc.scan.start({ rootIds: [root.id], full: true });
      useLibrary.setState({ scan: status });
    } catch (caught) {
      setError(`Couldn't start the scan. ${message(caught)}`);
    }
  };

  const removeRoot = async (root: ScanRoot): Promise<void> => {
    setBusyId(root.id);
    setError(null);
    try {
      const removed = await removeFolder(root.id);
      if (!removed) throw new Error("That folder was already removed.");
      setConfirmingId(null);
    } catch (caught) {
      setError(`Couldn't remove that folder. ${message(caught)}`);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <main className="stage">
      <style>{VIEW_CSS}</style>

      <div className="page-head">
        <div>
          <div className="eyebrow">Library</div>
          <h1 className="page-title">Folders</h1>
          {stats ? (
            <div className="page-meta">
              <span>
                <b className="mono">{count(roots.length)}</b>{" "}
                {roots.length === 1 ? "folder" : "folders"}
              </span>
              <span className="sep">/</span>
              <span>
                <b className="mono">{count(stats.trackCount)}</b>{" "}
                {stats.trackCount === 1 ? "track" : "tracks"}
              </span>
            </div>
          ) : null}
        </div>
      </div>

      {info?.recovery ? (
        <p className="set-recovery" role="status">
          The previous library index could not be read and was moved aside. Rescan your folders to
          rebuild it. The old file is kept at{" "}
          <span className="mono" title={info.recovery.quarantinedPath}>
            {info.recovery.quarantinedPath}
          </span>
          .
        </p>
      ) : null}

      <div className="settings">
        <div className="settings-inner">
          <div className="set-column">
            <section className="set-section set-folders" aria-labelledby="set-heading-folders">
              <h2 className="result-heading" id="set-heading-folders">
                Folders
              </h2>

              {error ? (
                <p className="set-note set-error" role="alert">
                  {error}
                </p>
              ) : null}

              {roots.length === 0 ? (
                <div className="set-empty">
                  <p className="set-empty-line">
                    No folders yet — Zylph indexes them without writing to your files.
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void addFolder()}
                    disabled={scanning}
                    aria-busy={scanning}
                  >
                    Add folder…
                  </button>
                  <button className="btn btn-ghost" onClick={() => void addFiles()} disabled={scanning}>
                    Add files…
                  </button>
                </div>
              ) : (
                <>
                  <RootList
                    roots={roots}
                    scanning={scanning}
                    scanningRootId={progress?.currentRootId ?? null}
                    confirmingId={confirmingId}
                    busyId={busyId}
                    onRescan={(root) => void rescanRoot(root)}
                    onAskRemove={setConfirmingId}
                    onRemove={(root) => void removeRoot(root)}
                  />
                  <div className="set-add">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => void addFolder()}
                      disabled={scanning}
                      aria-busy={scanning}
                    >
                      Add folder…
                    </button>
                    <button className="btn btn-ghost" onClick={() => void addFiles()} disabled={scanning}>
                      Add files…
                    </button>
                  </div>
                </>
              )}
              <p className={`set-watch${watch !== null && !watch.active ? " is-off" : ""}`}>
                <i aria-hidden="true" />
                {watch === null
                  ? "Checking for file changes…"
                  : watch.active
                    ? watch.folders > 0
                      ? `Watching ${count(watch.folders)} ${watch.folders === 1 ? "folder" : "folders"} for changes — new files appear without a rescan.`
                      : "Watching for changes — new files appear without a rescan."
                    : "Folder watching isn't available here; use Rescan after files change."}
              </p>
            </section>

            <section className="set-section set-scan-section" aria-labelledby="set-heading-scan">
              <h2 className="result-heading" id="set-heading-scan">
                Scan
              </h2>
              <ScanSection scan={scan} progress={progress} onCancel={() => void cancelScan()} />
            </section>
          </div>

          <div className="set-column">
            <section className="set-section set-library" aria-labelledby="set-heading-library">
              <h2 className="result-heading" id="set-heading-library">
                Library
              </h2>
              <div className="stack set-stats">
                <div className="srow">
                  <span className="lbl">Tracks</span>
                  <span className="val set-stat-tracks">
                    {stats ? count(stats.trackCount) : "—"}
                  </span>
                </div>
                <div className="srow">
                  <span className="lbl">Albums</span>
                  <span className="val set-stat-albums">
                    {stats ? count(stats.albumCount) : "—"}
                  </span>
                </div>
                <div className="srow">
                  <span className="lbl">Artists</span>
                  <span className="val set-stat-artists">
                    {stats ? count(stats.artistCount) : "—"}
                  </span>
                </div>
                <div className="srow">
                  <span className="lbl">Total duration</span>
                  <span className="val set-stat-duration">
                    {stats
                      ? stats.totalDurationMs > 0
                        ? formatSpan(stats.totalDurationMs)
                        : "0 min"
                      : "—"}
                  </span>
                </div>
                <div className="srow">
                  <span className="lbl">Missing files</span>
                  <span className="val set-stat-missing">
                    {stats ? count(stats.missingCount) : "—"}
                  </span>
                </div>
              </div>
            </section>

            <section className="set-section set-relink-section" aria-labelledby="set-heading-missing">
              <h2 className="result-heading" id="set-heading-missing">
                Missing files
              </h2>
              <p className="set-empty-line">
                {stats && stats.missingCount > 0
                  ? `${count(stats.missingCount)} ${
                      stats.missingCount === 1 ? "track is" : "tracks are"
                    } flagged missing. If they moved, point Zylph at the new folder — playlists, play counts and Loved entries stay tied to them.`
                  : "Every indexed track is still where the library saw it last."}
              </p>
              <div className="set-inline-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  data-tip="Choose the folder the files moved to"
                  disabled={relinking || scanning || (stats?.missingCount ?? 0) === 0}
                  aria-busy={relinking}
                  onClick={() => void relink()}
                >
                  {relinking ? "Relinking…" : "Relink missing files…"}
                </button>
              </div>
              {relinkNotice !== null ? (
                <p className="set-relink-note" role="status">
                  {relinkNotice}
                </p>
              ) : null}
              <p className="set-note" style={{ marginTop: 10 }}>
                Never touches your files: a relink only changes the path the index points at.
              </p>
            </section>
          </div>
        </div>
      </div>
    </main>
  );
}

export default FoldersView;
