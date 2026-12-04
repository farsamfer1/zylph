/**
 * One media-element deck.
 *
 *   idle --load()--> loading --canplaythrough--> ready --play()--> playing
 *   playing --pause()--> paused --play()--> playing
 *   playing --crossfade started--> fading --fade complete--> stopped --unload()--> idle
 *   playing/fading --ended--> ended      any --error--> error --load()--> loading
 *
 * A deck owns exactly one `<audio crossOrigin="anonymous">` element (so the
 * `MediaElementAudioSourceNode` is never tainted) and its state machine. It never touches
 * the graph: the backend connects the element's source node to the deck's gain param.
 *
 * The element is injected (`createElement`) so the state machine is unit-testable with a
 * `FakeMediaElement` in Vitest's Node environment; `connect` lets the backend build the
 * media-element source without the deck importing Web Audio.
 */
import { backendError, describeError, type PlaybackBackendError } from "../errors";
import type { BackendErrorCode, BackendTrack, DeckSlot } from "../types";

export type DeckState =
  | "idle"
  | "loading"
  | "ready"
  | "playing"
  | "paused"
  | "fading"
  | "stopped"
  | "ended"
  | "error";

/** The slice of HTMLMediaElement the deck uses; lets tests pass a plain EventTarget. */
export interface MediaElementLike extends EventTarget {
  src: string;
  crossOrigin: string | null;
  preload: string;
  currentTime: number;
  readonly duration: number;
  readonly readyState: number;
  readonly error: { readonly code: number; readonly message: string } | null;
  load(): void;
  play(): Promise<void>;
  pause(): void;
}

export type MediaErrorLike = { code: number; message: string };

export interface DeckCallbacks {
  onEnded: (slot: DeckSlot) => void;
  onError: (slot: DeckSlot, code: BackendErrorCode, message: string) => void;
}

export interface DeckDeps {
  createElement: () => HTMLAudioElement;
  /** Called once in the constructor: build `MediaElementAudioSourceNode -> deck gain`. */
  connect: (element: HTMLAudioElement) => void;
  callbacks: DeckCallbacks;
  /** Default 15 s; a load that never reaches HAVE_FUTURE_DATA is a failed load. */
  loadTimeoutMs?: number;
}

export const DECK_LOAD_TIMEOUT_MS = 15_000;

/** HTMLMediaElement.readyState >= HAVE_FUTURE_DATA. */
export const HAVE_FUTURE_DATA = 3;

export class WebAudioDeck {
  readonly slot: DeckSlot;
  readonly element: HTMLAudioElement;

  private stateValue: DeckState = "idle";
  private trackValue: BackendTrack | null = null;
  private errorValue: MediaErrorLike | null = null;
  private loadWaiter: Deferred & { timer: ReturnType<typeof setTimeout> } | null = null;
  private playWaiter: Deferred | null = null;
  /** Set around `unload()`/`load()` so the element's own error/ended events are not reported. */
  private mutingEvents = 0;

  private readonly onCanPlayThrough = (): void => {
    if (this.stateValue !== "loading") return;
    this.stateValue = "ready";
    this.settleLoad();
  };

  private readonly onPlaying = (): void => {
    if (this.stateValue === "playing") return;
    if (this.stateValue === "loading" || this.stateValue === "ready" || this.stateValue === "paused") {
      this.stateValue = "playing";
    }
    this.settlePlay();
  };

  private readonly onPaused = (): void => {
    if (this.stateValue === "playing" || this.stateValue === "fading") this.stateValue = "paused";
  };

  private readonly onEnded = (): void => {
    if (this.mutingEvents > 0) return;
    if (this.stateValue !== "playing" && this.stateValue !== "fading") return;
    this.stateValue = "ended";
    this.callbacks.onEnded(this.slot);
  };

  private readonly onElementError = (): void => {
    if (this.mutingEvents > 0) return;
    this.errorValue = this.element.error;
    this.stateValue = "error";
    const mapped = mapMediaError(this.errorValue);
    // A load that is pending reports through its own rejection; only mid-playback errors
    // are pushed to the engine, so a single element failure is never counted twice.
    const hadPendingLoad = this.loadWaiter !== null;
    this.rejectLoad(backendError(mapped.code, mapped.message));
    this.rejectPlay(backendError(mapped.code, mapped.message));
    if (!hadPendingLoad) this.callbacks.onError(this.slot, mapped.code, mapped.message);
  };

