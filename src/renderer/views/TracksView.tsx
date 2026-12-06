import { useEffect, useRef, useState } from "react";
import { TrackTable } from "../components/TrackTable";
import { useMenuKeys } from "../hooks/useMenuKeys";
import { useLibrary } from "../stores/libraryStore";
import { usePlayerStore } from "../stores/playerStore";
import { useLibraryPrefs } from "../stores/libraryPrefs";
import { useUiStore } from "../stores/uiStore";
import type { TrackSortField } from "../../shared/types/track";

const SORT_OPTIONS: Array<{ field: TrackSortField; label: string }> = [
  { field: "addedAt", label: "Recently added" },
  { field: "title", label: "Title" },
  { field: "artist", label: "Artist" },
  { field: "album", label: "Album" },
  { field: "duration", label: "Duration" },
  { field: "lastPlayedAt", label: "Last played" },
];

const CHIPS = [
  { id: "all", label: "All" },
  { id: "lossless", label: "Lossless" },
  { id: "missing", label: "Missing" },
] as const;

const count = (value: number): string => value.toLocaleString("en-US");

/** "1 album" / "12 albums" — never "1 albums". */
const plural = (value: number, singular: string, pluralForm?: string): string =>
  `${count(value)} ${value === 1 ? singular : (pluralForm ?? `${singular}s`)}`;

/** "3 d 14 h" / "42 min" — total listening time, one unit precision. */
const formatSpan = (durationMs: number): string => {
  const hours = durationMs / 3_600_000;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    return `${days} d ${Math.round(hours % 24)} h`;
  }
  if (hours >= 1) return `${Math.round(hours)} h ${Math.round((hours % 1) * 60)} min`;
  return `${Math.max(1, Math.round(durationMs / 60_000))} min`;
};

