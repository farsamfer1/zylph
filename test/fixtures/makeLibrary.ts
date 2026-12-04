/**
 * Deterministic audio fixture generator.
 *
 * Produces real RIFF/WAVE files with embedded ID3v2.3 tags (title/artist/album/album artist/
 * track/disc/year, ReplayGain TXXX frames) and optional embedded art (`id3 ` chunk). No
 * encoder dependency, no committed binaries: every byte is generated here. ASCII tracks also
 * carry a RIFF `LIST/INFO` block so the fixtures match the architecture's description; the
 * ID3 chunk is what carries unicode/RTL text, album artist, ReplayGain and APIC.
 *
 * The generator never touches real music: it only writes into the caller's temp root.
 */
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";

/** A valid 2x2 JPEG (160 bytes) used for embedded artwork. */
export const TINY_ART_JPEG: Uint8Array = Buffer.from(
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAACAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
  "base64",
);

/** A second, distinct image so dedupe has two real hashes. */
export const TINY_ART_JPEG_B: Uint8Array = Buffer.from(
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
  "base64",
);

export const UNICODE_TITLES = [
  "Sigur Rós — Ágætis byrjun",
  "夜の音楽",
  "Beyoncé — Déjà Vu",
  "Björk — Jóga",
] as const;

export const RTL_TITLES = ["أغنية الغروب", "שיר עברי", "موسيقى الليل"] as const;

export const UNICODE_ARTISTS = ["Sigur Rós", "坂本龍一", "Björk"] as const;

export interface WavTrackSpec {
  title: string;
  artist: string;
  album: string;
  albumArtist?: string;
  trackNo?: number;
  discNo?: number;
  year?: number;
  /** Default 0.5; the large fixture uses a tiny duration to keep 10k files small. */
  durationSeconds?: number;
  sampleRate?: number;
  channels?: number;
  /** ReplayGain values written as TXXX:REPLAYGAIN_*_GAIN. */
  gainTrackDb?: number | null;
  gainAlbumDb?: number | null;
  /** Embedded picture bytes (JPEG/PNG); omitted means no art. */
  art?: Uint8Array | null;
}

export interface FixtureTrack extends WavTrackSpec {
  index: number;
  /** Absolute path. */
  filePath: string;
  /** Path relative to the fixture root, POSIX separators. */
  relativePath: string;
  /** Marker for the assertion set; `null` means no art. */
  artMarker: null | "a" | "b";
}

export interface FixtureLibrary {
  root: string;
  tracks: FixtureTrack[];
  corruptFiles: string[];
  unsupportedFiles: string[];
  unreadableFiles: string[];
  hiddenFiles: string[];
  /** Art markers present in the fixture. */
  artMarkers: Array<"a" | "b">;
  expected: {
    trackCount: number;
    artTracks: number;
    uniqueArt: number;
    unicodeTracks: number;
    rtlTracks: number;
    corruptCount: number;
    unsupportedCount: number;
    unreadableCount: number;
    hiddenCount: number;
  };
}

export interface MakeLibraryOptions {
  root: string;
  /** Explicit track count; when omitted the varied 14-track scenario is generated. */
  count?: number;
  /** Add corrupt/unsupported/unreadable/hidden entries (default: true for the varied set). */
  includeJunk?: boolean;
  /** Every Nth track gets embedded art (0 = none). */
  artEvery?: number;
  durationSeconds?: number;
}

function u16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value);
  return buffer;
}

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
}

