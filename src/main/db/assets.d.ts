/**
 * Ambient module declarations for the Vite-style asset import suffixes used by the main
 * process build (electron-vite). Kept local to `src/main` so the node tsconfig typechecks
 * `import schemaSql from "./schema.sql?raw"` without a bundler-generated client.d.ts.
 */

declare module "*?raw" {
  const source: string;
  export default source;
}

declare module "*?nodeWorker" {
  import type { Worker, WorkerOptions } from "node:worker_threads";
  /** electron-vite `?nodeWorker` import: returns a factory for a worker bundle of this module. */
  export default function createWorker(options?: WorkerOptions): Worker;
}
