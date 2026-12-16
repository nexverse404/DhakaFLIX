// Builds the Next.js standalone server that ships inside the Tauri app.
// The standalone server runs on the user's PC. It serves the UI and the
// local-only DhakaFLIX folder and video routes.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next");

console.log("Building Next.js standalone server for the desktop app...");
const build = spawnSync(process.execPath, [nextBin, "build"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, BUILD_TARGET: "tauri" },
});

if (build.status !== 0) {
  process.exit(build.status ?? 1);
}

const standaloneDir = path.join(root, ".next", "standalone");
if (!existsSync(standaloneDir)) {
  console.error("Next.js standalone output was not created.");
  process.exit(1);
}

const targetDir = path.join(root, "src-tauri", "next-server");
mkdirSync(targetDir, { recursive: true });

for (const entry of readdirSync(targetDir)) {
  if (entry !== ".gitkeep") {
    rmSync(path.join(targetDir, entry), { recursive: true, force: true });
  }
}

cpSync(standaloneDir, targetDir, { recursive: true });

// Next standalone copies some project files that the desktop server does not
// need. Remove them to keep the app small and avoid nesting src-tauri.
for (const extra of [
  "freebuff-sites-build",
  "src-tauri",
  ".open-next",
  ".wrangler",
  "cache",
  ".git",
  "package-lock.json",
]) {
  rmSync(path.join(targetDir, extra), { recursive: true, force: true });
}

const staticDir = path.join(root, ".next", "static");
if (existsSync(staticDir)) {
  cpSync(staticDir, path.join(targetDir, ".next", "static"), { recursive: true });
}

const publicDir = path.join(root, "public");
if (existsSync(publicDir)) {
  cpSync(publicDir, path.join(targetDir, "public"), { recursive: true });
}

console.log("Desktop server files are ready in src-tauri/next-server.");
