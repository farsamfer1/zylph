import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useMenuKeys } from "../hooks/useMenuKeys";
import { ipc } from "../ipc/client";
import type { Track } from "../../shared/types/track";
import { usePlaylists } from "../stores/playlistStore";
import { useUiStore } from "../stores/uiStore";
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
}: {
  tracks: Track[];
  anchor: TrackMenuAnchor;
  onClose: () => void;
  onToggleFavorite?: () => void;
}) {
  const single = tracks.length === 1 ? (tracks[0] ?? null) : null;
  const hasCurrentQueueItem = useQueueStore((state) => state.cursor >= 0);
  const [favorite, setFavorite] = useState<boolean | null>(null);
  const playlists = usePlaylists((state) => state.playlists);
  const create = usePlaylists((state) => state.create);
  const addTracks = usePlaylists((state) => state.addTracks);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const onMenuKeyDown = useMenuKeys(panelRef);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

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
    const playlist = await create(trimmed);
    if (playlist) await addTracks(playlist.id, trackIds);
    setBusy(false);
    onClose();
  };

  const enqueue = (): void => {
    const queue = useQueueStore.getState();
    for (const track of tracks) queue.enqueue(queueItemFromTrack(track));
    onClose();
  };

  const playNext = (): void => {
    const queue = useQueueStore.getState();
    // Insert in reverse so the first selected track ends up first in line.
    for (const track of [...tracks].reverse()) queue.playNext(queueItemFromTrack(track));
    onClose();
  };

  const style = {
    left: Math.min(anchor.x, window.innerWidth - 240),
    top: Math.min(anchor.y, window.innerHeight - 320),
  };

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
            onChange={(event) => setName(event.target.value)}
          />
          <button type="submit" className="btn btn-primary" disabled={busy || name.trim() === ""}>
            Create
          </button>
        </form>
      ) : (
        <button
          role="menuitem"
          className="track-menu-item"
          onClick={() => setCreating(true)}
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

      {hasCurrentQueueItem ? (
        <button role="menuitem" className="track-menu-item" onClick={playNext}>
          Play next
        </button>
      ) : null}
      <button role="menuitem" className="track-menu-item" onClick={enqueue}>
        Add to queue
      </button>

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
    </div>,
    document.body,
  );
}
