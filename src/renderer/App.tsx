import { useCallback, useEffect, useRef, useState } from "react";
import sprite from "./icons/sprite.svg?raw";
import { BrandMark } from "./components/BrandMark";
import { PlayerBar } from "./components/PlayerBar";
import { useKeyboard } from "./hooks/useKeyboard";
import { ipc } from "./ipc/client";
import {
  attachSessionPersistence,
  restoredQueue,
  restoredSettings,
  restoredView,
} from "./session/session";
import { useLibrary } from "./stores/libraryStore";
import { loadPlaybackPrefs } from "./stores/playbackPrefs";
import { usePlaylists } from "./stores/playlistStore";
import { attachPlayerEngine, createPlayerEngine } from "./stores/playerStore";
import { useUiStore } from "./stores/uiStore";
import { useWelcome } from "./stores/welcomeStore";
import { AlbumView } from "./views/AlbumView";
import { AlbumsView } from "./views/AlbumsView";
import { PlaylistView } from "./views/PlaylistView";
import { RecentlyView } from "./views/RecentlyView";
import { LovedView } from "./views/LovedView";
import { FoldersView } from "./views/FoldersView";
import { PreferencesView } from "./views/PreferencesView";
import { AppMenu } from "./components/AppMenu";
import { FileDropZone } from "./components/FileDropZone";
import { TooltipLayer } from "./components/TooltipLayer";
import { ArtistView } from "./views/ArtistView";
import { ArtistsView } from "./views/ArtistsView";
import { NowPlayingView } from "./views/NowPlayingView";
import { SearchView } from "./views/SearchView";
import { TracksView } from "./views/TracksView";
import { WelcomeView } from "./views/WelcomeView";

/**
 * Application shell: titlebar, rail, the active view, player bar.
 * Navigation lives in uiStore; views fetch their own data and own their content.
 */

function Icon({ id, size }: { id: string; size?: string }) {
  return (
    <svg className={size ?? "icon"}>
      <use href={`#${id}`} />
    </svg>
  );
}

const count = (value: number): string => value.toLocaleString("en-US");

