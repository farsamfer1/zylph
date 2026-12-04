/**
 * Typed backend errors.
 *
 * The contract says a backend rejects with a `BackendErrorCode` prefix. Both shapes are
 * accepted: the Web Audio backend throws `PlaybackBackendError`, and a future backend (or a
 * test fake) may simply reject with `new Error("DECODE_FAILED: ...")`. The engine only ever
 * looks at `code`, never at a message it might show to a user.
 */
import type { BackendErrorCode, PlayerErrorCode } from "./types";

export const BACKEND_ERROR_CODES: readonly BackendErrorCode[] = [
  "LOAD_FAILED",
  "DECODE_FAILED",
  "FILE_MISSING",
  "DEVICE_LOST",
  "CONTEXT_SUSPENDED",
];

export class PlaybackBackendError extends Error {
  override readonly name = "PlaybackBackendError";
  readonly code: BackendErrorCode;

  constructor(code: BackendErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export function backendError(code: BackendErrorCode, message: string): PlaybackBackendError {
  return new PlaybackBackendError(code, message);
}

export function isBackendErrorCode(value: unknown): value is BackendErrorCode {
  return typeof value === "string" && (BACKEND_ERROR_CODES as readonly string[]).includes(value);
}

/** Never throws, never returns a path: the message is only for logs and a toast. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Extracts the contract code from a rejection; anything unrecognised is `LOAD_FAILED`. */
export function parseBackendErrorCode(error: unknown): BackendErrorCode {
  if (error instanceof PlaybackBackendError) return error.code;
  if (error instanceof Error) {
    const prefix = /^([A-Z_]+):/.exec(error.message);
    const candidate = prefix?.[1];
    if (isBackendErrorCode(candidate)) return candidate;
  }
  return "LOAD_FAILED";
}

/** BackendErrorCode -> PlayerErrorCode: they are the same union plus `UNKNOWN` (§6.3). */
export function toPlayerErrorCode(code: BackendErrorCode): PlayerErrorCode {
  return code;
}
