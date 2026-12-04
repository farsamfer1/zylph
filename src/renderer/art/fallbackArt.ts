/**
 * Procedural fallback artwork.
 *
 * A track without embedded art must not render as an empty grey square. Instead of the old
 * gradient/dot treatment this generates flat, graphic record-sleeve compositions: one bold
 * geometric idea per cover, a restrained palette, hairlines and print registration marks. The
 * seed (album key / row id) picks the palette and motif, so the same album always reads the same.
 *
 * Pure functions, no I/O, no React. Everything is SVG so covers stay crisp from 24px list rows to
 * the full immersive cover.
 */

/**
 * Ink / paper / accent. Muted, warm-leaning and high enough contrast to read at 24px; the accent
 * is never neon so a wall of generated covers still feels like one shelf.
 */
const PALETTES: ReadonlyArray<readonly [string, string, string]> = [
  ["#171310", "#E7DDCD", "#C98A4B"],
  ["#0F1416", "#DCE7E4", "#6F9C98"],
  ["#191217", "#EADBE4", "#B07C9C"],
  ["#10150F", "#E4ECD9", "#839C6C"],
  ["#1A1410", "#F1E5D3", "#D3A36A"],
  ["#0F1418", "#E2E9EE", "#7C94AD"],
  ["#1A1312", "#F0DDD5", "#C97F6A"],
  ["#131313", "#EAE6DE", "#A9A294"],
  ["#0F1311", "#DDE6DF", "#8FA79A"],
  ["#190F0D", "#EFDBC5", "#B26F4D"],
  ["#111318", "#E3E4EC", "#8A88B0"],
  ["#151312", "#E8E2D4", "#B9A176"],
];

/** Deterministic xorshift PRNG: the same seed always yields the same cover. */
function rng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 4294967296;
  };
}

const SIZE = 600;
const round = (value: number): string => value.toFixed(1);

type Palette = readonly [string, string, string];
type Motif = (random: () => number, palette: Palette) => string;

/** Fine registration ticks in the corners; they survive downscaling and add a print feel. */
function registrationMarks(color: string): string {
  const at: ReadonlyArray<readonly [number, number]> = [
    [26, 26],
    [SIZE - 26, 26],
    [26, SIZE - 26],
    [SIZE - 26, SIZE - 26],
  ];
  return at
    .map(
      ([x, y]) =>
        `<path d="M${x - 7} ${y}h14M${x} ${y - 7}v14" stroke="${color}" stroke-width="1.4" opacity=".55"/>`,
    )
    .join("");
}