  private readonly callbacks: DeckCallbacks;

  constructor(slot: DeckSlot, deps: DeckDeps) {
    this.slot = slot;
    this.callbacks = deps.callbacks;
    this.loadTimeoutMs = deps.loadTimeoutMs ?? DECK_LOAD_TIMEOUT_MS;
    this.element = deps.createElement();
    this.element.crossOrigin = "anonymous";
    this.element.preload = "auto";
    deps.connect(this.element);
    this.attach();
  }

  private readonly loadTimeoutMs: number;

  get state(): DeckState {
    return this.stateValue;
  }

  /** The track the element currently holds (may be loading, ready, playing or ended). */
  get track(): BackendTrack | null {
    return this.trackValue;
  }

  get lastError(): MediaErrorLike | null {
    return this.errorValue;
  }

  /**
   * Idempotent: loading the same track that is already ready/playing is a no-op, and a
   * concurrent load for the same track shares the pending promise.
   */
  load(track: BackendTrack): Promise<void> {
    if (this.trackValue?.trackId === track.trackId) {
      if (this.stateValue === "ready" || this.stateValue === "playing") return Promise.resolve();
      if (this.loadWaiter !== null) return this.loadWaiter.promise;
      if (this.stateValue === "paused" || this.stateValue === "ended") {
        // Same file already buffered: a seek to 0 is enough to replay it.
        this.seek(0);
        this.stateValue = "ready";
        return Promise.resolve();
      }
    }

    this.settleLoadWithError(backendError("LOAD_FAILED", "load superseded"));
    this.stateValue = "loading";
    this.trackValue = track;
    this.errorValue = null;
    this.element.src = track.url;
    try {
      this.element.load();
    } catch (error) {
      this.stateValue = "error";
      return Promise.reject(backendError("LOAD_FAILED", describeError(error)));
    }
    const deferred = createDeferred();
    this.loadWaiter = {
      ...deferred,
      timer: setTimeout(() => {
        this.rejectLoad(backendError("LOAD_FAILED", "timed out waiting for canplaythrough"));
      }, this.loadTimeoutMs),
    };
    queueMicrotask(() => {
      // The element may already satisfy the contract (e.g. a cached fixture).
      if (this.stateValue === "loading" && this.element.readyState >= HAVE_FUTURE_DATA) {
        this.stateValue = "ready";
        this.settleLoad();
      }
    });
    return deferred.promise;
  }

  play(): Promise<void> {
    if (this.stateValue === "playing") return Promise.resolve();
    if (this.stateValue === "idle" || this.stateValue === "error" || this.trackValue === null) {
      return Promise.reject(backendError("LOAD_FAILED", "deck has no loaded track"));
    }
    const deferred = createDeferred();
    this.playWaiter = deferred;
    void this.element.play().then(
      () => {
        if (this.stateValue !== "error") this.stateValue = "playing";
        this.settlePlay();
      },
      (error: unknown) => {
        const mapped = mapPlayError(error);
        this.stateValue = "error";
        this.rejectPlay(backendError(mapped.code, mapped.message));
      },
    );
    return deferred.promise;
  }

  pause(): void {
    if (this.stateValue === "idle" || this.stateValue === "error") return;
    this.element.pause();
    if (this.stateValue === "playing" || this.stateValue === "fading" || this.stateValue === "ready") {
      this.stateValue = "paused";
    }
    this.rejectPlay(backendError("LOAD_FAILED", "paused before playing"));
  }

  seek(positionMs: number): void {
    const duration = this.duration();
    const clamped = Math.max(0, Math.min(Number.isFinite(positionMs) ? positionMs : 0, duration));
    try {
      this.element.currentTime = clamped / 1000;
      this.errorValue = null;
      if (this.stateValue === "ended") this.stateValue = "paused";
    } catch {
      // Element not seekable yet (still loading); the next play starts from 0.
    }
  }

