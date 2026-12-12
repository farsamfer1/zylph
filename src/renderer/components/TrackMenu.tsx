import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useMenuKeys } from "../hooks/useMenuKeys";
import { ipc } from "../ipc/client";
import type { Track } from "../../shared/types/track";
import { usePlaylists } from "../stores/playlistStore";
import { useUiStore } from "../stores/uiStore";
import { clampMenuPosition } from "../lib/menuPosition";
import { queueItemFromTrack } from "../stores/playerStore";
import { useQueueStore } from "../stores/queueStore";
import { useLibrary } from "../stores/libraryStore";

/**
 * Per-track menu: add to a playlist, start a new playlist with it, or queue it.
 * Rendered in a portal so a scrolled, virtualized table cannot clip it.
 */

export interface TrackMenuAnchor {
  x: number;
  y: number;
}

const body = (): HTMLElement => document.body;

export function TrackMenu({
  tracks,
  anchor,
  onClose,
  onToggleFavorite,
  onLibraryChanged,
}: {
  tracks: Track[];
  anchor: TrackMenuAnchor;
  onClose: () => void;
  onToggleFavorite?: () => void;
  /** The host list owns its rows and must refetch after an index mutation. */
  onLibraryChanged?: () => void;
}) {
  const single = tracks.length === 1 ? (tracks[0] ?? null) : null;
  const hasCurrentQueueItem = useQueueStore((state) => state.cursor >= 0);
  const [favorite, setFavorite] = useState<boolean | null>(null);
  const playlists = usePlaylists((state) => state.playlists);
  const create = usePlaylists((state) => state.create);
  const addTracks = usePlaylists((state) => state.addTracks);
  const playlistError = usePlaylists((state) => state.error);
  const playlistErrorScope = usePlaylists((state) => state.errorScope);
  const clearPlaylistError = usePlaylists((state) => state.clearError);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const removeItemRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const onMenuKeyDown = useMenuKeys(panelRef);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  // The menu is a keyboard surface, not a mouse-only popover: focus lands on its first item,
  // arrow keys walk it (useMenuKeys), Escape closes it, and closing hands focus back to the
  // row button that opened it. The global shortcut layer stands down while it is up.
  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    useUiStore.getState().enterMenu();
    panelRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    return () => {
      useUiStore.getState().exitMenu();
      const opener = openerRef.current;
      const active = document.activeElement;
      // Only take focus back when it would otherwise fall to <body>: a menu action that
      // opens its own input (new playlist) must keep that input focused.
      if (opener !== null && opener.isConnected && (active === null || active === body())) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);

  // Measure once rendered: a guessed width/height lets long menus run off the bottom edge.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (panel === null) return;
    const place = (): void => {
      const rect = panel.getBoundingClientRect();
      setPosition(
        clampMenuPosition(anchor.x, anchor.y, rect.width, rect.height, {
          width: window.innerWidth,
          height: window.innerHeight,
        }),
      );
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [anchor.x, anchor.y]);

  useEffect(() => {
    if (single === null) return;
    let alive = true;
    void ipc.favorites
      .state(single.id)
      .then((result) => {
        if (alive) setFavorite(result.favorite);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [single]);

  const toggleFavorite = async (): Promise<void> => {
    if (single === null) return;
    try {
      const result = await ipc.favorites.toggle(single.id);
      if (result !== null) setFavorite(result.favorite);
      // Stats drive the rail count; refresh without blocking the menu.
      void useLibrary.getState().refresh();
      onToggleFavorite?.();
    } catch {
      // A failed toggle leaves the menu open with the previous state.
    }
  };

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (!panelRef.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const trackIds = tracks.map((track) => track.id);

  const addTo = async (playlistId: number): Promise<void> => {
    setBusy(true);
    await addTracks(playlistId, trackIds);
    setBusy(false);
    onClose();
  };

  const createAndAdd = async (): Promise<void> => {
    const trimmed = name.trim();
    if (trimmed === "") return;
    setBusy(true);
    clearPlaylistError();
    const playlist = await create(trimmed);
    if (!playlist) {
      // Keep the inline form open so the duplicate-name error is visible and fixable.
      setBusy(false);
      return;
    }
    await addTracks(playlist.id, trackIds);
    setBusy(false);
    onClose();
  };

  // A missing row still has a library entry, but no file behind it: queueing it can only fail
  // at load time, so the queue actions leave those rows out (and disappear when nothing in the
  // selection is queueable).
  const queueable = tracks.filter((track) => !track.missing);

  const enqueue = (): void => {
    const queue = useQueueStore.getState();
    for (const track of queueable) queue.enqueue(queueItemFromTrack(track));
    onClose();
  };

  const playNext = (): void => {
    const queue = useQueueStore.getState();
    // Insert in reverse so the first selected track ends up first in line.
    for (const track of [...queueable].reverse()) queue.playNext(queueItemFromTrack(track));
    onClose();
  };

  const removeFromLibrary = async (): Promise<void> => {
    if (single === null) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      await ipc.removeTracks([single.id]);
      // A queued copy of the row would load a track id that no longer resolves: drop those
      // queue positions too (descending, so each removal does not shift the next one).
      const queue = useQueueStore.getState();
      const positions: number[] = [];
      queue.order.forEach((itemIndex, position) => {
        const item = queue.items[itemIndex];
        if (item !== undefined && item.trackId === single.id) positions.push(position);
      });
      for (const position of positions.sort((left, right) => right - left)) queue.removeAt(position);
      await useLibrary.getState().refresh();
      // The cascade removed the row from every playlist too: the rail and this menu's playlist
      // list read their counts from that store, so they must not keep showing the old numbers.
      void usePlaylists.getState().refresh();
      onLibraryChanged?.();
      onClose();
    } catch (caught) {
      setRemoveError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRemoving(false);
    }
  };

  const style =
    position === null ? { left: anchor.x, top: anchor.y } : { left: position.x, top: position.y };

  return createPortal(
    <div
      className="track-menu"
      style={style}
      role="menu"
      aria-label="Track actions"
      ref={panelRef}
      onKeyDown={onMenuKeyDown}
    >
      <div className="track-menu-label">Add to playlist</div>

      {playlists.length === 0 ? (
        <div className="track-menu-empty">No playlists yet</div>
      ) : (
        playlists.map((playlist) => (
          <button
            key={playlist.id}
            role="menuitem"
            className="track-menu-item"
            disabled={busy}
            onClick={() => void addTo(playlist.id)}
          >
            {playlist.name}
            <span className="track-menu-count">{playlist.itemCount}</span>
          </button>
        ))
      )}

      {creating ? (
        <>
          <form
            className="track-menu-new"
            onSubmit={(event) => {
              event.preventDefault();
              void createAndAdd();
            }}
          >
            <input
              autoFocus
              value={name}
              placeholder="Playlist name"
              aria-label="New playlist name"
              onChange={(event) => {
                setName(event.target.value);
                if (playlistError !== null) clearPlaylistError();
              }}
            />
            <button type="submit" className="btn btn-primary" disabled={busy || name.trim() === ""}>
              Create
            </button>
          </form>
          {playlistError !== null && playlistErrorScope === "create" ? (
            <div className="track-menu-error" role="alert">
              {playlistError}
            </div>
          ) : null}
        </>
      ) : (
        <button
          role="menuitem"
          className="track-menu-item"
          onClick={() => {
            clearPlaylistError();
            setCreating(true);
          }}
        >
          New playlist…
        </button>
      )}

      <div className="track-menu-divider" />

      {single !== null ? (
        <button role="menuitem" className="track-menu-item" onClick={() => void toggleFavorite()}>
          {favorite === true ? "Remove from Loved" : "Add to Loved"}
        </button>
      ) : null}

      {hasCurrentQueueItem && queueable.length > 0 ? (
        <button role="menuitem" className="track-menu-item" onClick={playNext}>
          Play next
        </button>
      ) : null}
      {queueable.length > 0 ? (
        <button role="menuitem" className="track-menu-item" onClick={enqueue}>
          Add to queue
        </button>
      ) : null}

      {tracks.length === 1 ? (
        <button
          role="menuitem"
          className="track-menu-item"
          onClick={() => {
            const track = tracks[0];
            onClose();
            if (track) void ipc.reveal(track.id).catch(() => undefined);
          }}
        >
          Show in folder
        </button>
      ) : null}

      {single !== null ? (
        <>
          <div className="track-menu-divider" />
          {confirmingRemove ? (
            <div className="track-menu-confirm">
              <span>
                {single.missing
                  ? "Remove this missing entry from the library? It is also removed from playlists, play history and Loved; the file on disk is not touched."
                  : "Remove this entry from the library? It is also removed from playlists, play history and Loved. The file on disk is not touched — a later rescan will index it again if it is still there."}
              </span>
              {removeError !== null ? <span>{removeError}</span> : null}
              <div className="track-menu-confirm-actions">
                <button
                  className="btn btn-ghost"
                  autoFocus
                  onClick={() => {
                    setConfirmingRemove(false);
                    setRemoveError(null);
                    // Keep unmounts with the confirmation; return focus to the item that
                    // opened it instead of dropping to <body> inside the open menu.
                    window.requestAnimationFrame(() =>
                      removeItemRef.current?.focus({ preventScroll: true }),
                    );
                  }}
                >
                  Keep
                </button>
                <button className="btn btn-danger" disabled={removing} onClick={() => void removeFromLibrary()}>
                  {removing ? "Removing…" : "Remove"}
                </button>
              </div>
            </div>
          ) : (
            <button
              ref={removeItemRef}
              role="menuitem"
              className="track-menu-item is-danger"
              onClick={() => setConfirmingRemove(true)}
            >
              Remove from library…
            </button>
          )}
        </>
      ) : null}
    </div>,
    document.body,
  );
}
