/**
 * Library layer barrel (electron-free): walker, tag normalisation, art cache, scan pipeline,
 * scanner and the app-facing `LibraryService`.
 *
 * `nodeWorkerHost.ts` is intentionally not re-exported: it uses the electron-vite
 * `?nodeWorker` suffix and is only imported by the app's IPC wiring.
 */
export * from "./walk";
export * from "./tags";
export * from "./artSink";
export * from "./scanWorker";
export * from "./scanner";
export * from "./service";
