import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Cover } from "./Cover";
import { Marquee } from "./Marquee";
import type { Track, TrackSortField } from "../../shared/types/track";
import { ipc } from "../ipc/client";
import { formatDuration } from "../lib/format";
import { queueItemFromTrack, usePlayerStore } from "../stores/playerStore";
import { useQueueStore } from "../stores/queueStore";
import { usePlaylists } from "../stores/playlistStore";
import { useLibrary } from "../stores/libraryStore";
import { useUiStore } from "../stores/uiStore";
import { useAppearance } from "../stores/appearanceStore";
import { rememberScrollTop, restoredScrollTop } from "../session/session";
import { TrackMenu, type TrackMenuAnchor } from "./TrackMenu";

/**
 * The library table. Fixed 44px rows, virtualized so 10k tracks mount ~30 nodes
 *. A row click plays that row in library order.
 */

const formatAdded = (addedAt: number): string => {
  const date = new Date(addedAt);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
};

/** "24/96" for lossless with known depth/rate; quiet "Lossless" otherwise. */
const qualityBadge = (track: Track): string | null => {
  if (!track.isLossless) return null;
  if (!track.bitDepth || !track.sampleRate) return "Lossless";
  return `${track.bitDepth}/${Math.round(track.sampleRate / 1000)}`;
};

function Artwork({ track }: { track: Track }) {
  return <Cover artId={track.artId} seedId={track.albumId ?? track.id} className="art" loading="lazy" />;
}

