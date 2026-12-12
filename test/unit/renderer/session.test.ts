import { describe, expect, it } from "vitest";
import { sessionQueueWindow } from "../../../src/renderer/session/session";
import type { QueueItem } from "../../../src/renderer/audio/types";

/** The saved queue slice must keep items/order/cursor describing the same queue. */

function queueItem(trackId: number): QueueItem {
  return {
    trackId,
    title: `Track ${trackId}`,
    artistName: "Artist",
    albumTitle: "Album",
    durationMs: 10_000,
    artId: null,
    gainTrackDb: null,
    gainAlbumDb: null,
    codec: "wav",
    missing: false,
  };
}

describe("sessionQueueWindow", () => {
  it("leaves queues at or under the cap untouched", () => {
    const items = [queueItem(1), queueItem(2)];
    const saved = sessionQueueWindow({ items, order: [1, 0], cursor: 1 });
    expect(saved.items).toEqual(items);
    expect(saved.order).toEqual([1, 0]);
    expect(saved.cursor).toBe(1);
  });

  it("keeps order and cursor consistent with the saved items for >500 queues", () => {
    const items = Array.from({ length: 600 }, (_, index) => queueItem(index + 1));
    const saved = sessionQueueWindow({ items, order: items.map((_, index) => index), cursor: 550 });
    expect(saved.items).toHaveLength(500);
    expect(saved.order).toHaveLength(saved.items.length);
    // The cursor track (track 551) survives the truncation instead of pointing past the slice.
    expect(saved.items[saved.order[saved.cursor] as number]?.trackId).toBe(551);
  });

  it("preserves the cursor track in a shuffled oversized queue", () => {
    const items = Array.from({ length: 600 }, (_, index) => queueItem(index + 1));
    const order = items.map((_, index) => index).reverse();
    const cursorTrack = items[order[10] as number] as QueueItem;
    const saved = sessionQueueWindow({ items, order, cursor: 10 });
    expect(saved.order).toHaveLength(saved.items.length);
    expect(saved.items[saved.order[saved.cursor] as number]?.trackId).toBe(cursorTrack.trackId);
  });
});
