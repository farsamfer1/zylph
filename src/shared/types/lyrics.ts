/**
 * Lyrics surface: one sidecar `<track>.lrc` per track, parsed in the main process so the
 * renderer never touches a filesystem path.
 */

/** One timed line. Lines are ordered by time; metadata tags (`[ar:…]`) are not lines. */
export interface LyricLine {
  timeMs: number;
  text: string;
}

export interface LyricsResult {
  /** Always `"lrc"`: the only source in v1 (embedded USLT tags are a future addition). */
  source: "lrc";
  /** Sidecar file name only (`Song.lrc`); the renderer never receives the directory. */
  fileName: string;
  lines: LyricLine[];
}