const MOTIFS: Motif[] = [
  // Eclipse: a light disc with an ink disc biting into it, over a thin horizon.
  (r, c) => {
    const cx = 322 + r() * 60;
    const cy = 250 + r() * 70;
    const rad = 168 + r() * 30;
    const bite = rad * (0.72 + r() * 0.12);
    return (
      `<rect width="${SIZE}" height="${SIZE}" fill="${c[0]}"/>` +
      `<circle cx="${round(cx)}" cy="${round(cy)}" r="${round(rad)}" fill="${c[1]}"/>` +
      `<circle cx="${round(cx + bite * 0.82)}" cy="${round(cy - bite * 0.16)}" r="${round(bite)}" fill="${c[0]}"/>` +
      `<circle cx="${round(cx)}" cy="${round(cy)}" r="${round(rad * 1.36)}" fill="none" stroke="${c[2]}" stroke-width="1.2" opacity=".7"/>` +
      `<rect x="0" y="${round(470 + r() * 40)}" width="${SIZE}" height="1.5" fill="${c[2]}" opacity=".85"/>` +
      `<circle cx="${round(72 + r() * 30)}" cy="${round(500 + r() * 26)}" r="7" fill="${c[2]}"/>`
    );
  },
  // Vertical split with a large disc bridging the seam.
  (r, c) => {
    const at = 168 + r() * 96;
    const cy = 300;
    const rad = 128 + r() * 24;
    return (
      `<rect width="${SIZE}" height="${SIZE}" fill="${c[0]}"/>` +
      `<rect x="0" y="0" width="${round(at)}" height="${SIZE}" fill="${c[2]}"/>` +
      `<circle cx="${round(at)}" cy="${cy}" r="${round(rad)}" fill="${c[1]}"/>` +
      `<circle cx="${round(at)}" cy="${cy}" r="${round(rad)}" fill="none" stroke="${c[0]}" stroke-width="1.4"/>` +
      `<rect x="${round(at)}" y="${round(cy - rad - 26)}" width="1.5" height="${round(rad * 2 + 52)}" fill="${c[0]}" opacity=".9"/>`
    );
  },
  // Concentric arcs anchored off the bottom-left corner.
  (r, c) => {
    const cx = -40 - r() * 40;
    const cy = SIZE + 40 + r() * 30;
    let out = `<rect width="${SIZE}" height="${SIZE}" fill="${c[0]}"/>`;
    const rings = 4;
    for (let index = rings; index >= 0; index -= 1) {
      const rad = 300 + index * 96 + r() * 18;
      out += `<circle cx="${round(cx)}" cy="${round(cy)}" r="${round(rad)}" fill="none" stroke="${index % 2 === 0 ? c[2] : c[1]}" stroke-width="${index === 0 ? 64 : 34}" opacity="${(0.95 - index * 0.12).toFixed(2)}"/>`;
    }
    return out + `<circle cx="${round(470 + r() * 40)}" cy="${round(130 + r() * 40)}" r="9" fill="${c[1]}"/>`;
  },
  // Stacked horizontal bands: a printed plate with one narrow accent line.
  (r, c) => {
    const colors = [c[1], c[2], c[0], c[2], c[1]];
    let y = 0;
    let out = "";
    const heights = colors.map((_, index) => (index === 2 ? 56 : 96 + r() * 74));
    const total = heights.reduce((sum, height) => sum + height, 0);
    const scale = SIZE / total;
    heights.forEach((height, index) => {
      const h = height * scale;
      out += `<rect x="0" y="${round(y)}" width="${SIZE}" height="${round(h + 1)}" fill="${colors[index]}"/>`;
      if (index === 2) {
        out += `<rect x="0" y="${round(y)}" width="${SIZE}" height="6" fill="${c[0]}"/>`;
      }
      y += h;
    });
    return out + registrationMarks(c[0]);
  },
  // Bold diagonal stripes with one hairline between.
  (r, c) => {
    const width = 54 + r() * 26;
    const tilt = -32 - r() * 10;
    let out = `<rect width="${SIZE}" height="${SIZE}" fill="${c[0]}"/>`;
    for (let x = -600, index = 0; x < SIZE + 600; x += width * 2, index += 1) {
      out += `<rect x="${round(x)}" y="-600" width="${round(width)}" height="1800" fill="${index % 3 === 0 ? c[2] : c[1]}" opacity="${index % 3 === 0 ? 0.92 : 0.82}"/>`;
    }
    return `<g transform="rotate(${tilt.toFixed(1)} 300 300)">${out}</g>` +
      `<rect width="${SIZE}" height="${SIZE}" fill="none" stroke="${c[0]}" stroke-width="28"/>`;
  },
  // Frame within frame, with a diamond at the optical centre.
  (r, c) => {
    const inset = 58 + r() * 26;
    const cx = 300;
    const cy = 300;
    const diamond = 64 + r() * 26;
    return (
      `<rect width="${SIZE}" height="${SIZE}" fill="${c[2]}"/>` +
      `<rect x="${round(inset)}" y="${round(inset)}" width="${round(SIZE - inset * 2)}" height="${round(SIZE - inset * 2)}" fill="${c[0]}"/>` +
      `<rect x="${round(inset + 18)}" y="${round(inset + 18)}" width="${round(SIZE - (inset + 18) * 2)}" height="${round(SIZE - (inset + 18) * 2)}" fill="none" stroke="${c[1]}" stroke-width="1.2" opacity=".8"/>` +
      `<rect x="${round(cx - diamond)}" y="${round(cy - diamond)}" width="${round(diamond * 2)}" height="${round(diamond * 2)}" fill="${c[1]}" transform="rotate(45 ${cx} ${cy})"/>` +
      `<circle cx="${cx}" cy="${round(cy - diamond - 62)}" r="6" fill="${c[1]}"/>`
    );
  },
  // Horizontal line field: one thick light line among fine accent lines.
  (r, c) => {
    let out = `<rect width="${SIZE}" height="${SIZE}" fill="${c[0]}"/>`;
    const count = 11;
    for (let index = 0; index < count; index += 1) {
      const y = 70 + (index * (SIZE - 140)) / (count - 1);
      out += `<rect x="0" y="${round(y)}" width="${SIZE}" height="${index === 5 ? 16 : 4}" fill="${index === 5 ? c[1] : c[2]}" opacity="${index === 5 ? 1 : 0.75}"/>`;
    }
    return out + `<circle cx="${round(470 + r() * 50)}" cy="${round(70 + r() * 40)}" r="26" fill="${c[1]}" opacity=".9"/>`;
  },
  // Mondrian-ish quadrant study; always two blocks of paper and one accent.
  (r, c) => {
    const split = 250 + r() * 70;
    const band = 96 + r() * 30;
    return (
      `<rect width="${SIZE}" height="${SIZE}" fill="${c[0]}"/>` +
      `<rect x="0" y="0" width="${SIZE}" height="${round(split)}" fill="${c[1]}"/>` +
      `<rect x="${round(SIZE - band)}" y="0" width="${round(band)}" height="${round(split)}" fill="${c[2]}"/>` +
      `<rect x="0" y="${round(split)}" width="${SIZE}" height="6" fill="${c[0]}"/>` +
      `<rect x="${round(72 + r() * 40)}" y="${round(split + 64)}" width="${round(180 + r() * 70)}" height="${round(SIZE - split - 128)}" fill="${c[2]}" opacity=".85"/>`
    );
  },
];

