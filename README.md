# DhakaFLIX 🍿

<p align="center">
  <img src="public/logo.svg" alt="DhakaFLIX Logo" width="110" />
</p>

<p align="center">
  <strong>An open-source media browser for users whose ISP provides access to DhakaFLIX BDIX servers.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Next.js-16.5-black?style=for-the-badge&logo=next.js" alt="Next.js" />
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

The desktop app runs on the user's PC. It ships a static Next.js frontend and a local Rust server inside the app, so the installed app does not need Node.js or an internet connection. It has a built-in video player for MKV, MP4, HEVC, AV1, and other common formats. VLC is not used.

- The Rust server runs on a free `127.0.0.1` port. It serves the frontend and the desktop API routes (catalog, search, movie details, trailers, and the local proxy).
- Folder lists and video playback go through local-only routes on the same PC (`/api/local/list` and `/api/local/stream`). These routes reject requests from public hosts.
- The built-in player uses [movi-player](https://www.npmjs.com/package/movi-player) (FFmpeg WASM + WebCodecs). The wasm file is served locally from `public/movi.wasm`.
- Downloads link directly to the original DhakaFLIX file URL.
- Windows uses the WebView2 runtime that comes with Windows 10/11. If it is missing, the Windows installer downloads it.

Requirements on the PC:

- A connection to the BDIX network (`172.16.50.x`)

Requirements to build from source:

- [Node.js](https://nodejs.org) 20 or newer (build tool only; not needed to run the app)
- [Rust](https://rustup.rs) 1.92 or newer and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS

Commands:

```bash
npm install
npm run tauri:dev     # Run the desktop app in development
npm run tauri:build   # Build the desktop installer
```

Desktop release builds for Windows and Linux are available through the
**Build Desktop Apps** GitHub Actions workflow. Run the workflow manually, push
a `v*` tag, or push a `release:` commit to `master` to create a draft installer
release for both platforms. The workflow keeps only the current release tag and
draft release.

### 2. Web / Vercel (catalog only)

The web build builds and runs on Vercel without any changes. On public hosts, DhakaFLIX shows the catalog details only. Watch, download, and stream actions are hidden. Vercel cannot reach the private `172.16.50.x` BDIX network, so streaming is available only in the desktop app or on `http://localhost:3000` on a PC in the BDIX network.

```bash
npm run build
```

---

## Features

- Browse a static catalog of movies and TV series from `public/catalog/*.json`
- Search across all catalog sections with instant suggestions
- Movie and series detail pages using existing catalog artwork plus optional local metadata snapshots
- Local-first search with no API key; optional, explicitly configured TMDb enrichment
- Watchlist and watch history stored in the browser (`localStorage`)
- Built-in desktop player with Range-based seeking and a configurable 64 MiB buffer cap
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
| `npm run build:tauri` | Build the static frontend into `src-tauri/web` for the desktop app |
| `npm run tauri:build` | Build the Tauri desktop installer |
| `npm run sync` | Rebuild the static catalog snapshots from DhakaFLIX (needs BDIX access) |

Rust checks for the pure-Rust core/importer and desktop shell:

```bash
cargo test --manifest-path crates/dhakaflix-core/Cargo.toml
cargo clippy --manifest-path crates/dhakaflix-core/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path crates/dhakaflix-core/Cargo.toml --check
cd src-tauri
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

---

## Project structure

```
app/
  api/                     # Web/Vercel API routes (desktop uses the Rust routes)
    dhakaflix/catalog/     # Paginated catalog snapshots (home + categories)
    search/                # Catalog search
    media/                 # Movie details, trailer, TMDb lists
    local/list/            # Local-only DhakaFLIX folder listing proxy
    local/stream/[...path] # Local-only video stream proxy with Range support
  movie/                   # Movie and series details page (/movie?id=...)
  page.tsx                 # Home, category grid, and search page
components/                # Header, hero slider, rails, cards, built-in player
lib/
  app-mode.ts              # Detects the desktop app / localhost mode
  dhakaflix-client.ts      # Client-side folder and episode scanning
  local-proxy.ts           # Local host and DhakaFLIX URL validation
  relay-config.ts          # Download and local stream URL helpers
  catalog-store.ts         # Catalog file reads with caching (web build)
  catalog-types.ts         # Shared catalog item type
  media-classification.ts  # Bounded quality/season/episode parsing
  user-store.ts            # Watchlist and watch history (localStorage)
crates/dhakaflix-core/     # Pure-Rust classification and local metadata importer
src-tauri/                 # Tauri v2 desktop shell (Rust)
  src/main.rs              # Starts the local Rust server and opens the window
  src/server.rs            # Static file server and API routes
  src/catalog.rs           # Catalog reads, search, and movie lookup
  src/proxy.rs             # Local folder listing and Range stream proxy
  src/tmdb.rs              # Local-first metadata and optional TMDb fallback
  ui/index.html            # Startup loading screen
  web/                     # Generated static frontend (ignored by git)
  tauri.conf.json          # Tauri app configuration
scripts/build-tauri.mjs    # Builds the static Next.js export for Tauri
tests/                     # Unit tests for URL and host helpers
public/catalog/            # Static catalog snapshots
```

---

## Quota-free, local-first metadata

No hosted service can honestly promise unlimited TMDb-equivalent plots, artwork, trailers, and episode data. DhakaFLIX therefore keeps the existing `public/catalog/*.json` snapshots as its offline baseline and never requires an API key for catalog browsing or local search.

An optional pure-Rust importer can create a small local snapshot from IMDb's official bulk TSV datasets:

```bash
# Download title.basics.tsv.gz and title.ratings.tsv.gz from datasets.imdbws.com first.
cargo run --manifest-path crates/dhakaflix-core/Cargo.toml \
  --bin dhakaflix-metadata -- \
  --catalog public/catalog \
  --imdb-dir /path/to/imdb-downloads \
  --output data/metadata/local.json
```

Set `DHAKAFLIX_METADATA_PATH` to that file, or place it at `data/metadata/local.json` in the development working directory. The importer streams the source files, validates their columns, retains catalog-title aliases, and excludes ambiguous title/year matches. It does not invent missing years, plots, artwork, or runtime values.

**License limitation:** IMDb datasets are for personal and non-commercial use and do not include plots or artwork. Review <https://www.imdb.com/interfaces/> before importing, bundling, or redistributing derived data. Source TSVs and generated snapshots are ignored by Git; do not commit them unless the applicable license explicitly permits it.

`TMDB_API_KEY` is an optional server-side remote fallback, never a public client variable or a credential embedded in source. Without it, metadata requests stay local and trailer requests return a YouTube search link. Metadata list API responses include `source` and `isLive`; a local fallback is explicitly labeled `local-snapshot`, not live TMDb trending/popular data. See `crates/dhakaflix-core/README.md` for more detail.

---

## License

See the repository license. DhakaFLIX is an unofficial interface and is not affiliated with DhakaFLIX or any ISP.
