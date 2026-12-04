/**
 * Resolve dropped files to real filesystem paths.
 *
 * Electron only exposes a dropped file's path through the preload (`webUtils`), so the
 * resolver is injected. Items that cannot be placed on disk (unreadable aliases, synthetic
 * File objects) are skipped; the caller decides what to do with an empty result.
 */
export function droppedFilePaths(
  files: readonly File[],
  resolve: (file: File) => string | null | undefined,
): string[] {
  const paths: string[] = [];
  for (const file of files) {
    let path: string | null | undefined;
    try {
      path = resolve(file);
    } catch {
      path = null;
    }
    if (typeof path === "string" && path.length > 0) paths.push(path);
  }
  return paths;
}