/** ID3v2 frame sizes are big-endian (unlike RIFF chunk sizes). */
function u32be(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

function chunk(id: string, payload: Buffer): Buffer {
  const header = Buffer.concat([Buffer.from(id, "latin1"), u32(payload.length)]);
  const padding = payload.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([header, payload, padding]);
}

function synchsafe(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer[0] = (value >> 21) & 0x7f;
  buffer[1] = (value >> 14) & 0x7f;
  buffer[2] = (value >> 7) & 0x7f;
  buffer[3] = value & 0x7f;
  return buffer;
}

/** UTF-16LE text frame body (ID3v2.3 allows encoding 0x01 with a BOM). */
function utf16Body(text: string): Buffer {
  return Buffer.concat([Buffer.from([0x01]), Buffer.from(`\ufeff${text}`, "utf16le")]);
}

function textFrame(id: string, text: string): Buffer {
  const body = utf16Body(text);
  return Buffer.concat([Buffer.from(id, "latin1"), u32be(body.length), Buffer.alloc(2), body]);
}

function txxxFrame(description: string, value: string): Buffer {
  const descriptionBytes = Buffer.from(`\ufeff${description}`, "utf16le");
  const valueBytes = Buffer.from(`\ufeff${value}`, "utf16le");
  const body = Buffer.concat([
    Buffer.from([0x01]),
    descriptionBytes,
    Buffer.alloc(2),
    valueBytes,
  ]);
  return Buffer.concat([Buffer.from("TXXX", "latin1"), u32be(body.length), Buffer.alloc(2), body]);
}

function apicFrame(mime: string, bytes: Uint8Array): Buffer {
  const body = Buffer.concat([
    Buffer.from([0x00]), // latin1 description
    Buffer.from(`${mime}\0`, "latin1"),
    Buffer.from([0x03]), // picture type 3 = cover (front)
    Buffer.from("\0", "latin1"),
    Buffer.from(bytes),
  ]);
  return Buffer.concat([Buffer.from("APIC", "latin1"), u32be(body.length), Buffer.alloc(2), body]);
}

/** Builds a complete ID3v2.3 tag (synchsafe header, plain frame sizes). */
export function buildId3v23Tag(frames: Buffer[]): Buffer {
  const body = Buffer.concat(frames);
  const header = Buffer.concat([
    Buffer.from("ID3", "latin1"),
    Buffer.from([0x03, 0x00, 0x00]),
    synchsafe(body.length),
  ]);
  return Buffer.concat([header, body]);
}

function infoList(spec: WavTrackSpec): Buffer | null {
  const ascii = [spec.title, spec.artist, spec.album, spec.albumArtist ?? ""].every((value) =>
    /^[\x20-\x7e]*$/.test(value),
  );
  if (!ascii) return null;
  const entries: Buffer[] = [];
  if (spec.title) entries.push(chunk("INAM", Buffer.from(`${spec.title}\0`, "latin1")));
  if (spec.artist) entries.push(chunk("IART", Buffer.from(`${spec.artist}\0`, "latin1")));
  if (spec.album) entries.push(chunk("IPRD", Buffer.from(`${spec.album}\0`, "latin1")));
  if (spec.trackNo) entries.push(chunk("ITRK", Buffer.from(`${spec.trackNo}\0`, "latin1")));
  if (spec.year) entries.push(chunk("ICRD", Buffer.from(`${spec.year}\0`, "latin1")));
  if (entries.length === 0) return null;
  return chunk("LIST", Buffer.concat([Buffer.from("INFO", "latin1"), ...entries]));
}

/** Serialises a deterministic silent WAV file with the given tags/art. */
export function buildWavBytes(spec: WavTrackSpec): Buffer {
  const sampleRate = spec.sampleRate ?? 44100;
  const channels = spec.channels ?? 1;
  const durationSeconds = spec.durationSeconds ?? 0.5;
  const frames = Math.max(1, Math.round(sampleRate * durationSeconds));
  const data = Buffer.alloc(frames * channels * 2); // silence, 16-bit PCM
  const frameBytes = channels * 2;
  const format = Buffer.concat([
    u16(1), // PCM
    u16(channels),
    u32(sampleRate),
    u32(sampleRate * frameBytes),
    u16(frameBytes),
    u16(16),
  ]);

  const framesInTag: Buffer[] = [textFrame("TIT2", spec.title)];
  if (spec.artist) framesInTag.push(textFrame("TPE1", spec.artist));
  if (spec.album) framesInTag.push(textFrame("TALB", spec.album));
  if (spec.albumArtist) framesInTag.push(textFrame("TPE2", spec.albumArtist));
  if (spec.trackNo) framesInTag.push(textFrame("TRCK", String(spec.trackNo)));
  if (spec.discNo) framesInTag.push(textFrame("TPOS", String(spec.discNo)));
  if (spec.year) framesInTag.push(textFrame("TYER", String(spec.year)));
  if (spec.gainTrackDb !== undefined && spec.gainTrackDb !== null) {
    framesInTag.push(txxxFrame("REPLAYGAIN_TRACK_GAIN", `${spec.gainTrackDb.toFixed(2)} dB`));
  }
  if (spec.gainAlbumDb !== undefined && spec.gainAlbumDb !== null) {
    framesInTag.push(txxxFrame("REPLAYGAIN_ALBUM_GAIN", `${spec.gainAlbumDb.toFixed(2)} dB`));
  }
  if (spec.art && spec.art.byteLength > 0) framesInTag.push(apicFrame("image/jpeg", spec.art));
  const tag = buildId3v23Tag(framesInTag);

  const parts: Buffer[] = [Buffer.from("fmt ", "latin1"), u32(format.length), format];
  const list = infoList(spec);
  if (list) parts.push(list);
  parts.push(Buffer.from("id3 ", "latin1"), u32(tag.length), tag);
  if (tag.length % 2 === 1) parts.push(Buffer.alloc(1));
  parts.push(Buffer.from("data", "latin1"), u32(data.length), data);
  const body = Buffer.concat([Buffer.from("WAVE", "latin1"), ...parts]);
  return Buffer.concat([Buffer.from("RIFF", "latin1"), u32(body.length), body]);
}

/** Writes one WAV fixture; creates parent directories. */
export async function writeWavTrack(filePath: string, spec: WavTrackSpec): Promise<void> {
  await fs.mkdir(dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, buildWavBytes(spec));
}

const ARTISTS = ["Hania Rani", "Nils Frahm", "Ólafur Arnalds", "Bonobo", "Caroline Polachek"] as const;
const ALBUMS = ["Esja", "Spaces", "Some Kind of Peace", "Migration", "Desire"] as const;

function variedTracks(): Array<WavTrackSpec & { dir: string; artMarker: FixtureTrack["artMarker"] }> {
  const tracks: Array<WavTrackSpec & { dir: string; artMarker: FixtureTrack["artMarker"] }> = [];
  // 3 albums x 3 tracks of plain ASCII metadata.
  for (let albumIndex = 0; albumIndex < 3; albumIndex += 1) {
    const album = ALBUMS[albumIndex] as string;
    const artist = ARTISTS[albumIndex] as string;
    for (let trackNo = 1; trackNo <= 3; trackNo += 1) {
      tracks.push({
        dir: `library/${artist}/${album}`,
        album,
        artist,
        albumArtist: artist,
        title: `${album} Track ${trackNo}`,
        trackNo,
        discNo: 1,
        year: 2019 + albumIndex,
        durationSeconds: 0.5,
        gainTrackDb: -7.5 + trackNo * 0.25,
        gainAlbumDb: -7 + albumIndex,
        artMarker: null,
      });
    }
  }
  // Unicode + RTL titles and paths (round-trip test material).
  tracks.push({
    dir: "library/unícode/Sigur Rós — Ágætis byrjun",
    album: "Ágætis byrjun",
    artist: "Sigur Rós",
    albumArtist: "Sigur Rós",
    title: UNICODE_TITLES[0],
    trackNo: 1,
    year: 1999,
    durationSeconds: 0.5,
    artMarker: "a",
  });
  tracks.push({
    dir: "library/unicode/夜の音楽",
    album: "夜の音楽",
    artist: UNICODE_ARTISTS[1],
    albumArtist: UNICODE_ARTISTS[1],
    title: UNICODE_TITLES[1],
    trackNo: 2,
    year: 2021,
    durationSeconds: 0.5,
    artMarker: "a",
  });
  tracks.push({
    dir: "library/rtl/موسيقى",
    album: "موسيقى الليل",
    artist: "فيروز",
    albumArtist: "فيروز",
    title: RTL_TITLES[0],
    trackNo: 1,
    durationSeconds: 0.5,
    artMarker: null,
  });
  tracks.push({
    dir: "library/rtl/עברית",
    album: "שירים",
    artist: "עידן רייכל",
    albumArtist: "עידן רייכל",
    title: RTL_TITLES[1],
    trackNo: 2,
    durationSeconds: 0.5,
    artMarker: null,
  });
  // Second distinct art image.
  tracks.push({
    dir: "library/art/Björk",
    album: "Homogenic",
    artist: "Björk",
    albumArtist: "Björk",
    title: UNICODE_TITLES[3],
    trackNo: 1,
    year: 1997,
    durationSeconds: 0.5,
    artMarker: "b",
  });
  return tracks;
}

async function writeAll(items: Array<() => Promise<void>>, concurrency = 32): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      const task = items[index];
      if (task) await task();
    }
  });
  await Promise.all(workers);
}

