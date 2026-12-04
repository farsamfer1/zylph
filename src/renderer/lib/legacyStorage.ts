/**
 * One-time copy of the app's pre-rename localStorage keys.
 *
 * The Chromium profile moves with the old userData directory (see
 * `src/main/app/profileMigration.ts`), so the values survive the rename — but the keys
 * themselves were prefixed with the old name. This maps them to the current keys before any
 * store reads storage, so theme, library prefs, playback prefs and the restored session carry
 * over instead of silently resetting. Legacy names are intentionally kept here (and only
 * here) so they can be found.
 */

export const LEGACY_STORAGE_KEYS: ReadonlyArray<readonly [legacy: string, current: string]> = [
  ["timbre.appearance.v2", "zylph.appearance.v2"],
  ["timbre.library.v1", "zylph.library.v1"],
  ["timbre.playback.v1", "zylph.playback.v1"],
  ["timbre.session.v1", "zylph.session.v1"],
];

/** The slice of the Storage API the migration needs (injectable in tests). */
export type KeyValueStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Moves each legacy value to its current key when the current key has no value yet. */
export function migrateLegacyStorage(storage: KeyValueStorage): number {
  let moved = 0;
  for (const [legacy, current] of LEGACY_STORAGE_KEYS) {
    const value = storage.getItem(legacy);
    if (value === null) continue;
    if (storage.getItem(current) === null) {
      storage.setItem(current, value);
      moved += 1;
    }
    storage.removeItem(legacy);
  }
  return moved;
}