function Rail() {
  const stats = useLibrary((state) => state.stats);
  const roots = useLibrary((state) => state.roots);
  const scan = useLibrary((state) => state.scan);
  const progress = useLibrary((state) => state.progress);
  const view = useUiStore((state) => state.view);
  const navigate = useUiStore((state) => state.navigate);
  const playlists = usePlaylists((state) => state.playlists);
  const playlistError = usePlaylists((state) => state.error);
  const playlistErrorScope = usePlaylists((state) => state.errorScope);
  const clearPlaylistError = usePlaylists((state) => state.clearError);
  const createPlaylist = usePlaylists((state) => state.create);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState("");

  const scanning = scan?.state === "running" || scan?.state === "cancelling";
  const percent =
    progress && progress.filesTotal && progress.filesTotal > 0
      ? Math.min(100, Math.round((progress.filesProcessed / progress.filesTotal) * 100))
      : null;

  // An album or artist detail still belongs to its shelf in the rail.
  const section: string =
    view.kind === "album"
      ? "albums"
      : view.kind === "artist"
        ? "artists"
        : view.kind;

  const item = (kind: "tracks" | "albums" | "artists", label: string, icon: string, badge?: number) => (
    <button
      className={section === kind ? "nav-item is-active" : "nav-item"}
      aria-current={section === kind ? "page" : undefined}
      onClick={() => navigate({ kind })}
    >
      <Icon id={icon} />
      {label}
      {badge !== undefined && badge > 0 ? <span className="count">{count(badge)}</span> : null}
    </button>
  );

  return (
    <nav className="rail" aria-label="Library">
      {item("tracks", "All tracks", "i-tracks", stats?.trackCount)}
      {item("albums", "Albums", "i-disc", stats?.albumCount)}
      {item("artists", "Artists", "i-artist", stats?.artistCount)}
      <button
        className={section === "recent" ? "nav-item is-active" : "nav-item"}
        aria-current={section === "recent" ? "page" : undefined}
        onClick={() => navigate({ kind: "recent" })}
      >
        <Icon id="i-clock" />
        Recently played
      </button>
      <button
        className={section === "loved" ? "nav-item is-active" : "nav-item"}
        aria-current={section === "loved" ? "page" : undefined}
        onClick={() => navigate({ kind: "loved" })}
      >
        <Icon id="i-heart" />
        Loved
        {stats !== undefined && stats !== null && stats.favoriteCount > 0 ? (
          <span className="count">{count(stats.favoriteCount)}</span>
        ) : null}
      </button>
      <button
        className={section === "folders" ? "nav-item is-active" : "nav-item"}
        aria-current={section === "folders" ? "page" : undefined}
        onClick={() => navigate({ kind: "folders" })}
      >
        <Icon id="i-folder" />
        Folders
        {roots.length > 0 ? <span className="count">{count(roots.length)}</span> : null}
      </button>

      <div className="rail-label">
        Playlists
        <button
          className="rail-add"
          aria-label="New playlist"
          data-tip="New playlist"
          onClick={() => {
            clearPlaylistError();
            setCreating((open) => !open);
          }}
        >
          <Icon id="i-plus" />
        </button>
      </div>

      {creating ? (
        <form
          className="rail-create"
          onSubmit={(event) => {
            event.preventDefault();
            const name = draft.trim();
            if (name === "") return;
            void createPlaylist(name).then((created) => {
              if (!created) return;
              setDraft("");
              setCreating(false);
              navigate({ kind: "playlist", playlistId: created.id });
            });
          }}
        >
          <input
            autoFocus
            value={draft}
            placeholder="Playlist name"
            aria-label="New playlist name"
            onChange={(event) => {
              setDraft(event.target.value);
              if (playlistError !== null) clearPlaylistError();
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setCreating(false);
                setDraft("");
                clearPlaylistError();
              }
            }}
          />
          {playlistError !== null && playlistErrorScope === "create" ? (
            <p className="rail-error" role="alert">
              {playlistError}
            </p>
          ) : null}
        </form>
      ) : null}

      {playlists.map((playlist) => (
        <button
          key={playlist.id}
          className={
            view.kind === "playlist" && view.playlistId === playlist.id
              ? "nav-item is-active"
              : "nav-item"
          }
          aria-current={
            view.kind === "playlist" && view.playlistId === playlist.id ? "page" : undefined
          }
          onClick={() => navigate({ kind: "playlist", playlistId: playlist.id })}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes("application/x-zylph-tracks")) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            event.currentTarget.classList.add("is-drop-target");
          }}
          onDragLeave={(event) => {
            event.currentTarget.classList.remove("is-drop-target");
          }}
          onDrop={(event) => {
            event.currentTarget.classList.remove("is-drop-target");
            const raw = event.dataTransfer.getData("application/x-zylph-tracks");
            if (raw === "") return;
            event.preventDefault();
            try {
              const ids: unknown = JSON.parse(raw);
              if (Array.isArray(ids) && ids.every((id) => typeof id === "number")) {
                void usePlaylists.getState().addTracks(playlist.id, ids as number[]);
              }
            } catch {
              // A foreign drag with the same type name is ignored, never thrown at the user.
            }
          }}
        >
          <Icon id="i-playlist" />
          <span className="rail-item-label">{playlist.name}</span>
          <span className="count">{count(playlist.itemCount)}</span>
        </button>
      ))}


      {scanning ? (
        <div className="rail-foot">
          <div className="scan">
            <div className="scan-row">
              <b>Scanning</b>
              <span className="pc">{percent === null ? "" : `${percent}%`}</span>
            </div>
            <div className="scan-bar">
              <i style={{ width: `${percent ?? 0}%` }} />
            </div>
          </div>
        </div>
      ) : null}
    </nav>
  );
}

