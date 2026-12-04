/// <reference types="vite/client" />

import type { ZylphApi } from "../shared/ipc";

declare global {
  interface Window {
    /** Exposed by src/preload/index.ts through contextBridge. */
    zylph: ZylphApi;
  }
}

export {};
