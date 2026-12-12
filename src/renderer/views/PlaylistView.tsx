import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Cover } from "../components/Cover";
import type { PlaylistItem } from "../../shared/types/playlist";
import { useMenuKeys } from "../hooks/useMenuKeys";
import { ipc } from "../ipc/client";
import { formatDuration, plural } from "../lib/format";
import { clampMenuPosition } from "../lib/menuPosition";
import { playableItems, usePlaylists } from "../stores/playlistStore";
import { usePlayerStore } from "../stores/playerStore";
import { useUiStore } from "../stores/uiStore";

/**
 * Playlist detail: an ordered list the user owns, so missing tracks are shown and stays
 * explicit rather than cleaned up behind their back. Ordering is manual (up/down buttons,
 * keyboard accessible) — a drag handle can replace it later without changing the contract.
 */

interface PlaylistRowDrag {
  dragging: boolean;
  dropBefore: boolean;
  dropAfter: boolean;
  onDragStart: (event: React.DragEvent<HTMLDivElement>) => void;
  onDragOver: (event: React.DragEvent<HTMLDivElement>) => void;
  onDragLeave: () => void;
  onDrop: (event: React.DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
}

function PlaylistRow({
  item,
  index,
  total,
  currentTrackId,
  onRemove,
  onMove,
  drag,
}: {
  item: PlaylistItem;
  index: number;
  total: number;
  currentTrackId: number | null;
  onRemove: () => void;
  onMove: (toIndex: number) => void;
  drag: PlaylistRowDrag;
}) {
  const track = item.track;
  const isCurrent = track !== null && track.id === currentTrackId;
  const playing = usePlayerStore((state) => state.status === "playing");

  return (
    <div
      className={`row playlist-row${isCurrent ? " is-playing" : ""}${drag.dragging ? " is-dragging" : ""}${
        drag.dropBefore ? " is-drop-before" : ""
      }${drag.dropAfter ? " is-drop-after" : ""}`}
      draggable
      onDragStart={drag.onDragStart}
      onDragOver={drag.onDragOver}
      onDragLeave={drag.onDragLeave}
      onDrop={drag.onDrop}
      onDragEnd={drag.onDragEnd}
    >
      <span className="cell-idx">
        {isCurrent ? (
          <div className={playing ? "eq is-live" : "eq"} aria-label={playing ? "Playing" : "Paused"}>
            <i />
            <i />
            <i />
            <i />
          </div>
        ) : (
          index + 1
        )}
      </span>
      <div className="cell-main">
        <Cover
          artId={track?.artId}
          seedId={track?.albumId ?? item.trackId}
          className="art"
          loading="lazy"
        />
        <div className="titles">
          <div className="t-title">{track?.title ?? "Missing track"}</div>
          <div className="t-sub">
            {item.missing ? (
              <span className="badge-missing">Missing from library</span>
            ) : (
              track?.artistName ?? "Unknown artist"
            )}
          </div>
        </div>
      </div>
      <div className="cell-album">{track?.albumTitle ?? "—"}</div>
      <div className="cell-dur">{track ? formatDuration(track.durationMs) : "—"}</div>
      <div className="cell-actions">
        <button
          className="icon-btn"
          aria-label="Move up"
          data-tip="Move up"
          disabled={index === 0}
          onClick={() => onMove(index - 1)}
        >
          <svg className="icon icon-up">
            <use href="#i-chev-down" />
          </svg>
        </button>
        <button
          className="icon-btn"
          aria-label="Move down"
          data-tip="Move down"
          disabled={index === total - 1}
          onClick={() => onMove(index + 1)}
        >
          <svg className="icon">
            <use href="#i-chev-down" />
          </svg>
        </button>
        <button
          className="icon-btn"
          aria-label="Remove from playlist"
          data-tip="Remove from playlist"
          onClick={onRemove}
        >
          <svg className="icon">
            <use href="#i-close" />
          </svg>
        </button>
      </div>
    </div>
  );
}

export function PlaylistView({ playlistId }: { playlistId: number }) {
  const detail = usePlaylists((state) => state.detail);
  const error = usePlaylists((state) => state.error);
  const errorScope = usePlaylists((state) => state.errorScope);
  const open = usePlaylists((state) => state.open);
  const refresh = usePlaylists((state) => state.refresh);
  const removeItem = usePlaylists((state) => state.removeItem);
  const moveItem = usePlaylists((state) => state.moveItem);
  const remove = usePlaylists((state) => state.remove);
  const rename = usePlaylists((state) => state.rename);
  const currentTrackId = usePlayerStore((state) => state.trackId);
  const navigate = useUiStore((state) => state.navigate);
  const loadMoreItems = usePlaylists((state) => state.loadMore);
  const loadAllItems = usePlaylists((state) => state.loadAllItems);
  const loadingMore = usePlaylists((state) => state.loadingMore);
  const [drag, setDrag] = useState<{ itemId: number; index: number } | null>(null);
  const [dropTarget, setDropTarget] = useState<{ index: number; after: boolean } | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const deleteItemRef = useRef<HTMLButtonElement | null>(null);
  const menuOpenerRef = useRef<HTMLElement | null>(null);
  const actionsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [menuPlacement, setMenuPlacement] = useState<{ x: number; y: number } | null>(null);
  const onMenuKeyDown = useMenuKeys(menuRef);

  /** Closing the menu also drops the two-step delete state: it belongs to one menu session. */
  const closeMenu = useCallback((): void => {
    setMenu(null);
    setConfirmingDelete(false);
  }, []);

  useEffect(() => {
    void open(playlistId);
    void refresh();
  }, [open, refresh, playlistId]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 8_000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useLayoutEffect(() => {
    if (!menu) {
      setMenuPlacement(null);
      return;
    }
    const panel = menuRef.current;
    if (panel === null) return;
    const place = (): void => {
      const rect = panel.getBoundingClientRect();
      setMenuPlacement(
        clampMenuPosition(menu.x, menu.y, rect.width, rect.height, {
          width: window.innerWidth,
          height: window.innerHeight,
        }),
      );
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    // The menu owns the keyboard while it is open: focus moves into it, arrows walk it, and
    // closing returns focus to the button that opened it (never to <body>).
    menuOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    useUiStore.getState().enterMenu();
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    const onPointerDown = (event: PointerEvent): void => {
      // The actions button is a toggle, not "outside": closing it on pointerdown would make
      // its click handler immediately reopen the menu.
      if (actionsTriggerRef.current?.contains(event.target as Node)) return;
      if (!menuRef.current?.contains(event.target as Node)) closeMenu();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeMenu();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
      useUiStore.getState().exitMenu();
      const opener = menuOpenerRef.current;
      const active = document.activeElement;
      if (opener !== null && opener.isConnected && (active === null || active === document.body)) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [menu, closeMenu]);

  const loading = detail === null || detail.playlist.id !== playlistId;
  const items = detail?.items.items ?? [];
  const playable = playableItems(detail).map((item) => item.track).filter((track) => track !== null);
  // Only disable Play once every item is loaded and none is playable; a later page may still
  // contain playable tracks, and play() fetches all pages before starting.
  const noPlayableKnown = playable.length === 0 && items.length >= (detail?.playlist.itemCount ?? 0);

  const importM3u = async (): Promise<void> => {
    if (!detail) return;
    closeMenu();
    try {
      const result = await ipc.playlists.importM3u({ playlistId: detail.playlist.id });
      if (result.canceled) return;
      await open(detail.playlist.id);
      await refresh();
      const parts = [`Imported ${result.imported} ${result.imported === 1 ? "track" : "tracks"}`];
      if (result.unresolved > 0) parts.push(`${result.unresolved} not in the library`);
      if (result.skipped > 0) parts.push(`${result.skipped} already present`);
      setNotice(parts.join(" · "));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  };

  const exportM3u = async (): Promise<void> => {
    if (!detail) return;
    closeMenu();
    try {
      const result = await ipc.playlists.exportM3u({ playlistId: detail.playlist.id });
      if (result.canceled) return;
      const name = result.path?.split("/").pop() ?? "playlist.m3u";
      const skipped = result.skipped > 0 ? ` · ${result.skipped} skipped` : "";
      setNotice(`Wrote ${result.written} ${result.written === 1 ? "track" : "tracks"} to ${name}${skipped}`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  };

  const commitRename = async (): Promise<void> => {
    if (!detail || renaming === null) return;
    const name = renaming.trim();
    setRenaming(null);
    if (name === "" || name === detail.playlist.name) return;
    await rename(detail.playlist.id, name);
  };

  const deletePlaylist = async (): Promise<void> => {
    if (!detail) return;
    const playlistIdToDelete = detail.playlist.id;
    closeMenu();
    const deleted = await remove(playlistIdToDelete);
    if (deleted) useUiStore.getState().forgetPlaylist(playlistIdToDelete);
  };

  const play = async (shuffle: boolean): Promise<void> => {
    if (loading || preparing) return;
    setPreparing(true);
    setNotice(null);
    try {
      const all = await loadAllItems(playlistId);
      const playableAll = all.flatMap((item) =>
        item.track !== null && !item.missing ? [item.track] : [],
      );
      if (playableAll.length === 0) {
        setNotice("Nothing in this playlist is playable.");
        return;
      }
      const player = usePlayerStore.getState();
      player.setShuffle(shuffle);
      void player.playTracks(playableAll, 0, "playlist");
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setPreparing(false);
    }
  };

  /**
   * Drag-to-reorder. The drop index is computed in the current order, then converted to the
   * post-removal index the data layer expects (it removes the item before inserting it).
   */
  const dropIndex = (): number | null => {
    if (drag === null || dropTarget === null) return null;
    const raw = dropTarget.index + (dropTarget.after ? 1 : 0);
    const target = drag.index < raw ? raw - 1 : raw;
    return Math.max(0, Math.min(items.length - 1, target));
  };

  const rowDrag = (item: PlaylistItem, index: number): PlaylistRowDrag => ({
    dragging: drag?.itemId === item.itemId,
    dropBefore: dropTarget?.index === index && dropTarget.after === false,
    dropAfter: dropTarget?.index === index && dropTarget.after === true,
    onDragStart: (event) => {
      event.dataTransfer.setData("application/x-zylph-playlist-item", String(item.itemId));
      event.dataTransfer.effectAllowed = "move";
      setDrag({ itemId: item.itemId, index });
    },
    onDragOver: (event) => {
      if (!event.dataTransfer.types.includes("application/x-zylph-playlist-item")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const rect = event.currentTarget.getBoundingClientRect();
      const after = event.clientY - rect.top > rect.height / 2;
      setDropTarget((current) =>
        current !== null && current.index === index && current.after === after
          ? current
          : { index, after },
      );
    },
    onDragLeave: () => {
      setDropTarget((current) => (current !== null && current.index === index ? null : current));
    },
    onDrop: (event) => {
      event.preventDefault();
      const target = dropIndex();
      const movedItem = drag?.itemId ?? Number(event.dataTransfer.getData("application/x-zylph-playlist-item"));
      setDrag(null);
      setDropTarget(null);
      if (target !== null && Number.isInteger(movedItem) && target !== drag?.index) {
        void moveItem(playlistId, movedItem, target);
      }
    },
    onDragEnd: () => {
      setDrag(null);
      setDropTarget(null);
    },
  });

  const onListScroll = (): void => {
    const element = scrollRef.current;
    if (element === null || loadingMore) return;
    if (element.scrollTop + element.clientHeight >= element.scrollHeight - 240) {
      void loadMoreItems(playlistId);
    }
  };

  return (
    <main className="stage">
      <div className="page-head">
        <div>
          <div className="eyebrow">Playlist</div>
          {renaming !== null ? (
            <input
              className="page-title-input"
              value={renaming}
              autoFocus
              aria-label="Playlist name"
              onChange={(event) => setRenaming(event.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void commitRename();
                } else if (event.key === "Escape") {
                  event.stopPropagation();
                  setRenaming(null);
                }
              }}
            />
          ) : (
            <h1 className="page-title">{loading ? "…" : (detail?.playlist.name ?? "Playlist")}</h1>
          )}
          {!loading && detail ? (
            <div className="page-meta">
              <span>{plural(detail.playlist.itemCount, "track")}</span>
              <span className="sep">/</span>
              <span>{formatDuration(detail.playlist.durationMs)}</span>
            </div>
          ) : null}
        </div>
        <div className="head-actions">
          <button
            className="btn btn-primary"
            disabled={loading || preparing || noPlayableKnown}
            aria-busy={preparing}
            onClick={() => void play(false)}
          >
            Play
          </button>
          <button
            className="btn btn-ghost"
            disabled={loading || preparing || noPlayableKnown}
            aria-busy={preparing}
            onClick={() => void play(true)}
          >
            Shuffle
          </button>
          <button
            ref={actionsTriggerRef}
            className="icon-btn"
            aria-label="Playlist actions"
            data-tip="Playlist actions"
            disabled={loading}
            onClick={(event) => {
              if (menu !== null) {
                closeMenu();
                return;
              }
              const rect = event.currentTarget.getBoundingClientRect();
              setConfirmingDelete(false);
              setMenu({ x: Math.min(rect.left - 190, window.innerWidth - 240), y: rect.bottom + 6 });
            }}
          >
            <svg className="icon">
              <use href="#i-more" />
            </svg>
          </button>
        </div>
      </div>

      {error !== null && errorScope !== "create" ? (
        <p className="page-notice page-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="page-notice" role="status">
          {notice}
        </p>
      ) : null}

      {loading && error !== null && errorScope !== "create" ? (
        <div className="stage-empty">
          <div className="es-title">This playlist is unavailable</div>
          <p className="es-sub">{error}</p>
          <button className="btn btn-ghost" onClick={() => navigate({ kind: "tracks" })}>
            Back to library
          </button>
        </div>
      ) : loading ? (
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
                <div className="cell-actions" />
              </div>
            ))}
          </div>
        </div>
      ) : items.length === 0 ? (
        <div className="stage-empty">
          <div className="es-title">This playlist is empty</div>
          <p className="es-sub">Add tracks from the library with the menu on any row.</p>
          <button className="btn btn-ghost" onClick={() => void importM3u()}>
            Import m3u…
          </button>
        </div>
      ) : (
        <div className="table table-playlist">
          <div className="thead">
            <span className="num">#</span>
            <span>Title</span>
            <span>Album</span>
            <span className="end">Time</span>
            <span />
          </div>
          <div
            className="rows-scroll"
            ref={scrollRef}
            onScroll={onListScroll}
            aria-busy={loadingMore}
          >
            <div className="rows-inner" style={{ height: items.length * 44 }}>
              {items.map((item, index) => (
                <div
                  key={item.itemId}
                  style={{
                    position: "absolute",
                    top: index * 44,
                    left: 0,
                    right: 0,
                    height: 44,
                  }}
                >
                  <PlaylistRow
                    item={item}
                    index={index}
                    total={detail.playlist.itemCount}
                    currentTrackId={currentTrackId}
                    onRemove={() => void removeItem(playlistId, item.itemId)}
                    onMove={(toIndex) => void moveItem(playlistId, item.itemId, toIndex)}
                    drag={rowDrag(item, index)}
                  />
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {menu
        ? createPortal(
            <div
              className="track-menu"
              style={
                menuPlacement === null
                  ? { left: menu.x, top: menu.y }
                  : { left: menuPlacement.x, top: menuPlacement.y }
              }
              role="menu"
              aria-label="Playlist actions"
              ref={menuRef}
              onKeyDown={onMenuKeyDown}
            >
              <button
                role="menuitem"
                className="track-menu-item"
                onClick={() => {
                  closeMenu();
                  setRenaming(detail?.playlist.name ?? "");
                }}
              >
                Rename playlist…
              </button>
              <button role="menuitem" className="track-menu-item" onClick={() => void importM3u()}>
                Import m3u into playlist…
              </button>
              <button role="menuitem" className="track-menu-item" onClick={() => void exportM3u()}>
                Export as m3u…
              </button>
              <div className="track-menu-divider" />
              {confirmingDelete ? (
                <div className="track-menu-confirm">
                  <span>Delete this playlist? The files stay on disk.</span>
                  <div className="track-menu-confirm-actions">
                    <button
                      className="btn btn-ghost"
                      autoFocus
                      onClick={() => {
                        setConfirmingDelete(false);
                        // Keep unmounts with the confirmation; without this the menu stays
                        // open with focus on <body> and its arrow keys dead.
                        window.requestAnimationFrame(() =>
                          deleteItemRef.current?.focus({ preventScroll: true }),
                        );
                      }}
                    >
                      Keep
                    </button>
                    <button className="btn btn-danger" onClick={() => void deletePlaylist()}>
                      Delete playlist
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  ref={deleteItemRef}
                  role="menuitem"
                  className="track-menu-item is-danger"
                  onClick={() => setConfirmingDelete(true)}
                >
                  Delete playlist
                </button>
              )}
            </div>,
            document.body,
          )
        : null}
    </main>
  );
}
