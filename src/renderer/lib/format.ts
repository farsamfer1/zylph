/** Formatting shared by every library surface, so numbers look the same everywhere. */

export const count = (value: number): string => value.toLocaleString("en-US");

/** "1 album" / "12 albums" — never "1 albums". */
export const plural = (value: number, singular: string, pluralForm?: string): string =>
  `${count(value)} ${value === 1 ? singular : (pluralForm ?? `${singular}s`)}`;

/** Timecode for a track: "4:38". Hours only appear if a track is absurdly long. */
export const formatDuration = (durationMs: number): string => {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "0:00";
  const total = Math.floor(durationMs / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${minutes}:${String(seconds).padStart(2, "0")}`;
};

/** Total library span: "3 d 14 h" / "42 min". One unit of precision. */
export const formatSpan = (durationMs: number): string => {
  const hours = durationMs / 3_600_000;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    return `${days} d ${Math.round(hours % 24)} h`;
  }
  if (hours >= 1) return `${Math.round(hours)} h ${Math.round((hours % 1) * 60)} min`;
  return `${Math.max(1, Math.round(durationMs / 60_000))} min`;
};

/** Playback timecode from a position in ms: "1:42". */
export const formatTime = formatDuration;

/** File/index size: "48 KB", "1.4 MB". One decimal only below 100 so the column stays calm. */
export const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
};
