/**
 * electron-vite `?nodeWorker` glue: bundles `scanWorker.ts` as a separate CJS chunk and
 * returns a `worker_threads` Worker factory. This is the ONLY module in the data layer that
 * uses the electron-vite asset suffix, so it is imported by the app's IPC wiring and never by
 * unit tests (tests drive the pipeline in-process, see `scanWorker.ts`).
 */
import createNodeWorker from "./scanWorker?nodeWorker";
import type { ScanWorkerData } from "./scanWorker";
import type { ScanWorkerFactory, ScanWorkerLike } from "./scanner";

/** Worker factory for the packaged/dev app. Pass it to `new Scanner({ workerFactory })`. */
export const createScanWorker: ScanWorkerFactory = (data: ScanWorkerData): ScanWorkerLike =>
  createNodeWorker({ workerData: data }) as unknown as ScanWorkerLike;
