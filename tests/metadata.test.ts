import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("local metadata works without a key and does not invent missing fields", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dhakaflix-metadata-test-"));
  const snapshotPath = path.join(directory, "local.json");
  fs.writeFileSync(snapshotPath, JSON.stringify({
    source: "test",
    titles: [{
      imdbId: "tt0000001",
      title: "Local Movie",
      catalogTitles: ["Local Alias"],
      mediaType: "movie",
      rating: 7.2,
      runtimeMinutes: 101,
    }, {
      imdbId: "tt0000002",
      title: "İSTANBUL",
      mediaType: "movie",
    }, {
      title: 42,
      mediaType: "movie",
    }, {
      title: "Bad Year",
      year: "2024",
      mediaType: "movie",
    }, {
      title: "Bad ID",
      tmdbId: -4,
      mediaType: "movie",
    }],
  }));
  const oldPath = process.env.DHAKAFLIX_METADATA_PATH;
  const oldKey = process.env.TMDB_API_KEY;
  const oldFetch = globalThis.fetch;
  process.env.DHAKAFLIX_METADATA_PATH = snapshotPath;
  delete process.env.TMDB_API_KEY;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error("network must not be used");
  };

  try {
    // Import after setting the environment so this test cannot inherit a key.
    const tmdb = await import("../lib/tmdb");
    const results = await tmdb.searchLocalMetadata("Local Movie", undefined, "movie");
    assert.equal(results.length, 1);
    assert.equal(results[0].runtime, 101);
    assert.equal(results[0].isLocal, true);
    assert.ok(results[0].id < 0);
    assert.equal((await tmdb.searchLocalMetadata("Local Alias", undefined, "movie")).length, 1);
    assert.equal((await tmdb.searchLocalMetadata("istanbul", undefined, "movie")).length, 1);
    assert.equal((await tmdb.searchLocalMetadata("Local Movie", 2024, "movie")).length, 0);
    assert.equal((await tmdb.searchLocalMetadata("Local Alias", 2024, "movie")).length, 0);
    const list = await tmdb.getMetadataList("/movie/popular?page=1", "movie");
    assert.equal(list.source, "local-snapshot");
    assert.equal(list.results.length, 2);
    assert.equal(tmdb.getMediaYear(results[0]), undefined);
    assert.equal((await tmdb.searchLocalMetadata("Bad")).length, 0);
    assert.equal(tmdb.getMediaYear({ id: 1, media_type: "movie", release_date: "2024-02-29" }), 2024);
    assert.equal(tmdb.getMediaYear({ id: 1, media_type: "movie", release_date: "2023-02-29" }), undefined);
    assert.equal(tmdb.getMediaYear({ id: 1, media_type: "movie", release_date: "2024junk" }), undefined);
    assert.equal(tmdb.getMediaYear({ id: 1, media_type: "tv", release_date: "2024" }), undefined);
    assert.equal(tmdb.formatMediaDuration({ ...results[0], runtime: undefined }), "Runtime unknown");
    assert.equal(tmdb.formatMediaDuration({ ...results[0], media_type: "tv" }), "Series");
    const trailer = await tmdb.getTrailer("Local Movie", undefined, "movie");
    assert.equal(trailer.found, false);
    assert.equal(trailer.isSearchFallback, true);
    assert.match(trailer.youtubeSearchUrl, /youtube\.com\/results/);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldPath === undefined) delete process.env.DHAKAFLIX_METADATA_PATH;
    else process.env.DHAKAFLIX_METADATA_PATH = oldPath;
    if (oldKey === undefined) delete process.env.TMDB_API_KEY;
    else process.env.TMDB_API_KEY = oldKey;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