function Titlebar() {
  const navigate = useUiStore((state) => state.navigate);
  const setSearchQuery = useUiStore((state) => state.setSearchQuery);
  const searchQuery = useUiStore((state) => state.searchQuery);
  const view = useUiStore((state) => state.view);
  const focusRequest = useUiStore((state) => state.focusSearchRequest);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Only react to a *new* request after mount. Reacting to the stored value on mount would
  // re-focus (and therefore re-open search) every time the shell remounts, e.g. after the
  // immersive view closes.
  const handledFocusRequest = useRef(focusRequest);

  useEffect(() => {
    if (focusRequest > handledFocusRequest.current) inputRef.current?.focus();
    handledFocusRequest.current = focusRequest;
  }, [focusRequest]);

  return (
    <header className="titlebar">
      <div className="brand">
        <BrandMark />
        <span className="brand-word">Zylph</span>
      </div>

      <div className="search" role="search">
        <Icon id="i-search" size="icon-14" />
        <input
          ref={inputRef}
          type="text"
          value={searchQuery}
          placeholder="Search"
          aria-label="Search tracks, albums and artists"
          spellCheck={false}
          onChange={(event) => {
            setSearchQuery(event.target.value);
            navigate({ kind: "search" });
          }}
          onFocus={() => {
            if (view.kind !== "search") navigate({ kind: "search" });
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setSearchQuery("");
              inputRef.current?.blur();
              navigate({ kind: "tracks" });
            }
          }}
        />
      </div>

      <div className="titlebar-spacer" />

      <div className="tb-actions">
        <AppMenu />
      </div>

      <div className="wbtns">
        <button
          className="wb"
          aria-label="Minimize"
          data-tip="Minimize"
          onClick={() => window.zylph?.window.minimize()}
        >
          <Icon id="i-min" />
        </button>
        <button
          className="wb"
          aria-label="Maximize"
          data-tip="Maximize"
          onClick={() => window.zylph?.window.toggleMaximize()}
        >
          <Icon id="i-max" />
        </button>
        <button
          className="wb close"
          aria-label="Close"
          data-tip="Close"
          onClick={() => window.zylph?.window.close()}
        >
          <Icon id="i-close" />
        </button>
      </div>
    </header>
  );
}

function ActiveView() {
  const view = useUiStore((state) => state.view);
  switch (view.kind) {
    case "tracks":
      return <TracksView />;
    case "albums":
      return <AlbumsView />;
    case "album":
      return <AlbumView albumId={view.albumId} />;
    case "artists":
      return <ArtistsView />;
    case "artist":
      return <ArtistView artistId={view.artistId} />;
    case "search":
      return <SearchView />;
    case "playlist":
      return <PlaylistView playlistId={view.playlistId} />;
    case "folders":
      return <FoldersView />;
    case "preferences":
      return <PreferencesView />;
    case "recent":
      return <RecentlyView />;
    case "loved":
      return <LovedView />;
  }
}

