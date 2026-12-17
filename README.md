# DhakaFLIX 🍿

<p align="center">
  <img src="public/logo.svg" alt="DhakaFLIX Logo" width="110" />
</p>

<p align="center">
  <strong>An open-source media browser for users whose ISP provides access to DhakaFLIX BDIX servers.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Next.js-16.4-black?style=for-the-badge&logo=next.js" alt="Next.js" />
  <img src="https://img.shields.io/badge/React-19.3-61DAFB?style=for-the-badge&logo=react&logoColor=black" alt="React 19" />
  <img src="https://img.shields.io/badge/Tauri-2-24C8DB?style=for-the-badge&logo=tauri&logoColor=white" alt="Tauri 2" />
  <img src="https://img.shields.io/badge/TypeScript-5.0-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript 5" />
  <img src="https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?style=for-the-badge&logo=tailwindcss&logoColor=white" alt="Tailwind CSS v4" />
</p>

---

> [!IMPORTANT]
> **What this project is:** DhakaFLIX is a client-side user interface. It does **not** host, store, mirror, distribute, or stream any copyrighted media. It helps users browse media on the local DhakaFLIX BDIX servers (`172.16.50.x`) provided by their ISP in Bangladesh.

---

## Two ways to run DhakaFLIX

### 1. Desktop app (Tauri)

The desktop app runs on the user's PC. It uses the Next.js server bundled inside the app, so the app works offline from the public internet. It has a built-in video player for MKV, MP4, HEVC, AV1, and other common formats. VLC is not used.

- The bundled local server runs on a free `127.0.0.1` port.
- Folder lists and video playback go through local-only routes on the same PC (`/api/local/list` and `/api/local/stream`). These routes reject requests from public hosts.
- The built-in player uses [movi-player](https://www.npmjs.com/package/movi-player) (FFmpeg WASM + WebCodecs). The wasm file is served locally from `public/movi.wasm`.
- Downloads link directly to the original DhakaFLIX file URL.

Requirements on the PC:

- [Node.js](https://nodejs.org) 20 or newer (the desktop app starts the local server with `node`)
- [Rust](https://rustup.rs) 1.92 or newer and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS
- A connection to the BDIX network (`172.16.50.x`)

Commands:

```bash
npm install
npm run tauri:dev     # Run the desktop app in development
npm run tauri:build   # Build the desktop installer
```

Desktop release builds for Windows, Linux, and macOS are available through
the **Build Desktop Apps** GitHub Actions workflow. Run the workflow manually,
or push a `v*` tag to create draft installers for all three platforms. Native
macOS builds include both Intel and Apple Silicon binaries in a universal
app.

### 2. Web / Vercel (catalog only)

The web build builds and runs on Vercel without any changes. On public hosts, DhakaFLIX shows the catalog details only. Watch, download, and stream actions are hidden. Vercel cannot reach the private `172.16.50.x` BDIX network, so streaming is available only in the desktop app or on `http://localhost:3000` on a PC in the BDIX network.

```bash
npm run build
```

---

## Features

- Browse a static catalog of movies and TV series from `public/catalog/*.json`
- Search across all catalog sections with instant suggestions
- Movie and series detail pages with TMDb posters, backdrops, overviews, and trailers
- Watchlist and watch history stored in the browser (`localStorage`)
- Built-in desktop player with Range-based seeking through the local server
- Responsive dark UI with a mobile bottom navigation bar

---

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start Next.js on `0.0.0.0:3000` |
| `npm run build` | Build the web app for Vercel and normal hosting |
| `npm run test` | Run the unit tests with Node's test runner |
| `npm run typecheck` | Run TypeScript checks |
| `npm run lint` | Run ESLint |
| `npm run tauri:dev` | Run the Tauri desktop app in development |
| `npm run build:tauri` | Build the Next standalone server into `src-tauri/next-server` |
| `npm run tauri:build` | Build the Tauri desktop installer |
| `npm run sync` | Rebuild the static catalog snapshots from DhakaFLIX (needs BDIX access) |

Rust checks for the desktop shell:

```bash
cd src-tauri
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

---

## Project structure

```
app/
  api/
    dhakaflix/catalog/     # Paginated catalog snapshots (home + categories)
    search/                # Catalog search
    media/                 # Movie details, trailer, TMDb lists
    local/list/            # Local-only DhakaFLIX folder listing proxy
    local/stream/[...path] # Local-only video stream proxy with Range support
  movie/[id]/              # Movie and series details page
  page.tsx                 # Home, category grid, and search page
components/                # Header, hero slider, rails, cards, built-in player
lib/
  app-mode.ts              # Detects the desktop app / localhost mode
  dhakaflix-client.ts      # Client-side folder and episode scanning
  local-proxy.ts           # Local host and DhakaFLIX URL validation
  relay-config.ts          # Download and local stream URL helpers
  catalog-store.ts         # Catalog file reads with caching
  user-store.ts            # Watchlist and watch history (localStorage)
src-tauri/                 # Tauri v2 desktop shell (Rust)
  src/main.rs              # Starts the bundled local server and opens the window
  ui/index.html            # Startup loading screen
  tauri.conf.json          # Tauri app configuration
scripts/build-tauri.mjs    # Builds and copies the standalone server for Tauri
tests/                     # Unit tests for URL and host helpers
public/catalog/            # Static catalog snapshots
```

---

## Environment variables

Copy `.env.example` to `.env.local` and set your TMDb API key if you run catalog sync scripts or want your own trailer lookups. The app works without a key for basic browsing.

---

## License

See the repository license. DhakaFLIX is an unofficial interface and is not affiliated with DhakaFLIX or any ISP.
