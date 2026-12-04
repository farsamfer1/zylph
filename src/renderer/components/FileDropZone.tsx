import { useEffect, useState } from "react";
import { ipc } from "../ipc/client";
import { droppedFilePaths } from "../lib/dropFiles";
import { useLibrary } from "../stores/libraryStore";

/**
 * Drop-to-add: dropping folders or audio files on the window adds them as scan
 * roots and starts a scan. Zylph only reads the files; the callout says so.
 *
 * Drag events are counted (enter/leave fire per element), Files drags are distinguished from
 * the app's own row→playlist drags, and the whole gesture is a no-op when the preload bridge
 * cannot resolve paths.
 */
export function FileDropZone() {
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // The callout is a status, never a blocker: it dismisses itself and lets clicks through.
  useEffect(() => {
    if (notice === null || busy) return undefined;
    const timer = window.setTimeout(() => setNotice(null), 4_500);
    return () => window.clearTimeout(timer);
  }, [notice, busy]);

  useEffect(() => {
    let depth = 0;
    const hasFiles = (event: DragEvent): boolean =>
      Array.from(event.dataTransfer?.types ?? []).includes("Files");

    const onDragEnter = (event: DragEvent): void => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth += 1;
      setNotice(null);
      setActive(true);
    };
    const onDragOver = (event: DragEvent): void => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (event: DragEvent): void => {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setActive(false);
    };
    const onDrop = (event: DragEvent): void => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setActive(false);
      const files = Array.from(event.dataTransfer?.files ?? []);
      const paths = droppedFilePaths(files, (file) => window.zylph.files.pathForFile(file));
      if (paths.length === 0) return;
      setBusy(true);
      void (async () => {
        try {
          for (const path of paths) {
            await ipc.roots.add(path);
          }
          const roots = await ipc.roots.list();
          useLibrary.setState({ roots });
          await ipc.scan.start({ full: true });
          setNotice(
            `Added ${paths.length === 1 ? "1 item" : `${paths.length} items`}. Scanning now.`,
          );
        } catch (error) {
          setNotice(error instanceof Error ? error.message : "Couldn't add those items.");
        } finally {
          setBusy(false);
        }
      })();
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  if (!active && notice === null) return null;
  return (
    <div className="drag-overlay" aria-hidden={!active}>
      <div className="drag-callout">
        <b>{busy ? "Adding to your library" : "Drop to add to your library"}</b>
        <span>
          {notice ??
            "Folders and audio files are indexed where they live. Nothing is copied, moved or changed."}
        </span>
      </div>
    </div>
  );
}