const CACHE_LIMIT = 256;
const cache = new Map<number, string>();

/** Stable seed for any indexed row id (FNV-1a style mix, never 0). */
export function fallbackArtSeed(value: number): number {
  let hash = (value * 2654435761) >>> 0;
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 2246822507) >>> 0;
  // `^=` yields a *signed* int32; without this `>>> 0` the seed can be negative, and
  // `seed % palette.length` would index the arrays negatively (every cover the same).
  hash = (hash ^ (hash >>> 13)) >>> 0;
  return hash === 0 ? 1 : hash;
}

/** A second, independent mix so palette and motif do not move in lockstep across album ids. */
function mix(value: number): number {
  let hash = (value ^ 0x9e37_79b9) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 16), 0x85eb_ca6b) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2_ae35) >>> 0;
  return (hash ^ (hash >>> 16)) >>> 0;
}

/** A `data:` URI for the deterministic cover of `seed`. Memoised, capped at 256 covers. */
export function fallbackCover(seed: number): string {
  const cached = cache.get(seed);
  if (cached !== undefined) return cached;

  const random = rng(seed);
  const palette = PALETTES[mix(seed) % PALETTES.length] ?? PALETTES[0];
  const motif = MOTIFS[mix(seed ^ 0xa5a5_5a5a) % MOTIFS.length] ?? MOTIFS[0];
  if (!palette || !motif) return "";

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600" width="600" height="600" role="img">` +
    `<rect width="600" height="600" fill="${palette[0]}"/>` +
    motif(random, palette) +
    `<rect x="0.5" y="0.5" width="599" height="599" fill="none" stroke="#000" stroke-opacity=".28"/>` +
    `</svg>`;

  const uri = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(seed, uri);
  return uri;
}

/** Cover for a row that may or may not have extracted art. Album-level so one album reads as one cover. */
export function coverUri(artId: number | null | undefined, seedId: number): string {
  if (artId !== null && artId !== undefined) return "";
  return fallbackCover(fallbackArtSeed(seedId));
}