export function TrackTable({
  tracks,
  onEndReached,
  showAlbum = true,
  sessionKey,
  showPlayCount = false,
  onToggleFavorite,
  onLibraryChanged,
  sort,
  onSort,
  focusTrackId,
  focusRequest,
  columns,
  animateOrder,
  previousOrderIds,
}: {
  tracks: Track[];
  onEndReached?: () => void;
  /** Album/artist tracklists drop the redundant album column. */
  showAlbum?: boolean;
  /** When set, the list's scroll offset is remembered and restored under this key. */
  sessionKey?: string;
  /** Most-played lists show how many times each track counted as a play. */
  showPlayCount?: boolean;
  /** Called after the row menu toggles a track's favourite state (lists may reload). */
  onToggleFavorite?: () => void;
  /** Called after the row menu removes a track from the index (host lists must refetch). */
  onLibraryChanged?: () => void;
  /** When provided, column headers become sort controls with an aria-sort state. */
  sort?: { field: TrackSortField; dir: "asc" | "desc" };
  onSort?: (field: TrackSortField) => void;
  /** Jump-to-playing: the row to reveal when `focusRequest` bumps. */
  focusTrackId?: number | null;
  focusRequest?: number;
  /** Library column visibility (Preferences → Library). Other surfaces keep their defaults. */
  columns?: { album: boolean; year: boolean; duration: boolean; plays: boolean; added: boolean };
  /** Bumped after a sort has been applied: plays the lift/slide/settle reorder. */
  animateOrder?: number;
  /** The order the list was in before the sort, captured by the view that changed it. */
  previousOrderIds?: number[];
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const restoredScroll = useRef(false);


  const showAlbumCol = columns?.album ?? showAlbum;
  const showYearCol = columns?.year ?? false;
  const showDurationCol = columns?.duration ?? true;
  const showPlaysCol = columns?.plays ?? showPlayCount;
  const showAddedCol = columns?.added ?? false;
  const gridTemplate = [
    "36px",
    "minmax(0, 1fr)",
    showAlbumCol ? "252px" : null,
    showYearCol ? "58px" : null,
    showDurationCol ? "76px" : null,
    showPlaysCol ? "58px" : null,
    showAddedCol ? "104px" : null,
    "32px",
  ]
    .filter((part): part is string => part !== null)
    .join(" ");

  const currentTrackId = usePlayerStore((state) => state.trackId);
  const isPlaying = usePlayerStore((state) => state.status === "playing");
  const playTracks = usePlayerStore((state) => state.playTracks);
  const [menu, setMenu] = useState<{ track: Track; anchor: TrackMenuAnchor } | null>(null);
  // Keyboard selection: one focusable list, a moving active
  // row, never thousands of tab stops. The list itself is the tab stop; `aria-activedescendant`
  // points at the active row.
  const density = useAppearance((state) => state.density);
  // Virtualised row height follows the density preference; the row's inline height must agree,
  // otherwise the CSS token is overridden and Dense/Compact silently do nothing.
  const rowHeight = density === "dense" ? 32 : density === "compact" ? 38 : 44;
  const [activeIndex, setActiveIndex] = useState(0);
  const [flashId, setFlashId] = useState<number | null>(null);
  // Multi-select: plain click plays one row; ⌘/Ctrl-click toggles, Shift-click
  // extends a range. Selection is a set of track ids so it survives a re-sort.
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const selectionAnchor = useRef<number | null>(null);
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const playlists = usePlaylists((state) => state.playlists);
  const addTracksToPlaylist = usePlaylists((state) => state.addTracks);
  const enqueue = useQueueStore((state) => state.enqueue);
  const playNextItem = useQueueStore((state) => state.playNext);

  const trackIdSet = useMemo(() => new Set(tracks.map((track) => track.id)), [tracks]);
  // A filter/sort can remove a selected row; drop ids that are no longer on screen.
  useEffect(() => {
    setSelected((previous) => {
      if (previous.size === 0) return previous;
      let changed = false;
      const next = new Set<number>();
      for (const id of previous) {
        if (trackIdSet.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : previous;
    });
  }, [trackIdSet]);

  const clearSelection = (): void => {
    setSelected(new Set());
    selectionAnchor.current = null;
    setBulkMenuOpen(false);
  };

  const selectedInOrder = (): Track[] => tracks.filter((track) => selected.has(track.id));

  const selectRange = (from: number, to: number): void => {
    const start = Math.min(from, to);
    const end = Math.max(from, to);
    const next = new Set<number>();
    for (let index = start; index <= end; index += 1) {
      const track = tracks[index];
      if (track !== undefined) next.add(track.id);
    }
    setSelected(next);
  };

  const onRowClick = (event: React.MouseEvent<HTMLDivElement>, index: number, track: Track): void => {
    const additive = event.metaKey || event.ctrlKey;
    if (event.shiftKey) {
      const anchor = selectionAnchor.current ?? activeIndex;
      setActiveIndex(index);
      selectRange(anchor, index);
      return;
    }
    if (additive) {
      selectionAnchor.current = index;
      setActiveIndex(index);
      setSelected((previous) => {
        const next = new Set(previous);
        if (next.has(track.id)) next.delete(track.id);
        else next.add(track.id);
        return next;
      });
      return;
    }
    if (selected.size > 0) clearSelection();
    selectionAnchor.current = index;
    setActiveIndex(index);
    // A missing row has no file to play; clicking it selects it for the row menu instead of
    // starting playback that can only fail with an "unreadable file" error.
    if (track.missing) return;
    void playTracks(tracks, index, "library");
  };

  const bulk = (): { ids: number[]; items: Track[] } => {
    const items = selectedInOrder();
    return { ids: items.map((track) => track.id), items };
  };

  // Missing rows are manageable but not playable; bulk actions leave them out rather than
  // queueing items that can only fail at load time.
  const playableSelection = (): Track[] => selectedInOrder().filter((track) => !track.missing);

  const bulkPlay = (): void => {
    const items = playableSelection();
    if (items.length === 0) return;
    clearSelection();
    void playTracks(items, 0, "library");
  };

  const bulkQueue = (): void => {
    for (const track of playableSelection()) enqueue(queueItemFromTrack(track));
    clearSelection();
  };

  const bulkPlayNext = (): void => {
    // Insert in reverse so the first selected track ends up first in line.
    for (const track of playableSelection().reverse()) playNextItem(queueItemFromTrack(track));
    clearSelection();
  };

  const bulkAddToPlaylist = async (playlistId: number): Promise<void> => {
    const { ids } = bulk();
    if (ids.length === 0) return;
    setBulkBusy(true);
    await addTracksToPlaylist(playlistId, ids);
    setBulkBusy(false);
    clearSelection();
  };

  const bulkLove = async (): Promise<void> => {
    const { items } = bulk();
    if (items.length === 0) return;
    setBulkBusy(true);
    try {
      for (const track of items) {
        const state = await ipc.favorites.state(track.id);
        if (!state.favorite) await ipc.favorites.toggle(track.id);
      }
      void useLibrary.getState().refresh();
      onToggleFavorite?.();
      clearSelection();
    } catch {
      // Keep the selection so the action can be retried.
    } finally {
      setBulkBusy(false);
    }
  };

  // The "Add to playlist" popover is a menu: it owns the keyboard while open and closes on
  // Escape or a click elsewhere.
  useEffect(() => {
    if (!bulkMenuOpen) return undefined;
    useUiStore.getState().enterMenu();
    const onPointerDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Element) || event.target.closest(".bulk-menu-anchor") === null) {
        setBulkMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        setBulkMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      useUiStore.getState().exitMenu();
    };
  }, [bulkMenuOpen]);

  const virtualizer = useVirtualizer({
    count: tracks.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 14,
  });

  // Infinite scroll: the virtual window itself is the "how close am I to the end" signal.
  const lastIndex = virtualizer.getVirtualItems().at(-1)?.index ?? 0;
  useEffect(() => {
    if (onEndReached !== undefined && lastIndex >= tracks.length - 10) onEndReached();
  }, [lastIndex, tracks.length, onEndReached]);

  useEffect(() => {
    setActiveIndex((index) => Math.min(index, Math.max(0, tracks.length - 1)));
  }, [tracks.length]);

  // Restore the previous session's scroll offset once. The virtualized list grows its total
  // height only after layout, so an immediate assignment would clamp to 0 — retry a frame at
  // a time until the scroller can actually hold the offset.
  useEffect(() => {
    if (sessionKey === undefined || restoredScroll.current || tracks.length === 0) return;
    const saved = restoredScrollTop(sessionKey);
    if (saved <= 0) {
      restoredScroll.current = true;
      return;
    }
    let frame = 0;
    let attempts = 0;
    const apply = (): void => {
      const element = scrollRef.current;
      const holds = element !== null && element.scrollHeight - element.clientHeight >= saved;
      if (holds) {
        element.scrollTop = saved;
        restoredScroll.current = true;
        return;
      }
      attempts += 1;
      if (attempts > 90) {
        restoredScroll.current = true;
        return;
      }
      frame = requestAnimationFrame(apply);
    };
    frame = requestAnimationFrame(apply);
    return () => cancelAnimationFrame(frame);
  }, [sessionKey, tracks.length]);



  const moveActive = (nextIndex: number): void => {
    if (tracks.length === 0) return;
    const clamped = Math.max(0, Math.min(tracks.length - 1, nextIndex));
    setActiveIndex(clamped);
    virtualizer.scrollToIndex(clamped, { align: "auto" });
  };

  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    // A focused control inside a row (the row menu button) owns Enter and Space; hijacking
    // them here would play a track instead of opening that row's menu.
    if (
      event.target !== event.currentTarget &&
      (event.key === "Enter" || event.key === " ")
    ) {
      return;
    }
    // List keys belong to the list: without this, ArrowUp/Down would also nudge the volume
    // through the window-level shortcut handler.
    const consume = (): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    switch (event.key) {
      case "ArrowDown":
        consume();
        moveActive(activeIndex + 1);
        break;
      case "ArrowUp":
        consume();
        moveActive(activeIndex - 1);
        break;
      case "PageDown":
        consume();
        moveActive(activeIndex + 10);
        break;
      case "PageUp":
        consume();
        moveActive(activeIndex - 10);
        break;
      case "Home":
        consume();
        moveActive(0);
        break;
      case "End":
        consume();
        moveActive(tracks.length - 1);
        break;
      case "Enter": {
        const active = tracks[activeIndex];
        if (active && !active.missing) {
          consume();
          void playTracks(tracks, activeIndex, "library");
        }
        break;
      }
      default:
        break;
    }
  };

  // Sort motion (approved study: Lift & glide, 12px, 0.6x pacing):
  //   lift 215ms -> glide 500ms with 15ms stagger -> settle 300ms.
  // The view captures the previous order before re-sorting, so the deltas are known even though
  // the DOM has already been replaced by the time this effect runs.
  useLayoutEffect(() => {
    if (animateOrder === undefined || animateOrder === 0) return;
    if (previousOrderIds === undefined || previousOrderIds.length === 0) return;

    const motionOff =
      window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
      document.documentElement.dataset.motion === "off";
    if (motionOff) return;

    const previousIndex = new Map(previousOrderIds.map((id, index) => [id, index]));
    const currentIndex = new Map(tracks.map((track, index) => [track.id, index]));
    const rows = Array.from(scrollRef.current?.querySelectorAll<HTMLElement>(".row") ?? []);
    if (rows.length === 0) return;
    const rowHeight = rows[0]?.offsetHeight ?? 44;
    const lifting = rows
      .map((row) => {
        const id = Number(row.id.replace("track-row-", ""));
        const oldIndex = previousIndex.get(id);
        const newIndex = currentIndex.get(id);
        if (oldIndex === undefined || newIndex === undefined || oldIndex === newIndex) return null;
        return { row, delta: (oldIndex - newIndex) * rowHeight };
      })
      .filter((entry): entry is { row: HTMLElement; delta: number } => entry !== null);
    if (lifting.length === 0) return;

    const liftPx = 12;
    const liftMs = 215;
    const moveMs = 500;
    const settleMs = 300;
    const staggerMs = 15;
    void liftMs;

    // The virtualiser positions every row with an inline `transform: translateY(start)`. Never
    // touch it: the animation lives on the independent `translate` property, which composes with
    // it. Writing `transform` here would collapse the whole list on top of itself.
    for (const { row, delta } of lifting) {
      row.style.transition = "none";
      row.style.translate = `0 ${delta - liftPx}px`;
      row.classList.add("is-lifted");
    }
    void document.body.offsetHeight; // force the initial offset before the transition runs
    requestAnimationFrame(() => {
      lifting.forEach(({ row }, index) => {
        row.style.transition = `translate ${moveMs}ms cubic-bezier(.16,1,.3,1) ${index * staggerMs}ms`;
        row.style.translate = `0 ${-liftPx}px`;
      });
    });
    const settleTimer = window.setTimeout(() => {
      for (const { row } of lifting) {
        row.style.transition = `translate ${settleMs}ms cubic-bezier(.2,.7,.3,1), background ${settleMs}ms ease, box-shadow ${settleMs}ms ease`;
        row.style.translate = "0 0";
        row.classList.remove("is-lifted");
      }
      window.setTimeout(() => {
        for (const { row } of lifting) {
          row.style.transition = "";
          row.style.translate = "";
        }
      }, settleMs + 40);
    }, moveMs + 40);
    return () => window.clearTimeout(settleTimer);
  }, [animateOrder, previousOrderIds, tracks]);

  useEffect(() => {
    virtualizer.measure();
  }, [rowHeight, virtualizer]);

  // Jump-to-playing: bring the requested row into view and mark it for a moment.
  useEffect(() => {
    if (focusRequest === undefined || focusTrackId === null || focusTrackId === undefined) return;
    const index = tracks.findIndex((track) => track.id === focusTrackId);
    if (index < 0) return;
    setActiveIndex(index);
    virtualizer.scrollToIndex(index, { align: "center" });
    setFlashId(focusTrackId);
    const timer = window.setTimeout(() => setFlashId(null), 1_400);
    return () => window.clearTimeout(timer);
    // `virtualizer` is stable; the request counter is the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest, focusTrackId, tracks.length]);

  const activeTrack = tracks[activeIndex];

  return (
    <div
      className={`table${showAlbum ? "" : " table-narrow"}${showPlayCount ? " table-plays" : ""}`}
    >
      <div className="thead" style={{ gridTemplateColumns: gridTemplate }}>
        <span className="num" role="columnheader">#</span>
        <span role="columnheader" aria-sort={sort?.field === "title" ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}>
          {onSort === undefined ? (
            "Title"
          ) : (
            <button type="button" className="th-btn" onClick={() => onSort("title")}>
              Title
              {sort?.field === "title" ? <span aria-hidden="true">{sort.dir === "asc" ? "↑" : "↓"}</span> : null}
            </button>
          )}
        </span>
        {showAlbumCol ? (
          <span
            role="columnheader"
            aria-sort={sort?.field === "album" ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
          >
            {onSort === undefined ? (
              "Album"
            ) : (
              <button type="button" className="th-btn" onClick={() => onSort("album")}>
                Album
                {sort?.field === "album" ? <span aria-hidden="true">{sort.dir === "asc" ? "↑" : "↓"}</span> : null}
              </button>
            )}
          </span>
        ) : null}
        {showYearCol ? <span className="end" role="columnheader">Year</span> : null}
        {showDurationCol ? (
          <span
            className="end"
            role="columnheader"
            aria-sort={sort?.field === "duration" ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
          >
            {onSort === undefined ? (
              "Time"
            ) : (
              <button type="button" className="th-btn" onClick={() => onSort("duration")}>
                Time
                {sort?.field === "duration" ? <span aria-hidden="true">{sort.dir === "asc" ? "↑" : "↓"}</span> : null}
              </button>
            )}
          </span>
        ) : null}
        {showPlaysCol ? <span className="end" role="columnheader">Plays</span> : null}
        {showAddedCol ? <span className="end" role="columnheader">Added</span> : null}
        <span role="columnheader" />
      </div>


      {selected.size > 0 ? (
        <div
          className="bulk-bar"
          role="region"
          aria-label="Selected tracks"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              clearSelection();
            }
          }}
        >
          <span className="bulk-count">
            <b>{selected.size.toLocaleString("en-US")}</b> selected
          </span>
          <button type="button" className="btn btn-ghost" onClick={bulkPlay} data-tip="Play the selection">
            Play
          </button>
          <button type="button" className="btn btn-ghost" onClick={bulkPlayNext} data-tip="Queue the selection to play next">
            Play next
          </button>
          <button type="button" className="btn btn-ghost" onClick={bulkQueue} data-tip="Append the selection to the queue">
            Add to queue
          </button>
          <div className="bulk-menu-anchor">
            <button
              type="button"
              className="btn btn-ghost"
              aria-haspopup="menu"
              aria-expanded={bulkMenuOpen}
              disabled={bulkBusy}
              onClick={() => setBulkMenuOpen((open) => !open)}
              data-tip="Add the selection to a playlist"
            >
              Add to playlist
            </button>
            {bulkMenuOpen ? (
              <div className="bulk-menu" role="menu" aria-label="Add to playlist">
                {playlists.length === 0 ? (
                  <div className="track-menu-empty">No playlists yet</div>
                ) : (
                  playlists.map((playlist) => (
                    <button
                      key={playlist.id}
                      type="button"
                      role="menuitem"
                      className="track-menu-item"
                      disabled={bulkBusy}
                      onClick={() => void bulkAddToPlaylist(playlist.id)}
                    >
                      {playlist.name}
                      <span className="track-menu-count">{playlist.itemCount}</span>
                    </button>
                  ))
                )}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => void bulkLove()}
            disabled={bulkBusy}
            data-tip="Add the selection to Loved"
          >
            Add to Loved
          </button>
          <button
            type="button"
            className="icon-btn bulk-clear"
            aria-label="Clear selection"
            data-tip="Clear selection (Esc)"
            onClick={clearSelection}
          >
            <svg className="icon">
              <use href="#i-close" />
            </svg>
          </button>
        </div>
      ) : null}

      <div
        className="rows-scroll"
        ref={scrollRef}
        role="listbox"
        aria-label="Tracks"
        aria-multiselectable
        tabIndex={0}
        aria-activedescendant={activeTrack ? `track-row-${activeTrack.id}` : undefined}
        onKeyDown={onListKeyDown}
        onScroll={() => {
          // Only a real, positive offset is persisted: an unmounting virtualized list reports
          // a final 0 that would otherwise erase where the user actually was.
          if (sessionKey === undefined) return;
          const offset = scrollRef.current?.scrollTop ?? 0;
          if (offset > 0) rememberScrollTop(sessionKey, offset);
        }}
      >
        <div className="rows-inner" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const track = tracks[virtualRow.index];
            if (!track) return null;
            const badge = qualityBadge(track);
            const isCurrent = track.id === currentTrackId;
            const isActive = virtualRow.index === activeIndex;
            return (
              <div
                key={virtualRow.key}
                id={`track-row-${track.id}`}
                role="option"
                aria-selected={isActive || selected.has(track.id)}
                className={`row${isCurrent ? " is-playing" : ""}${isActive ? " is-active" : ""}${selected.has(track.id) ? " is-selected" : ""}${flashId === track.id ? " is-flash" : ""}`}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  height: rowHeight,
                  transform: `translateY(${virtualRow.start}px)`,
                  gridTemplateColumns: gridTemplate,
                }}
                onClick={(event) => onRowClick(event, virtualRow.index, track)}
                draggable
                onDragStart={(event) => {
                  const ids = selected.has(track.id) ? [...selected] : [track.id];
                  event.dataTransfer.setData("application/x-zylph-tracks", JSON.stringify(ids));
                  event.dataTransfer.setData("text/plain", track.title);
                  event.dataTransfer.effectAllowed = "copy";
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setActiveIndex(virtualRow.index);
                  setMenu({ track, anchor: { x: event.clientX, y: event.clientY } });
                }}
              >
                <span className="cell-idx">
                  {isCurrent ? (
                    <div
                      className={isPlaying ? "eq is-live" : "eq"}
                      aria-label={isPlaying ? "Playing" : "Paused"}
                    >
                      <i />
                      <i />
                      <i />
                      <i />
                    </div>
                  ) : (
                    virtualRow.index + 1
                  )}
                </span>
                <div className="cell-main">
                  <Artwork track={track} />
                  <div className="titles">
                    <Marquee className="t-title" text={track.title} />
                    <div className="t-sub">
                      {track.artistName || "Unknown artist"}
                      {badge ? <span className="badge-hi">{badge}</span> : null}
                      {track.missing ? <span className="badge-missing">Missing</span> : null}
                    </div>
                  </div>
                </div>
                {showAlbumCol ? <div className="cell-album">{track.albumTitle || "—"}</div> : null}
                {showYearCol ? <div className="cell-year">{track.year ?? "—"}</div> : null}
                {showDurationCol ? <div className="cell-dur">{formatDuration(track.durationMs)}</div> : null}
                {showPlaysCol ? <div className="cell-plays">{track.playCount}</div> : null}
                {showAddedCol ? <div className="cell-added">{formatAdded(track.addedAt)}</div> : null}
                <div className="cell-more">
                  <button
                    className="icon-btn row-menu"
                    aria-label={`Actions for ${track.title}`}
                    data-tip="Track actions" 
                    onClick={(event) => {
                      event.stopPropagation();
                      const rect = event.currentTarget.getBoundingClientRect();
                      setMenu({ track, anchor: { x: rect.right + 6, y: rect.top - 6 } });
                    }}
                  >
                    <svg className="icon">
                      <use href="#i-more" />
                    </svg>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {menu ? (
        <TrackMenu
          tracks={[menu.track]}
          anchor={menu.anchor}
          onClose={() => setMenu(null)}
          onToggleFavorite={onToggleFavorite}
          onLibraryChanged={onLibraryChanged}
        />
      ) : null}
    </div>
  );
}
