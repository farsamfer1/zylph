/**
 * Deck state machine with a `FakeMediaElement`.
 * Event order is what Electron's `<audio>` actually emits; the deck must never report a
 * stale `ended`/`error` after `unload()`, and a pending `load()` must reject exactly once.
 */
import { describe, expect, it } from "vitest";
import type { BackendTrack, DeckSlot } from "../../../src/renderer/audio/types";
import {
  HAVE_FUTURE_DATA,
  WebAudioDeck,
  mapMediaError,
  type DeckCallbacks,
} from "../../../src/renderer/audio/webaudio/deck";

class FakeMediaElement extends EventTarget {
  src = "";
  crossOrigin: string | null = null;
  preload = "";
  currentTime = 0;
  error: { code: number; message: string } | null = null;
  loadCalls = 0;
  playCalls = 0;
  pauseCalls = 0;
  playError: Error | null = null;
  private durationSeconds = 30;
  readyStateValue = 0;

  get duration(): number {
    return this.durationSeconds;
  }

  get readyState(): number {
    return this.readyStateValue;
  }

  load(): void {
    this.loadCalls += 1;
  }

  play(): Promise<void> {
    this.playCalls += 1;
    if (this.playError !== null) return Promise.reject(this.playError);
    queueMicrotask(() => this.dispatchEvent(new Event("playing")));
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCalls += 1;
    this.dispatchEvent(new Event("pause"));
  }

  setDuration(seconds: number): void {
    this.durationSeconds = seconds;
  }

  fireCanPlayThrough(): void {
    this.readyStateValue = HAVE_FUTURE_DATA;
    this.dispatchEvent(new Event("canplaythrough"));
  }

  fireEnded(): void {
    this.dispatchEvent(new Event("ended"));
  }

  fireError(code: number): void {
    this.error = { code, message: `fake media error ${code}` };
    this.dispatchEvent(new Event("error"));
  }
}

const TRACK: BackendTrack = {
  trackId: 1,
  url: "zylph-media://track/1",
  durationMs: 30_000,
  gainTrackDb: -3,
  gainAlbumDb: null,
  codec: "wav",
};

interface DeckFixture {
  deck: WebAudioDeck;
  element: FakeMediaElement;
  ended: DeckSlot[];
  errors: Array<{ slot: DeckSlot; code: string; message: string }>;
}

function createDeck(loadTimeoutMs?: number): DeckFixture {
  const element = new FakeMediaElement();
  const ended: DeckSlot[] = [];
  const errors: Array<{ slot: DeckSlot; code: string; message: string }> = [];
  const callbacks: DeckCallbacks = {
    onEnded: (slot) => ended.push(slot),
    onError: (slot, code, message) => errors.push({ slot, code, message }),
  };
  const deck = new WebAudioDeck("A", {
    createElement: () => element as unknown as HTMLAudioElement,
    connect: () => {},
    callbacks,
    loadTimeoutMs,
  });
  return { deck, element, ended, errors };
}

describe("deck loading", () => {
  it("sets the media URL, enters loading and becomes ready on canplaythrough", async () => {
    const { deck, element } = createDeck();
    const loading = deck.load(TRACK);
    expect(deck.state).toBe("loading");
    expect(element.src).toBe(TRACK.url);
    expect(element.crossOrigin).toBe("anonymous"); // required for a non-tainted source node
    expect(element.loadCalls).toBe(1);
    element.fireCanPlayThrough();
    await loading;
    expect(deck.state).toBe("ready");
    expect(deck.track?.trackId).toBe(1);
  });

  it("is idempotent for the same track and resolves immediately when already buffered", async () => {
    const { deck, element } = createDeck();
    const loading = deck.load(TRACK);
    element.fireCanPlayThrough();
    await loading;
    await expect(deck.load(TRACK)).resolves.toBeUndefined();
    expect(element.loadCalls).toBe(1);
    expect(deck.state).toBe("ready");
  });

  it("rejects with DECODE_FAILED when the element rejects the source", async () => {
    const { deck, element, errors } = createDeck();
    const loading = deck.load(TRACK);
    element.fireError(4); // MEDIA_ERR_SRC_NOT_SUPPORTED
    await expect(loading).rejects.toThrow(/^DECODE_FAILED:/);
    expect(deck.state).toBe("error");
    // A pending load reports through its rejection, not a second engine callback.
    expect(errors).toHaveLength(0);
  });

  it("rejects a load that never reaches HAVE_FUTURE_DATA", async () => {
    const { deck } = createDeck(10);
    await expect(deck.load(TRACK)).rejects.toThrow(/^LOAD_FAILED: timed out/);
  });
});

describe("deck transport", () => {
  it("plays, pauses, seeks (ms -> s, clamped) and reports element truth", async () => {
    const { deck, element } = createDeck();
    const loading = deck.load(TRACK);
    element.fireCanPlayThrough();
    await loading;

    await deck.play();
    expect(deck.state).toBe("playing");
    element.currentTime = 4.5;
    expect(deck.position()).toBe(4_500);
    expect(deck.duration()).toBe(30_000);

    deck.seek(12_345);
    expect(element.currentTime).toBe(12.345);
    deck.seek(-50);
    expect(element.currentTime).toBe(0);
    deck.seek(99_000);
    expect(element.currentTime).toBe(30);

    deck.pause();
    expect(deck.state).toBe("paused");
    expect(element.pauseCalls).toBeGreaterThan(0);
  });

  it("reports ended once and ignores events while unloading", async () => {
    const { deck, element, ended } = createDeck();
    const loading = deck.load(TRACK);
    element.fireCanPlayThrough();
    await loading;
    await deck.play();
    element.fireEnded();
    expect(ended).toEqual(["A"]);
    expect(deck.state).toBe("ended");

    const second = createDeck();
    const secondLoad = second.deck.load(TRACK);
    second.element.fireCanPlayThrough();
    await secondLoad;
    await second.deck.play();
    second.deck.unload();
    expect(second.deck.state).toBe("idle");
    expect(second.element.src).toBe("");
    second.element.fireEnded();
    second.element.fireError(2);
    expect(second.ended).toEqual([]);
    expect(second.errors).toEqual([]);
  });

  it("pushes a mid-playback element error to the engine exactly once", async () => {
    const { deck, element, errors } = createDeck();
    const loading = deck.load(TRACK);
    element.fireCanPlayThrough();
    await loading;
    await deck.play();
    element.fireError(3);
    expect(errors).toEqual([{ slot: "A", code: "DECODE_FAILED", message: "media decode failed" }]);
    expect(deck.state).toBe("error");
  });
});

describe("media error mapping", () => {
  it("maps every HTMLMediaElement error code to a backend code", () => {
    expect(mapMediaError(null).code).toBe("LOAD_FAILED");
    expect(mapMediaError({ code: 1, message: "" }).code).toBe("LOAD_FAILED");
    expect(mapMediaError({ code: 2, message: "" }).code).toBe("LOAD_FAILED");
    expect(mapMediaError({ code: 3, message: "" }).code).toBe("DECODE_FAILED");
    expect(mapMediaError({ code: 4, message: "" }).code).toBe("DECODE_FAILED");
  });
});