  position(): number {
    const seconds = this.element.currentTime;
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
  }

  duration(): number {
    const seconds = this.element.duration;
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
  }

  /** Element's currentTime in seconds for direct assertions. */
  get currentTimeSeconds(): number {
    return this.element.currentTime;
  }

  /** Marks the deck as mid-crossfade (state machine only; the backend owns the envelope). */
  markFading(): void {
    if (this.stateValue === "playing") this.stateValue = "fading";
  }

  /** Clears src, resets position and returns to idle (§5.2 invariant). */
  unload(): void {
    this.mutingEvents += 1;
    this.rejectLoad(backendError("LOAD_FAILED", "deck unloaded"));
    this.rejectPlay(backendError("LOAD_FAILED", "deck unloaded"));
    try {
      this.element.pause();
      this.element.src = "";
      this.element.load();
    } catch {
      // A destroyed element cannot be reset; state is what the engine relies on.
    }
    this.trackValue = null;
    this.errorValue = null;
    this.stateValue = "idle";
    queueMicrotask(() => {
      this.mutingEvents = Math.max(0, this.mutingEvents - 1);
    });
  }

  dispose(): void {
    this.detach();
    this.unload();
  }

  private attach(): void {
    const element = this.element as unknown as MediaElementLike;
    element.addEventListener("canplaythrough", this.onCanPlayThrough);
    element.addEventListener("playing", this.onPlaying);
    element.addEventListener("pause", this.onPaused);
    element.addEventListener("ended", this.onEnded);
    element.addEventListener("error", this.onElementError);
  }

  private detach(): void {
    const element = this.element as unknown as MediaElementLike;
    element.removeEventListener("canplaythrough", this.onCanPlayThrough);
    element.removeEventListener("playing", this.onPlaying);
    element.removeEventListener("pause", this.onPaused);
    element.removeEventListener("ended", this.onEnded);
    element.removeEventListener("error", this.onElementError);
  }

  private settleLoad(): void {
    if (this.loadWaiter === null) return;
    clearTimeout(this.loadWaiter.timer);
    const waiter = this.loadWaiter;
    this.loadWaiter = null;
    waiter.resolve();
  }

  private rejectLoad(error: Error): void {
    if (this.loadWaiter === null) return;
    clearTimeout(this.loadWaiter.timer);
    const waiter = this.loadWaiter;
    this.loadWaiter = null;
    waiter.reject(error);
  }

  private settlePlay(): void {
    if (this.playWaiter === null) return;
    const waiter = this.playWaiter;
    this.playWaiter = null;
    waiter.resolve();
  }

  private rejectPlay(error: Error): void {
    if (this.playWaiter === null) return;
    const waiter = this.playWaiter;
    this.playWaiter = null;
    waiter.reject(error);
  }

  private settleLoadWithError(error: PlaybackBackendError): void {
    this.rejectLoad(error);
  }
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

function createDeferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  return { promise, resolve, reject };
}

/** Maps HTMLMediaElement.error to the backend contract codes (§5.10/§5.9). */
export function mapMediaError(error: MediaErrorLike | null): { code: BackendErrorCode; message: string } {
  const code = error?.code ?? 2;
  switch (code) {
    case 3:
      return { code: "DECODE_FAILED", message: "media decode failed" };
    case 4:
      return { code: "DECODE_FAILED", message: "media source not supported" };
    case 1:
      return { code: "LOAD_FAILED", message: "media load aborted" };
    case 2:
    default:
      return { code: "LOAD_FAILED", message: "media network error" };
  }
}

function mapPlayError(error: unknown): { code: BackendErrorCode; message: string } {
  const name = error instanceof Error ? error.name : "Error";
  if (name === "NotAllowedError") return { code: "LOAD_FAILED", message: "play not allowed by the OS" };
  if (name === "NotSupportedError") return { code: "DECODE_FAILED", message: "media source not supported" };
  if (name === "AbortError") return { code: "LOAD_FAILED", message: "play interrupted" };
  return { code: "LOAD_FAILED", message: describeError(error) };
}
