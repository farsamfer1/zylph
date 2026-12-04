import type { MediaHost } from "../../shared/media";
import type { LibraryService } from "../library/service";
import type { MediaResolver } from "../protocol/resolverTypes";

/**
 * DB-backed `zylph-media://` source.
 *
 * The renderer never names a path: it asks for `track/<rowId>` or `art/<rowId>` and this
 * resolver turns the row into the file the index already knows about. Replaces the M2 dev
 * resolver, which is why the handler and the renderer did not change at all.
 */
export function createLibraryMediaResolver(service: LibraryService): MediaResolver {
  return (host: MediaHost, id: string) => {
    const rowId = Number(id);
    if (!Number.isInteger(rowId) || rowId <= 0) return null;
    return host === "track" ? service.trackFilePath(rowId) : service.artFilePath(rowId);
  };
}
