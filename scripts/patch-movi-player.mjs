// movi-player 0.4.1 passes its element cache size to HttpSource, but applies
// the buffersize attribute only after load(). Patch the pinned distribution so
// the cap is present when the source is constructed. This file is deliberately
// small and idempotent; node_modules itself is never committed.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageDir = path.join(root, "node_modules", "movi-player");
if (!existsSync(packageDir)) {
  console.warn("movi-player is not installed; skipping its buffer-cap patch.");
  process.exit(0);
}

const original = "cache: { type: \"lru\", maxSizeMB: 520 }";
const patched = "cache: { type: \"lru\", maxSizeMB: this._bufferSize > 0 ? this._bufferSize : 64 }";
const files = [
  "dist/render/MoviElement.js",
  "dist/element.js",
  "dist/element.slim.js",
  "dist/element.cjs",
  "dist/element.slim.cjs",
];
let changed = 0;
for (const relative of files) {
  const file = path.join(packageDir, relative);
  if (!existsSync(file)) continue;
  const before = readFileSync(file, "utf8");
  const after = before.split(original).join(patched);
  if (after !== before) {
    writeFileSync(file, after);
    changed += 1;
  }
}

const slim = path.join(packageDir, "dist", "element.slim.js");
if (existsSync(slim)) {
  const contents = readFileSync(slim, "utf8");
  if (!contents.includes(patched) && !contents.includes(original)) {
    throw new Error("movi-player buffer configuration changed; review scripts/patch-movi-player.mjs");
  }
}
console.log(`movi-player buffer cap patch applied to ${changed} file(s); default cap: 64 MiB.`);
