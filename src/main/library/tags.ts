/**
 * Tag parsing and normalisation.
 *
 * Uses `music-metadata` via a cached dynamic import: the package is ESM-only and the main
 * bundle is CJS, so a static require would be wrong in the packaged app. Nothing here
 * imports electron, so the whole pipeline unit-tests in plain Node.
 */
import { basename, extname } from "node:path";
import type { IAudioMetadata } from "music-metadata";
import type { Codec } from "../../shared/types/common";
import { sortTitle } from "../db/fts";
import type { ScanSkipReason } from "../../shared/types/scan";

/** Extension allowlist; the map is also the codec hint. */
export const AUDIO_EXTENSIONS: Readonly<Record<string, Codec>> = {
  ".flac": "flac",
  ".mp3": "mp3",
  ".ogg": "ogg",
  ".oga": "ogg",
  ".opus": "opus",
  ".wav": "wav",
  ".wave": "wav",
  ".m4a": "m4a",
  ".m4b": "m4a",
  ".mp4": "m4a",
  ".aac": "aac",
};

export const AUDIO_EXTENSION_SET: ReadonlySet<string> = new Set(Object.keys(AUDIO_EXTENSIONS));

/** Hard caps so a hostile/broken file cannot balloon the DB or the UI. */
export const MAX_TAG_STRING = 4096;
export const MAX_ART_BYTES = 8 * 1024 * 1024;

export function codecFromPath(path: string): Codec {
  return AUDIO_EXTENSIONS[extname(path).toLowerCase()] ?? "other";
}

/** Maps music-metadata's container/codec strings onto the shared `Codec` union. */
export function codecFromMetadata(meta: IAudioMetadata, path: string): Codec {
  const container = `${meta.format.container ?? ""}`.toLowerCase();
  const codec = `${meta.format.codec ?? ""}`.toLowerCase();
  if (container.includes("flac") || codec.includes("flac")) return "flac";
  if (container.includes("ogg") || container.includes("vorbis")) return "ogg";
  if (codec.includes("opus") || container.includes("opus")) return "opus";
  if (container.includes("wave") || container.includes("riff")) return "wav";
  if (container.includes("mp4") || container.includes("m4a")) return "m4a";
  if (codec.includes("aac") || container.includes("aac")) return "aac";
  if (codec.includes("mpeg")) return "mp3";
  return codecFromPath(path);
}

export interface ParsedArt {
  bytes: Uint8Array;
  mime: string;
}

/** Normalised, DB-ready tags. Folding/sort keys are computed here, never in queries. */
export interface ParsedTags {
  title: string;
  titleSort: string;
  artistName: string;
  albumTitle: string;
  albumArtistName: string | null;
  trackNo: number | null;
  discNo: number | null;
  year: number | null;
  durationMs: number;
  codec: Codec;
  bitrateKbps: number | null;
  sampleRate: number | null;
  channels: number | null;
  bitDepth: number | null;
  isLossless: boolean;
  gainTrackDb: number | null;
  gainAlbumDb: number | null;
  picture: ParsedArt | null;
}

export class TagParseError extends Error {
  readonly reason: ScanSkipReason;

  constructor(reason: ScanSkipReason, message: string) {
    super(message);
    this.name = "TagParseError";
    this.reason = reason;
  }
}

/** Caps and trims a display string; collapses interior whitespace like the fold key does. */
export function capString(value: string | undefined | null): string {
  if (!value) return "";
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > MAX_TAG_STRING ? collapsed.slice(0, MAX_TAG_STRING) : collapsed;
}

function positiveInt(value: number | undefined | null): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function readGain(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const match = value.match(/-?\d+(?:[.,]\d+)?/);
    return match ? Number(match[0].replace(",", ".")) : null;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const db = record["dB"] ?? record["db"] ?? record["gain"];
    if (typeof db === "number") return Number.isFinite(db) ? db : null;
    if (typeof db === "string") return readGain(db);
  }
  return null;
}

function pickPicture(meta: IAudioMetadata): ParsedArt | null {
  const pictures = meta.common.picture;
  if (!pictures || pictures.length === 0) return null;
  let chosen = pictures[0];
  for (const picture of pictures) {
    // Prefer an explicit front cover when a file carries several images.
    if (picture.type === "Cover (front)") {
      chosen = picture;
      break;
    }
  }
  if (!chosen) return null;
  const bytes = chosen.data instanceof Uint8Array ? chosen.data : new Uint8Array(chosen.data);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ART_BYTES) return null;
  const mime = (chosen.format ?? "image/jpeg").split(";")[0]?.trim() ?? "image/jpeg";
  if (!mime.startsWith("image/")) return null;
  return { bytes, mime };
}

function titleFromPath(path: string): string {
  const name = basename(path);
  const extension = extname(name);
  return capString(extension ? name.slice(0, -extension.length) : name);
}

/**
 * Normalises a parsed metadata object into the DB row shape, applying fallbacks, string
 * caps and the duration/audio validation that decides whether a file is indexable.
 */
export function normalizeTags(meta: IAudioMetadata, path: string): ParsedTags {
  const durationSeconds = meta.format.duration;
  if (meta.format.hasAudio === false) throw new TagParseError("no-audio", "no audio stream");
  if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new TagParseError("zero-duration", "duration is unknown or zero");
  }
  const common = meta.common;
  const title = capString(common.title) || titleFromPath(path);
  if (title.length === 0) throw new TagParseError("corrupt", "no usable title");
  const artistName = capString(common.artist);
  const albumTitle = capString(common.album);
  const albumArtistName = capString(common.albumArtist) || null;
  const year =
    typeof common.year === "number" && common.year > 0 && common.year < 10000
      ? Math.trunc(common.year)
      : null;
  const bitrate = meta.format.bitrate;
  return {
    title,
    titleSort: sortTitle(title),
    artistName,
    albumTitle,
    albumArtistName,
    trackNo: positiveInt(common.trackNumber),
    discNo: positiveInt(common.discNumber),
    year,
    durationMs: Math.max(1, Math.round(durationSeconds * 1000)),
    codec: codecFromMetadata(meta, path),
    bitrateKbps:
      typeof bitrate === "number" && Number.isFinite(bitrate) && bitrate > 0
        ? Math.round(bitrate / 1000)
        : null,
    sampleRate: positiveInt(meta.format.sampleRate),
    channels: positiveInt(meta.format.numberOfChannels),
    bitDepth: positiveInt(meta.format.bitsPerSample),
    isLossless: meta.format.lossless ?? ["flac", "wav"].includes(extname(path).slice(1).toLowerCase()),
    gainTrackDb: readGain(common.replayGainTrackGain),
    gainAlbumDb: readGain(common.replayGainAlbumGain),
    picture: pickPicture(meta),
  };
}

let musicMetadataModule: typeof import("music-metadata") | null = null;

async function loadMusicMetadata(): Promise<typeof import("music-metadata")> {
  if (musicMetadataModule) return musicMetadataModule;
  musicMetadataModule = await import("music-metadata");
  return musicMetadataModule;
}

/**
 * Reads tags for one file. Any decoder error becomes a counted `TagParseError`; the scan
 * never aborts on a single bad file.
 */
export async function parseTrackTags(path: string): Promise<ParsedTags> {
  let metadata: IAudioMetadata;
  try {
    const { parseFile } = await loadMusicMetadata();
    metadata = await parseFile(path, { duration: true, skipCovers: false });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "EISDIR") {
      throw new TagParseError("unreadable", `cannot read file: ${code}`);
    }
    throw new TagParseError("corrupt", (error as Error).message || "tag parse failed");
  }
  return normalizeTags(metadata, path);
}
