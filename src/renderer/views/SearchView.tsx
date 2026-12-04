import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Cover } from "../components/Cover";
import type { AlbumSummary } from "../../shared/types/album";
import type { ArtistSummary } from "../../shared/types/artist";
import type { SearchResults } from "../../shared/types/search";
import type { Track } from "../../shared/types/track";
import { ipc } from "../ipc/client";
import { plural } from "../lib/format";
import { usePlayerStore } from "../stores/playerStore";
import { useUiStore } from "../stores/uiStore";

/**
 * Search results: the FTS track page plus folded prefix matches for albums and artists.
 * Debounced so typing never queues a query per keystroke; the index answers in ~1 ms.
 *
 * Keyboard contract: the grouped results form one listbox and
 * one tab stop. Arrow keys move an active option across the whole flattened result set in DOM
 * order, Home/End jump, Enter activates. Arrow keys pressed in the titlebar search field hand
 * focus to the list, so typing a query and pressing ↓ lands on the first result — the same
 * interaction as a picker. The listbox owns its arrow keys and stops them before the global
 * layer can treat them as seek/volume shortcuts.
 */

const SEARCH_DEBOUNCE_MS = 120;
const MIN_QUERY = 2;

type State =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; results: SearchResults }
  | { status: "error"; message: string };

/** One navigable result. Order in this array is DOM order across the three groups. */
type SearchRow =
  | { kind: "track"; track: Track; trackIndex: number; index: number }
  | { kind: "album"; album: AlbumSummary; index: number }
  | { kind: "artist"; artist: ArtistSummary; index: number };

interface RowGroup {
  key: "tracks" | "albums" | "artists";
  label: string;
  rows: SearchRow[];
}

/** Screen-local additions only: the active row gets a ring, never colour alone (§10, §13). */
const SEARCH_NAV_CSS = `
  .search-results { outline: none; }
  .search-results:focus-visible { outline: none; }
  .result-row { cursor: default; }
  .result-row.is-active {
    background: var(--selected);
    box-shadow: inset 0 0 0 1px var(--amber-hi);
  }
  .result-row.is-active:hover { background: var(--raise); }
`;

const rowKey = (row: SearchRow): string =>
  row.kind === "track"
    ? `track-${row.track.id}`
    : row.kind === "album"
      ? `album-${row.album.id}`
      : `artist-${row.artist.id}`;

function ResultRow({
  row,
  selected,
  onActivate,
}: {
  row: SearchRow;
  selected: boolean;
  onActivate: () => void;
}) {
  let artId: number | null = null;
  let seedId = 0;
  let title = "";
  let sub = "";

  if (row.kind === "track") {
    artId = row.track.artId;
    seedId = row.track.albumId ?? row.track.id;
    title = row.track.title;
    sub = `${row.track.artistName || "Unknown artist"}${row.track.albumTitle ? ` · ${row.track.albumTitle}` : ""}`;
  } else if (row.kind === "album") {
    artId = row.album.artId;
    seedId = row.album.id;
    title = row.album.title;
    sub = `${row.album.albumArtistName ?? "Unknown artist"}${row.album.year ? ` · ${row.album.year}` : ""}`;
  } else {
    seedId = row.artist.id;
    title = row.artist.name;
    sub = plural(row.artist.albumCount, "album");
  }

  return (
    <div
      id={`search-result-${row.index}`}
      role="option"
      aria-selected={selected}
      tabIndex={-1}
      className={selected ? "result-row is-active" : "result-row"}
      onClick={onActivate}
    >
      <Cover artId={artId} seedId={seedId} className="art" loading="lazy" />
      <span className="result-text">
        <span className="t-title">{title}</span>
        <span className="t-sub">{sub}</span>
      </span>
    </div>
  );
}