/**
 * Generates a fixture library. With `count` it produces that many tracks across
 * 50 artists / 20 albums each / 10 tracks per album (the 10k scan benchmark); without it,
 * the varied scenario above plus corrupt/unsupported/unreadable/hidden junk.
 */
export async function makeFixtureLibrary(options: MakeLibraryOptions): Promise<FixtureLibrary> {
  const root = options.root;
  await fs.mkdir(root, { recursive: true });
  const tracks: FixtureTrack[] = [];
  const artMarkers = new Set<"a" | "b">();
  const art = (marker: FixtureTrack["artMarker"]): Uint8Array | null =>
    marker === "a" ? TINY_ART_JPEG : marker === "b" ? TINY_ART_JPEG_B : null;

  const tasks: Array<() => Promise<void>> = [];
  const addTrack = (spec: WavTrackSpec & { relativePath: string; artMarker: FixtureTrack["artMarker"] }): void => {
    const index = tracks.length;
    const filePath = join(root, spec.relativePath);
    const picture = art(spec.artMarker);
    if (spec.artMarker) artMarkers.add(spec.artMarker);
    const track: FixtureTrack = {
      ...spec,
      index,
      filePath,
      art: picture ?? undefined,
    };
    tracks.push(track);
    tasks.push(() => writeWavTrack(filePath, { ...spec, art: picture }));
  };

  if (options.count !== undefined) {
    const count = options.count;
    const tracksPerAlbum = 10;
    const albumsPerArtist = 20;
    const albumsTotal = Math.ceil(count / tracksPerAlbum) || 1;
    const artistsTotal = Math.max(1, Math.ceil(albumsTotal / albumsPerArtist));
    const durationSeconds = options.durationSeconds ?? 0.03;
    const artEvery = options.artEvery ?? 0;
    for (let index = 0; index < count; index += 1) {
      const albumIndex = Math.floor(index / tracksPerAlbum);
      const artistIndex = Math.floor(albumIndex / albumsPerArtist) % artistsTotal;
      const artist = `Artist ${String(artistIndex).padStart(2, "0")}`;
      const album = `Album ${String(albumIndex).padStart(4, "0")}`;
      const trackNo = (index % tracksPerAlbum) + 1;
      const marker: FixtureTrack["artMarker"] =
        artEvery > 0 && index % artEvery === 0 ? (index % (artEvery * 2) === 0 ? "a" : "b") : null;
      addTrack({
        relativePath: `library/${artist}/${album}/track-${String(trackNo).padStart(2, "0")}.wav`,
        title: `${album} — Track ${String(trackNo).padStart(2, "0")}`,
        artist,
        album,
        albumArtist: artist,
        trackNo,
        discNo: 1,
        year: 1990 + (albumIndex % 30),
        durationSeconds,
        gainTrackDb: -8 + (index % 48) * 0.25,
        gainAlbumDb: -6,
        artMarker: marker,
      });
    }
  } else {
    for (const spec of variedTracks()) {
      const fileName = `${spec.title.replace(/[\\/:*?"<>|]/gu, "_").slice(0, 60)}.wav`;
      addTrack({ ...spec, relativePath: `${spec.dir}/${fileName}` });
    }
  }

  await writeAll(tasks, 32);

  const corruptFiles: string[] = [];
  const unsupportedFiles: string[] = [];
  const unreadableFiles: string[] = [];
  const hiddenFiles: string[] = [];
  const includeJunk = options.includeJunk ?? options.count === undefined;
  if (includeJunk) {
    const junkDir = join(root, "junk");
    await fs.mkdir(junkDir, { recursive: true });
    const truncated = join(junkDir, "truncated.mp3");
    await fs.writeFile(truncated, Buffer.concat([Buffer.from("ID3\x03\x00\x00", "latin1"), Buffer.alloc(64, 7)]));
    corruptFiles.push(truncated);
    const empty = join(junkDir, "empty.wav");
    await fs.writeFile(empty, Buffer.alloc(0));
    corruptFiles.push(empty);
    // Deterministic garbage with a .wav extension: no RIFF/fmt chunk at all.
    const broken = join(junkDir, "garbage.wav");
    const garbage = Buffer.alloc(256);
    for (let index = 0; index < garbage.length; index += 1) garbage[index] = (index * 37 + 11) % 256;
    await fs.writeFile(broken, garbage);
    corruptFiles.push(broken);

    const unsupportedNames = ["notes.txt", "cover.jpg", "list.m3u"];
    for (const name of unsupportedNames) {
      const path = join(junkDir, name);
      await fs.writeFile(path, Buffer.from(`not audio: ${name}`));
      unsupportedFiles.push(path);
    }

    const hiddenDir = join(root, ".hidden");
    await fs.mkdir(hiddenDir, { recursive: true });
    const hiddenPath = join(hiddenDir, "skipme.wav");
    await writeWavTrack(hiddenPath, { title: "Hidden", artist: "Nobody", album: "Hidden" });
    hiddenFiles.push(hiddenPath);

    const lockedDir = join(root, "locked");
    await fs.mkdir(lockedDir, { recursive: true });
    const lockedPath = join(lockedDir, "secret.wav");
    await writeWavTrack(lockedPath, { title: "Locked", artist: "Nobody", album: "Locked" });
    await fs.chmod(lockedPath, 0o000);
    unreadableFiles.push(lockedPath);
  }

  return {
    root,
    tracks,
    corruptFiles,
    unsupportedFiles,
    unreadableFiles,
    hiddenFiles,
    artMarkers: [...artMarkers],
    expected: {
      trackCount: tracks.length,
      artTracks: tracks.filter((track) => track.artMarker !== null).length,
      uniqueArt: artMarkers.size,
      unicodeTracks: tracks.filter((track) => UNICODE_TITLES.includes(track.title as never)).length,
      rtlTracks: tracks.filter((track) => RTL_TITLES.includes(track.title as never)).length,
      corruptCount: corruptFiles.length,
      unsupportedCount: unsupportedFiles.length,
      unreadableCount: unreadableFiles.length,
      hiddenCount: hiddenFiles.length,
    },
  };
}

/** Restores permissions so a temp fixture tree can be deleted. */
export async function relaxFixturePermissions(library: FixtureLibrary): Promise<void> {
  for (const path of library.unreadableFiles) {
    try {
      await fs.chmod(path, 0o644);
    } catch {
      /* already gone */
    }
  }
}

/** Deletes a fixture tree (and unlocks unreadable files first). */
export async function removeFixtureLibrary(library: FixtureLibrary): Promise<void> {
  await relaxFixturePermissions(library);
  await fs.rm(library.root, { recursive: true, force: true });
}