function SkeletonRows() {
  return (
    <div className="table" aria-busy="true">
      <div className="thead">
        <span className="num">#</span>
        <span>Title</span>
        <span>Album</span>
        <span className="end">Time</span>
        <span />
      </div>
      <div className="rows-static">
        {Array.from({ length: 8 }, (_, index) => (
          <div className="row" key={index}>
            <span className="cell-idx" />
            <div className="cell-main">
              <span className="skel" style={{ width: 32, height: 32, borderRadius: 3 }} />
              <div className="titles">
                <span className="skel" style={{ width: 160 - (index % 3) * 24 }} />
                <span className="skel" style={{ width: 90, opacity: 0.7 }} />
              </div>
            </div>
            <div className="cell-album">
              <span className="skel" style={{ width: 110 }} />
            </div>
            <div className="cell-dur">
              <span className="skel" style={{ width: 32 }} />
            </div>
            <div className="cell-more" />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Sort by + direction. A native <select> cannot match the page's type or colour, so the
 * control is two quiet text controls: the field as a small menu, the direction as an arrow.
 * Choosing a field resets direction to the field's natural default (store-side).
 */
function SortControl({
  field,
  dir,
  onPick,
  onToggle,
}: {
  field: TrackSortField;
  dir: "asc" | "desc";
  onPick: (field: TrackSortField) => void;
  onToggle: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const onMenuKeyDown = useMenuKeys(menuRef);
  const current = SORT_OPTIONS.find((option) => option.field === field) ?? SORT_OPTIONS[0];

  useEffect(() => {
    if (!open) return;
    // An open menu owns the keyboard (Escape, arrows), so the global shortcuts stand down.
    useUiStore.getState().enterMenu();
    const onPointerDown = (event: PointerEvent): void => {
      if (wrapRef.current !== null && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')?.focus();
    });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      useUiStore.getState().exitMenu();
    };
  }, [open]);

  return (
    <div className="sort" ref={wrapRef}>
      <span>Sort</span>
      <button
        ref={buttonRef}
        type="button"
        className="sort-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Sort by ${current?.label ?? "field"}`}
        onClick={() => setOpen((value) => !value)}
      >
        {current?.label ?? "Recently added"}
        <svg className="icon" aria-hidden>
          <use href="#i-chev-down" />
        </svg>
      </button>
      <button
        type="button"
        className="icon-btn sort-dir"
        aria-label={`Sort ${dir === "asc" ? "descending" : "ascending"}`}
        data-tip={`Sort ${dir === "asc" ? "descending" : "ascending"}`}
        onClick={onToggle}
      >
        <span aria-hidden="true">{dir === "asc" ? "↑" : "↓"}</span>
      </button>
      {open ? (
        <div
          className="sort-menu"
          role="menu"
          aria-label="Sort field"
          ref={menuRef}
          onKeyDown={onMenuKeyDown}
        >
          {SORT_OPTIONS.map((option) => (
            <button
              key={option.field}
              type="button"
              role="menuitemradio"
              aria-checked={option.field === field}
              className={option.field === field ? "sort-option is-on" : "sort-option"}
              onClick={() => {
                setOpen(false);
                onPick(option.field);
              }}
            >
              {option.label}
              <svg className="icon" aria-hidden>
                <use href="#i-check" />
              </svg>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function TracksView() {
  const {
    tracks,
    total,
    stats,
    loading,
    error,
    notice,
    chip,
    sort,
    roots,
    scan,
    progress,
    setChip,
    setSortField,
    toggleSortDirection,
    addFolder,
    addFiles,
    rescan,
    loadMore,
  } = useLibrary();

  const columnPrefs = useLibraryPrefs((state) => state.columns);
  const playingTrackId = usePlayerStore((state) => state.trackId);
  const [sortNonce, setSortNonce] = useState(0);
  const [previousOrderIds, setPreviousOrderIds] = useState<number[] | undefined>(undefined);

  // Sort motion is triggered only after the new page has arrived; the pre-sort order is captured
  // first so the table can compute each row's old position without measuring a gone DOM.
  const applySort = async (field: TrackSortField): Promise<void> => {
    const before = tracks.map((track) => track.id);
    if (field === sort.field) await toggleSortDirection();
    else await setSortField(field);
    setPreviousOrderIds(before);
    setSortNonce((value) => value + 1);
  };
  const applyDirection = async (): Promise<void> => {
    const before = tracks.map((track) => track.id);
    await toggleSortDirection();
    setPreviousOrderIds(before);
    setSortNonce((value) => value + 1);
  };
  const [jumpRequest, setJumpRequest] = useState(0);
  const playingIndex = playingTrackId === null ? -1 : tracks.findIndex((track) => track.id === playingTrackId);

  const scanning = scan?.state === "running" || scan?.state === "cancelling";
  const trackCount = stats?.trackCount ?? 0;
  const missingCount = stats?.missingCount ?? 0;
  // "Empty" has three meanings: the library has no folders/tracks, every indexed track is
  // missing (the index still exists and must stay reachable through Missing), or a filter
  // simply matched nothing. Only the first hides the controls.
  const allMissing = !loading && trackCount === 0 && missingCount > 0;
  const libraryEmpty = !loading && trackCount === 0 && !allMissing;
  const filterEmpty = !loading && !libraryEmpty && !(allMissing && chip === "all") && total === 0;
  const activeChip = CHIPS.find((option) => option.id === chip) ?? CHIPS[0];
  const empty = libraryEmpty;

  return (
    <main className="stage">
      <div className="page-head">
        <div>
          <div className="eyebrow">Library</div>
          <h1 className="page-title">All tracks</h1>
          {stats && (stats.trackCount > 0 || stats.missingCount > 0) ? (
            <div className="page-meta">
              {stats.trackCount > 0 ? (
                <>
                  <span>{plural(stats.trackCount, "track")}</span>
                  <span className="sep">/</span>
                  <span>{plural(stats.albumCount, "album")}</span>
                  <span className="sep">/</span>
                  <span>{formatSpan(stats.totalDurationMs)}</span>
                </>
              ) : (
                <span>{plural(stats.missingCount, "missing track")}</span>
              )}
            </div>
          ) : null}
        </div>

        <div className="head-actions">
          {roots.length === 0 ? (
            <button className="btn btn-primary" onClick={() => void addFolder()}>
              Add folder
            </button>
          ) : (
            <button
              className="btn btn-ghost"
              onClick={() => void rescan()}
              disabled={scanning}
              aria-busy={scanning}
            >
              {scanning ? "Scanning" : "Rescan"}
            </button>
          )}
        </div>
      </div>

      {notice ? (
        <p className="page-notice" role="status">
          {notice}
        </p>
      ) : null}

      {libraryEmpty ? null : (
        <div className="toolbar">
          <div className="chips">
            {CHIPS.map((option) => (
              <button
                key={option.id}
                className={chip === option.id ? "chip is-on" : "chip"}
                onClick={() => void setChip(option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
          <div className="toolbar-right">
            {playingIndex >= 0 ? (
              <button
                type="button"
                className="icon-btn jump-btn"
                aria-label="Show playing track"
                data-tip="Show playing track"
                onClick={() => setJumpRequest((value) => value + 1)}
              >
                <svg className="icon">
                  <use href="#i-pulse" />
                </svg>
              </button>
            ) : null}
            <SortControl
              field={sort.field}
              dir={sort.dir}
              onPick={(field) => void applySort(field)}
              onToggle={() => void applyDirection()}
            />
          </div>
        </div>
      )}

      {error ? (
        <div className="stage-empty">
          <div className="es-title">The library could not be read</div>
          <p className="es-sub">{error}</p>
        </div>
      ) : allMissing && chip === "all" ? (
        <div className="stage-empty">
          <div className="es-title">Everything is missing</div>
          <p className="es-sub">
            Every track in the index is missing from its folder. Reconnect the drive and rescan,
            or open Missing to remove entries you no longer want.
          </p>
          <div className="es-actions">
            <button className="btn btn-primary" onClick={() => void rescan()} disabled={scanning}>
              Rescan
            </button>
            <button className="btn btn-ghost" onClick={() => void setChip("missing")}>
              Show missing tracks
            </button>
          </div>
        </div>
      ) : filterEmpty ? (
        <div className="stage-empty">
          <div className="es-title">{activeChip.id === "missing" ? "Nothing is missing" : "No lossless tracks"}</div>
          <p className="es-sub">
            {activeChip.id === "missing"
              ? "Every track in the index is still present in its folder."
              : "The index has no FLAC or other lossless files yet."}
          </p>
          <div className="es-actions">
            <button className="btn btn-ghost" onClick={() => void setChip("all")}>
              Show all tracks
            </button>
          </div>
        </div>
      ) : empty ? (
        <div className="stage-empty">
          <div className="es-title">
            {scanning ? "Reading your library" : roots.length === 0 ? "No folders yet" : "Nothing indexed"}
          </div>
          <p className="es-sub">
            {scanning
              ? `${count(progress?.filesProcessed ?? 0)} of ${count(progress?.filesTotal ?? 0)} files indexed`
              : roots.length === 0
                ? "Zylph plays the music you already own. Point it at a folder and it will index what it finds, without touching the files."
                : "The last scan found no playable files in your folders."}
          </p>
          {roots.length === 0 ? (
            <div className="es-actions">
              <button className="btn btn-primary" onClick={() => void addFolder()}>
                Add folder
              </button>
              <button className="btn btn-ghost" onClick={() => void addFiles()}>
                Add files
              </button>
            </div>
          ) : null}
        </div>
      ) : loading ? (
        <SkeletonRows />
      ) : (
        <div className="rows-frame" key={chip}>
          <TrackTable
            tracks={tracks}
            onEndReached={() => void loadMore()}
            sessionKey="tracks"
            columns={columnPrefs}
            sort={sort}
            animateOrder={sortNonce}
            previousOrderIds={previousOrderIds}
            onSort={(field) => void applySort(field)}
            focusTrackId={playingTrackId}
            focusRequest={jumpRequest}
          />
        </div>
      )}
    </main>
  );
}
