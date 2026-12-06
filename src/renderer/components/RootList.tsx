import { useEffect, useRef } from "react";
import type { ScanRoot } from "../../shared/types/scan";
import { count } from "../lib/format";

/**
 * The scan roots the user has allowed Zylph to read.
 *
 * A root is a folder path, and removing one is a library decision, never a file operation:
 * the confirm copy says so and the destructive button only deletes the root row (the index
 * rows cascade in SQLite; the files on disk are untouched). Removal is two-step on purpose —
 * a single quiet "Remove" next to a path is too easy to hit while clearing a folder list.
 * The confirm row takes focus (on "Keep", the safe choice), Escape closes it without any
 * change, and focus returns to the row that opened it.
 *
 * Geometry for these classes lives in `VIEW_CSS` in views/SettingsView.tsx — this component
 * has exactly one host.
 */

interface RootListProps {
  roots: ScanRoot[];
  /** True while any scan is running; per-root rescans wait for it to finish. */
  scanning: boolean;
  /** Root the running scan is currently walking, when known. */
  scanningRootId?: number | null;
  /** Root whose removal confirmation is expanded, if any. */
  confirmingId: number | null;
  /** Root currently being removed; its buttons are disabled and relabelled. */
  busyId: number | null;
  onRescan(root: ScanRoot): void;
  onAskRemove(id: number | null): void;
  onRemove(root: ScanRoot): void;
}

/** "Nov 29, 9:53 PM" — absolute, so a screenshot of the list stays stable. */
const addedWhen = (epochMs: number): string =>
  new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(epochMs);

/**
 * Split `/home/me/Music/Albums` into a dim parent and a load-bearing leaf, so a long path
 * truncates at the part the user can recognise instead of reading as a wall of grey.
 */
const splitPath = (path: string): { parent: string; leaf: string } => {
  const trimmed = path.replace(/[/\\]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (cut <= 0) return { parent: "", leaf: trimmed };
  return { parent: trimmed.slice(0, cut + 1), leaf: trimmed.slice(cut + 1) };
};

export function RootList({
  roots,
  scanning,
  scanningRootId = null,
  confirmingId,
  busyId,
  onRescan,
  onAskRemove,
  onRemove,
}: RootListProps) {
  /** The confirm row's safe action; focused as soon as the row opens. */
  const keepRef = useRef<HTMLButtonElement | null>(null);
  /** The "Remove" button that opened the confirmation, for focus restoration. */
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (confirmingId !== null) keepRef.current?.focus();
  }, [confirmingId]);

  const cancel = (): void => {
    onAskRemove(null);
    triggerRef.current?.focus();
  };

  return (
    <div className="set-roots">
      {roots.map((root) => {
        const { parent, leaf } = splitPath(root.path);
        const confirming = confirmingId === root.id;
        const busy = busyId === root.id;
        return (
          <div key={root.id} className={confirming ? "set-root-group is-open" : "set-root-group"}>
            <div className="set-root">
              <div className="set-root-main">
                <div className="set-root-path" title={root.path}>
                  {parent === "" ? null : <span className="dim">{parent}</span>}
                  {leaf}
                </div>
                <div className="set-root-meta">
                  <span>
                    <b className="mono">{count(root.trackCount)}</b>{" "}
                    {root.trackCount === 1 ? "track" : "tracks"}
                  </span>
                  {root.isFile ? <span className="set-root-file">file</span> : null}
                  <span className="sep">·</span>
                  {root.available === false ? (
                    <span className="set-root-missing">folder unavailable</span>
                  ) : scanning && scanningRootId === root.id ? (
                    <span className="set-root-scanning">
                      <i aria-hidden="true" />
                      scanning
                    </span>
                  ) : (
                    <span>added {addedWhen(root.addedAt)}</span>
                  )}
                </div>
              </div>
              <div className="set-root-actions">
                <button
                  type="button"
                  className="btn set-action"
                  onClick={() => onRescan(root)}
                  disabled={scanning || root.available === false}
                  aria-busy={scanning}
                >
                  Rescan
                </button>
                <button
                  type="button"
                  className="btn set-action"
                  onClick={(event) => {
                    triggerRef.current = event.currentTarget;
                    onAskRemove(confirming ? null : root.id);
                  }}
                  aria-expanded={confirming}
                  aria-controls={confirming ? `set-confirm-${root.id}` : undefined}
                >
                  Remove
                </button>
              </div>
            </div>

            {confirming ? (
              <div
                className="set-confirm"
                id={`set-confirm-${root.id}`}
                role="group"
                aria-label={`Remove ${leaf}`}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  // Own Escape while open: the global key layer would otherwise leave Settings.
                  event.preventDefault();
                  event.stopPropagation();
                  cancel();
                }}
              >
                <p>
                  Removes this folder and its <span className="mono">{count(root.trackCount)}</span>{" "}
                  {root.trackCount === 1 ? "track" : "tracks"} from the library. Their playlist
                  entries, play history and Loved marks are removed too. Files on disk are not
                  touched.
                </p>
                <div className="set-confirm-actions">
                  <button
                    ref={keepRef}
                    type="button"
                    className="btn set-action"
                    onClick={cancel}
                  >
                    Keep
                  </button>
                  <button
                    type="button"
                    className="btn set-action set-danger"
                    onClick={() => onRemove(root)}
                    disabled={busy}
                    aria-busy={busy}
                  >
                    {busy ? "Removing…" : "Remove folder"}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