export function SearchView() {
  const query = useUiStore((state) => state.searchQuery);
  const navigate = useUiStore((state) => state.navigate);
  const [state, setState] = useState<State>({ status: "idle" });
  const [activeIndex, setActiveIndex] = useState(-1);
  const listRef = useRef<HTMLDivElement | null>(null);
  const requestId = useRef(0);

  useEffect(() => {
    const text = query.trim();
    if (text.length < MIN_QUERY) {
      requestId.current += 1;
      setState({ status: "idle" });
      return;
    }

    setState({ status: "loading" });
    const id = requestId.current + 1;
    requestId.current = id;

    const timer = setTimeout(() => {
      void ipc
        .search(text, 100)
        .then((results) => {
          if (requestId.current === id) setState({ status: "ready", results });
        })
        .catch((error: unknown) => {
          if (requestId.current === id) {
            setState({ status: "error", message: error instanceof Error ? error.message : String(error) });
          }
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [query]);

  const { rows, groups } = useMemo<{ rows: SearchRow[]; groups: RowGroup[] }>(() => {
    if (state.status !== "ready") return { rows: [], groups: [] };
    const tracks = state.results.tracks.map((track, trackIndex) => ({
      kind: "track" as const,
      track,
      trackIndex,
    }));
    const albums = state.results.albums.map((album) => ({ kind: "album" as const, album }));
    const artists = state.results.artists.map((artist) => ({ kind: "artist" as const, artist }));
    const rows: SearchRow[] = [
      ...tracks.map((row, index) => ({ ...row, index })),
      ...albums.map((row, index) => ({ ...row, index: tracks.length + index })),
      ...artists.map((row, index) => ({ ...row, index: tracks.length + albums.length + index })),
    ];
    const groups: RowGroup[] = [
      { key: "tracks", label: "Tracks", rows: rows.slice(0, tracks.length) },
      { key: "albums", label: "Albums", rows: rows.slice(tracks.length, tracks.length + albums.length) },
      { key: "artists", label: "Artists", rows: rows.slice(tracks.length + albums.length) },
    ];
    return { rows, groups: groups.filter((group) => group.rows.length > 0) };
  }, [state]);

  // A new query starts without a selection; a shrinking result set drops one that vanished.
  useEffect(() => {
    setActiveIndex(-1);
  }, [query]);
  useEffect(() => {
    setActiveIndex((current) => (current >= rows.length ? -1 : current));
  }, [rows.length]);

  const activate = useCallback(
    (index: number): void => {
      const row = rows[index];
      if (!row) return;
      if (row.kind === "track") {
        if (state.status === "ready") {
          void usePlayerStore.getState().playTracks(state.results.tracks, row.trackIndex, "search");
        }
      } else if (row.kind === "album") {
        navigate({ kind: "album", albumId: row.album.id });
      } else {
        navigate({ kind: "artist", artistId: row.artist.id });
      }
    },
    [navigate, rows, state],
  );

  const moveActive = useCallback(
    (next: number): void => {
      if (rows.length === 0) return;
      setActiveIndex(Math.max(0, Math.min(rows.length - 1, next)));
      listRef.current?.focus({ preventScroll: true });
    },
    [rows.length],
  );

  // Keep the active option inside the scroll viewport without moving the page itself.
  useEffect(() => {
    if (activeIndex < 0) return;
    document.getElementById(`search-result-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
      case "Home":
      case "End":
      case "Enter":
        break;
      default:
        return;
    }
    // The list owns these keys: without this the window shortcut layer would read ↑/↓ as volume.
    event.preventDefault();
    event.stopPropagation();

    if (event.key === "Enter") {
      if (activeIndex >= 0) activate(activeIndex);
      return;
    }
    if (event.key === "Home") moveActive(0);
    else if (event.key === "End") moveActive(rows.length - 1);
    else if (event.key === "ArrowDown") moveActive(activeIndex < 0 ? 0 : activeIndex + 1);
    else moveActive(activeIndex < 0 ? rows.length - 1 : activeIndex - 1);
  };

  // Typing stays in the search field; ↓/↑ move the selection into the list and hand it focus
  // (combobox behaviour), without stealing Home/End from text editing. Escape is left to the
  // existing global handler.
  useEffect(() => {
    if (rows.length === 0) return;
    const onInputKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.tagName.toLowerCase() !== "input") return;
      if (target.closest(".titlebar .search") === null) return;

      if (event.key === "Enter") {
        if (activeIndex < 0) return;
        event.preventDefault();
        event.stopPropagation();
        activate(activeIndex);
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      event.stopPropagation();
      const next =
        event.key === "ArrowDown"
          ? activeIndex < 0
            ? 0
            : activeIndex + 1
          : activeIndex < 0
            ? rows.length - 1
            : activeIndex - 1;
      moveActive(next);
    };
    window.addEventListener("keydown", onInputKeyDown);
    return () => window.removeEventListener("keydown", onInputKeyDown);
  }, [activate, activeIndex, moveActive, rows.length]);

  const hasResults =
    state.status === "ready" &&
    (state.results.tracks.length > 0 || state.results.albums.length > 0 || state.results.artists.length > 0);

  const selectedRow = activeIndex >= 0 ? rows[activeIndex] : undefined;

  return (
    <main className="stage">
      <div className="page-head">
        <div>
          <div className="eyebrow">Library</div>
          <h1 className="page-title">{query.trim() === "" ? "Search" : query.trim()}</h1>
          {state.status === "ready" && state.results.tracks.length + state.results.albums.length + state.results.artists.length > 0 ? (
            <div className="page-meta">
              {[
                state.results.tracks.length > 0 ? plural(state.results.tracks.length, "track") : null,
                state.results.albums.length > 0 ? plural(state.results.albums.length, "album") : null,
                state.results.artists.length > 0 ? plural(state.results.artists.length, "artist") : null,
              ]
                .filter((part): part is string => part !== null)
                .map((part, index) => (
                  <span key={part}>
                    {index > 0 ? <span className="sep">/ </span> : null}
                    {part}
                  </span>
                ))}
            </div>
          ) : null}
        </div>
      </div>

      {state.status === "idle" ? (
        <div className="stage-empty">
          <div className="es-title">Search your library</div>
          <p className="es-sub">
            Titles, artists and albums. Press <kbd className="kbd">⌘K</kbd> from anywhere to come
            back here.
          </p>
        </div>
      ) : state.status === "error" ? (
        <div className="stage-empty">
          <div className="es-title">Search failed</div>
          <p className="es-sub">{state.message}</p>
        </div>
      ) : state.status === "loading" ? (
        <div className="stage-empty" aria-busy="true">
          <div className="es-title">Searching</div>
        </div>
      ) : !hasResults ? (
        <div className="stage-empty">
          <div className="es-title">Nothing matches “{query.trim()}”</div>
          <p className="es-sub">Try a title, an artist, or an album name.</p>
        </div>
      ) : (
        <>
          <style>{SEARCH_NAV_CSS}</style>
          <div
            ref={listRef}
            className="search-results"
            role="listbox"
            aria-label="Search results"
            tabIndex={0}
            aria-activedescendant={selectedRow ? `search-result-${selectedRow.index}` : undefined}
            onKeyDown={onListKeyDown}
          >
            {groups.map((group) => (
              <section
                key={group.key}
                className="result-group"
                role="group"
                aria-labelledby={`search-group-${group.key}`}
              >
                <h2 className="result-heading" id={`search-group-${group.key}`}>
                  {group.label}
                </h2>
                <div className="result-list">
                  {group.rows.map((row) => (
                    <ResultRow
                      key={rowKey(row)}
                      row={row}
                      selected={row.index === activeIndex}
                      onActivate={() => {
                        setActiveIndex(row.index);
                        activate(row.index);
                      }}
                    />
                  ))}
                </div>
              </section>
            ))}
          </div>
        </>
      )}
    </main>
  );
}
