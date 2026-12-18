# DhakaFLIX core (pure Rust)

This crate contains dependency-light Rust code shared by the desktop app and
its maintenance tools. It does not require Node.js, Tauri, a database server,
or a hosted metadata API.

## Quota-free metadata snapshot

No hosted service can honestly promise unlimited TMDb-equivalent artwork,
plots, trailers, and episode data. This crate therefore uses a **local-first**
model:

1. The existing `public/catalog/*.json` snapshots remain the offline baseline.
2. Optionally download IMDb's official `title.basics.tsv.gz` and
   `title.ratings.tsv.gz` files from <https://datasets.imdbws.com/>.
3. Run the importer to stream only records matching the local catalog into an
   ignored `data/metadata/local.json` snapshot:

   ```bash
   cargo run --manifest-path crates/dhakaflix-core/Cargo.toml \
     --bin dhakaflix-metadata -- \
     --catalog public/catalog \
     --imdb-dir /path/to/imdb-downloads \
     --output data/metadata/local.json
   ```

4. Set `DHAKAFLIX_METADATA_PATH` to that file when running the desktop server,
   or place it at `data/metadata/local.json` in the development working
   directory. Lookups then need no network request and no API key.

The importer validates required TSV columns and streams both files with a
per-line bound. It retains catalog-title aliases for local search and imports a
title/year/media-type target only when exactly one distinct IMDb ID matches;
ambiguous remakes are left unmatched rather than selected arbitrarily. A
requested year never matches a record whose year is unknown.

IMDb's datasets are for **personal and non-commercial use**, are refreshed by
IMDb, and do not include plots or artwork. Review
<https://www.imdb.com/interfaces/> and IMDb's non-commercial license before
using or redistributing derived data. Do not commit the source TSVs or generated
snapshots. Existing catalog artwork remains subject to its original source
terms; this importer does not relicense it.

TMDb's official daily ID exports are another no-authentication bulk source, but
they contain IDs and limited attributes rather than full details. They are not
a drop-in replacement for posters, overviews, trailers, or seasons:
<https://developer.themoviedb.org/docs/daily-id-exports>.

## Classification

`media.rs` provides deterministic movie/series/unknown classification,
bounded resolution tokens, season/episode parsing, and extras detection. It
intentionally does not guess `720p`, treat `DS4K`/`RM4K` as 4K, or turn every
folder into a season. The browser has a small TypeScript counterpart because
React/WebView code cannot directly call this crate without an IPC boundary.
