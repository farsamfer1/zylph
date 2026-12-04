/**
 * Relinking a moved library: point missing index rows at files in a new folder without
 * re-importing them (playlists, play history and Loved entries keep their rows).
 */

export interface RelinkResult {
  /** False when the user cancelled the folder picker. */
  canceled: boolean;
  /** Missing rows that now point at a file in the chosen folder. */
  relinked: number;
  /** Missing rows still unmatched after the pass. */
  stillMissing: number;
  /** Regular files the walker visited while looking for matches. */
  scannedFiles: number;
}

export interface RelinkOutcome {
  /** True when the chosen folder became a new scan root; the UI mentions it. */
  addedRoot: boolean;
  result: RelinkResult;
}
