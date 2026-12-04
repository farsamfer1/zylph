import { describe, expect, it } from "vitest";
import {
  LEGACY_STORAGE_KEYS,
  migrateLegacyStorage,
  type KeyValueStorage,
} from "../../../src/renderer/lib/legacyStorage";

/**
 * Theme, library prefs, playback prefs and the restorable session lived under the old name's
 * keys. The Chromium profile survives the rename, so the values are carried over to the new
 * keys before any store reads storage — and a value that already exists wins.
 */

function storageOf(initial: Record<string, string>): KeyValueStorage & { dump(): Record<string, string> } {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
    dump: () => Object.fromEntries(values),
  };
}

describe("legacy storage migration", () => {
  it("copies every legacy key to its current name and removes the legacy key", () => {
    const storage = storageOf({
      "timbre.appearance.v2": '{"theme":"paper"}',
      "timbre.library.v1": '{"defaultSort":{"field":"title"}}',
      "timbre.playback.v1": '{"seekStepMs":5000}',
      "timbre.session.v1": '{"view":{"kind":"tracks"}}',
    });

    expect(migrateLegacyStorage(storage)).toBe(4);

    expect(storage.dump()).toEqual({
      "zylph.appearance.v2": '{"theme":"paper"}',
      "zylph.library.v1": '{"defaultSort":{"field":"title"}}',
      "zylph.playback.v1": '{"seekStepMs":5000}',
      "zylph.session.v1": '{"view":{"kind":"tracks"}}',
    });
  });

  it("keeps an existing current value instead of overwriting it", () => {
    const storage = storageOf({
      "timbre.appearance.v2": '{"theme":"paper"}',
      "zylph.appearance.v2": '{"theme":"oled"}',
    });

    expect(migrateLegacyStorage(storage)).toBe(0);
    expect(storage.dump()).toEqual({ "zylph.appearance.v2": '{"theme":"oled"}' });
  });

  it("does not touch unrelated keys and is idempotent", () => {
    const storage = storageOf({ "unrelated.key": "value", "timbre.session.v1": "{}" });
    migrateLegacyStorage(storage);
    const once = storage.dump();
    migrateLegacyStorage(storage);
    expect(storage.dump()).toEqual(once);
    expect(storage.dump()["unrelated.key"]).toBe("value");
  });

  it("names every store's old key exactly once", () => {
    const legacy = LEGACY_STORAGE_KEYS.map(([key]) => key);
    expect(new Set(legacy).size).toBe(legacy.length);
    for (const key of legacy) expect(key.startsWith("timbre.")).toBe(true);
  });
});
