#!/usr/bin/env node
/**
 * Builds build/icon.ico from the PNG set electron-builder already consumes, so the Windows
 * targets share the same source artwork as Linux. PNG-compressed ICO entries (Vista+) keep the
 * file small; 256 px is the largest the shell asks for.
 *
 *   node build/make-ico.mjs
 *
 * Runs after `build/render-icons.sh` (which produces build/icons/*.png).
 */
import { readFileSync, writeFileSync } from "node:fs";

const SIZES = [16, 32, 48, 64, 128, 256];
const images = SIZES.map((size) => ({
  size,
  bytes: readFileSync(new URL(`icons/${size}x${size}.png`, import.meta.url)),
}));

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(images.length, 4);

let offset = header.length + images.length * 16;
const entries = images.map(({ size, bytes }) => {
  const entry = Buffer.alloc(16);
  entry.writeUInt8(size === 256 ? 0 : size, 0); // 0 means 256
  entry.writeUInt8(size === 256 ? 0 : size, 1);
  entry.writeUInt8(0, 2); // palette size: none
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // colour planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(bytes.length, 8);
  entry.writeUInt32LE(offset, 12);
  offset += bytes.length;
  return entry;
});

const ico = Buffer.concat([header, ...entries, ...images.map((image) => image.bytes)]);
writeFileSync(new URL("icon.ico", import.meta.url), ico);
console.log(`[icons] build/icon.ico ${ico.length} bytes (${images.map((image) => image.size).join(", ")})`);
