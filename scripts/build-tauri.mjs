// Builds the static Next.js frontend that ships inside the Tauri app.
// Rust serves these files and the local API/stream routes on the user's PC,
// so the installed app does not need Node.js or a Next.js server.

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next");

const cacheDir = path.join(root, "node_modules", ".cache");
const buildExclusions = [
  {
    dir: path.join(root, "app", "api"),
    backup: path.join(cacheDir, "dhakaflix-tauri-api-backup"),
  },
  {
    dir: path.join(root, "pages", "api"),
    backup: path.join(cacheDir, "dhakaflix-tauri-pages-api-backup"),
  },
  {
    // Node tests import the runtime routes above. They are not part of the
    // desktop bundle and must not be type-checked while those routes are hidden.
    dir: path.join(root, "tests"),
    backup: path.join(cacheDir, "dhakaflix-tauri-tests-backup"),
  },
];

// Restore excluded source directories if a previous build stopped mid-export.
for (const { dir, backup } of buildExclusions) {
  if (existsSync(backup) && !existsSync(dir)) {
    mkdirSync(path.dirname(dir), { recursive: true });
    renameSync(backup, dir);
  }
}

// Static export (output: "export") does not allow the runtime API routes.
// The web/Vercel build keeps them; the desktop app uses Rust routes instead.
function hideBuildExclusions() {
  mkdirSync(cacheDir, { recursive: true });
  for (const { dir, backup } of buildExclusions) {
    if (!existsSync(dir)) continue;
    rmSync(backup, { recursive: true, force: true });
    renameSync(dir, backup);
  }
}

function restoreBuildExclusions() {
  for (const { dir, backup } of buildExclusions) {
    if (!existsSync(backup)) continue;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(path.dirname(dir), { recursive: true });
    renameSync(backup, dir);
  }
}

console.log("Building static Next.js frontend for the desktop app...");
hideBuildExclusions();

let build;
try {
  build = spawnSync(process.execPath, [nextBin, "build"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, BUILD_TARGET: "tauri" },
  });
} finally {
  restoreBuildExclusions();
}

if (build.error) {
  console.error(build.error);
  process.exit(1);
}
if (build.status !== 0) {
  process.exit(build.status ?? 1);
}

const outDir = path.join(root, "out");
if (!existsSync(path.join(outDir, "index.html"))) {
  console.error("Next.js static export was not created in out/.");
  process.exit(1);
}

const targetDir = path.join(root, "src-tauri", "web");
mkdirSync(targetDir, { recursive: true });

for (const entry of readdirSync(targetDir)) {
  if (entry !== ".gitkeep") {
    rmSync(path.join(targetDir, entry), { recursive: true, force: true });
  }
}

cpSync(outDir, targetDir, { recursive: true });

// The player loads /movi.wasm from public/. Remove the duplicate hashed copy
// that the bundler also emits for the same file.
const mediaDir = path.join(targetDir, "_next", "static", "media");
if (existsSync(mediaDir)) {
  for (const name of readdirSync(mediaDir)) {
    if (/^movi\..*\.wasm$/.test(name)) {
      rmSync(path.join(mediaDir, name));
    }
  }
}

// Prepare catalog files for the desktop bundle:
// - Move heavy TV episode lists into small detail buckets. List and search
//   requests stay small and fast; details load only when a title opens.
// - Compress the remaining JSON with gzip. The app reads it directly.
// home.json stays plain because the page fetches it as a static file.
const catalogDir = path.join(targetDir, "catalog");
// Must match detail_bucket() in src-tauri/src/catalog.rs: UTF-8 byte sum mod 16.
const detailBucket = (id) => {
  let sum = 0;
  for (const byte of Buffer.from(String(id), "utf8")) sum = (sum + byte) % 16;
  return sum;
};
let rawTotal = 0;
let gzTotal = 0;
let detailGzTotal = 0;
const detailBuckets = new Map();
if (existsSync(catalogDir)) {
  for (const name of readdirSync(catalogDir)) {
    if (!name.endsWith(".json") || name === "home.json") continue;
    const file = path.join(catalogDir, name);
    const key = name.replace(/\.json$/, "").replace(/-part\d+$/, "");
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(data.items)) {
      for (const item of data.items) {
        if (!item || !Array.isArray(item.seasons)) continue;
        const seasons = item.seasons;
        delete item.seasons;
        if (!detailBuckets.has(key)) {
          detailBuckets.set(key, Array.from({ length: 16 }, () => []));
        }
        detailBuckets.get(key)[detailBucket(item.id)].push({ id: item.id, seasons });
      }
    }
    const raw = Buffer.from(JSON.stringify(data));
    const gz = gzipSync(raw, { level: 9 });
    writeFileSync(`${file}.gz`, gz);
    rmSync(file);
    rawTotal += raw.length;
    gzTotal += gz.length;
  }
  for (const [key, buckets] of detailBuckets) {
    buckets.forEach((list, bucket) => {
      if (list.length === 0) return;
      const gz = gzipSync(Buffer.from(JSON.stringify(list)), { level: 9 });
      writeFileSync(path.join(catalogDir, `details-${key}-${bucket}.json.gz`), gz);
      detailGzTotal += gz.length;
    });
  }
}
if (rawTotal > 0) {
  console.log(
    `Compressed desktop catalog: ${(rawTotal / 1048576).toFixed(1)} MB -> ${(gzTotal / 1048576).toFixed(1)} MB (details ${(detailGzTotal / 1048576).toFixed(1)} MB).`,
  );
}

console.log("Desktop frontend files are ready in src-tauri/web.");