export default function App() {
  const init = useLibrary((state) => state.init);
  const view = useUiStore((state) => state.view);
  const rootCount = useLibrary((state) => state.roots.length);
  const replayRequested = useWelcome((state) => state.replayRequested);
  // `null` means the roots round-trip has not answered yet: draw only the window frame, so a
  // first launch never flashes the library shell before the welcome screen.
  const [welcome, setWelcome] = useState<boolean | null>(null);

  useKeyboard(welcome !== true);

  const dismissWelcome = useCallback(() => {
    useWelcome.getState().markSeen();
    setWelcome(false);
  }, []);

  useEffect(() => {
    let alive = true;
    void ipc.roots
      .list()
      .then((roots) => {
        if (!alive) return;
        const firstRun = useWelcome.getState();
        // A profile that already has a library never sees the first-run screen; record the
        // flag so it cannot appear later by accident.
        if (roots.length > 0 && !firstRun.seen) firstRun.markSeen();
        setWelcome(roots.length === 0 && !firstRun.seen);
      })
      .catch(() => {
        if (alive) setWelcome(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  // A folder dropped on the welcome screen is added by FileDropZone: leave as soon as it
  // lands. Only the genuine first-run screen leaves automatically — a replay opened from
  // About must stay open even though the profile already has a library.
  useEffect(() => {
    if (welcome === true && rootCount > 0 && !useWelcome.getState().seen) dismissWelcome();
  }, [welcome, rootCount, dismissWelcome]);

  // Preferences → About can reopen the screen without clearing the persisted flag.
  useEffect(() => {
    if (!replayRequested) return;
    useWelcome.getState().clearReplay();
    setWelcome(true);
  }, [replayRequested]);

  useEffect(() => {
    // A drag can end outside the rail item it was over; never leave the highlight behind.
    const clearDropTargets = (): void => {
      for (const element of Array.from(document.querySelectorAll(".is-drop-target"))) {
        element.classList.remove("is-drop-target");
      }
    };
    window.addEventListener("dragend", clearDropTargets);
    window.addEventListener("drop", clearDropTargets);
    return () => {
      window.removeEventListener("dragend", clearDropTargets);
      window.removeEventListener("drop", clearDropTargets);
    };
  }, []);

  useEffect(() => {
    // Proves the preload bridge and one IPC round-trip on boot; the e2e test asserts this line.
    const bridge = window.zylph;
    if (!bridge) {
      console.info("[zylph] no preload bridge (design preview)");
      return;
    }
    void bridge.app.info().then((result) => {
      if (result.ok) {
        const { name, version, electron } = result.value;
        console.info(`[zylph] ${name} ${version} · electron ${electron} · bridge ok`);
      } else {
        console.error(`[zylph] bridge failed: ${result.error}`);
      }
    });
  }, []);

  useEffect(() => {
    void init();
    void usePlaylists.getState().refresh();
  }, [init]);

  useEffect(() => {
    // The engine owns playback; the store is its mirror. One AudioContext per window.
    // Boot order matters: saved settings exist before the first playback, the saved view is
    // applied before views fetch, and the queue is restored paused at its saved position.
    const saved = restoredSettings();
    const engine = createPlayerEngine({ settings: saved });
    const detach = attachPlayerEngine(engine);
    const detachPersistence = attachSessionPersistence();

    // The saved output is applied as soon as the engine exists, so restored playback never
    // starts on the system default first. A stale/rejected device must not block boot.
    const savedOutputDeviceId = loadPlaybackPrefs().outputDeviceId;
    if (savedOutputDeviceId !== null) {
      void engine.setOutputDevice(savedOutputDeviceId).catch(() => undefined);
    }

    const view = restoredView();
    if (view) useUiStore.setState({ view });

    engine.setShuffle(saved.shuffle);
    engine.setRepeat(saved.repeat);

    const queue = restoredQueue();
    if (queue) {
      void engine
        .restoreQueue(queue.items, queue.cursor, queue.positionMs, queue.order)
        .catch(() => undefined);
    }

    return () => {
      detachPersistence();
      detach();
      void engine.dispose();
    };
  }, []);

  if (welcome === null) {
    return (
      <>
        <div className="icon-sprite" aria-hidden dangerouslySetInnerHTML={{ __html: sprite }} />
        <div className="win is-checking">
          <Titlebar />
        </div>
      </>
    );
  }

  if (welcome) {
    return (
      <>
        <div className="icon-sprite" aria-hidden dangerouslySetInnerHTML={{ __html: sprite }} />
        <div className="win welcome-shell">
          <Titlebar />
          <WelcomeView onDone={dismissWelcome} />
        </div>
        <FileDropZone />
        <TooltipLayer />
      </>
    );
  }

  return (
    <>
      <div className="icon-sprite" aria-hidden dangerouslySetInnerHTML={{ __html: sprite }} />
      {/*
        The shell stays mounted under the immersive overlay. Unmounting it would destroy the
        control that opened the overlay (breaking focus restore), drop the library's scroll
        position and re-run every view's effects on the way back. `inert` keeps the shell out
        of the tab order while the overlay owns the screen.
      */}
      <div className="win" inert={view.kind === "nowplaying" ? true : undefined}>
        <Titlebar />
        <div className="shell">
          <Rail />
          <ActiveView />
        </div>
        <PlayerBar />
      </div>
      {view.kind === "nowplaying" ? <NowPlayingView /> : null}
      <FileDropZone />
      <TooltipLayer />
    </>
  );
}
