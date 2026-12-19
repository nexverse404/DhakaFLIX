import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dhakaflix-remote-metadata-test-"));
process.env.DHAKAFLIX_METADATA_PATH = path.join(directory, "missing.json");
process.env.TMDB_API_KEY = "test-key";
const tmdb = await import("../lib/tmdb");

test("remote records and trailer matches are validated fail-closed", async () => {
  const oldFetch = globalThis.fetch;
  const requests: string[] = [];
  let searchResults: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/videos")) {
      return Response.json({ results: [{
        site: "YouTube",
        type: "Trailer",
        official: true,
        key: "abc123",
        name: "Official trailer",
      }] });
    }
    return Response.json({ results: searchResults });
  };

  try {
    searchResults = [
      {
        id: 1,
        media_type: "movie",
        title: "Valid Movie",
        release_date: "2024-02-29",
        vote_average: 7.2,
        unexpected: "not part of the validated shape",
      },
      { id: "2", media_type: "movie", title: "Bad ID" },
      { id: 3, media_type: "movie", title: 42 },
      { id: 4, media_type: "tv", name: "Wrong forced type" },
      { id: 5, media_type: "movie", title: "Bad date", release_date: "2024junk" },
      { id: 6, media_type: "movie", title: "Bad rating", vote_average: 11 },
    ];
    const list = await tmdb.getMetadataList("/movie/popular?page=1", "movie");
    assert.equal(list.source, "tmdb-live");
    assert.equal(list.results.length, 1);
    assert.equal(list.results[0].title, "Valid Movie");
    assert.equal(tmdb.getMediaYear(list.results[0]), 2024);
    assert.equal("unexpected" in list.results[0], false);

    searchResults = [
      { id: 11, media_type: "movie", title: "Exact Movie", release_date: "2024" },
      { id: 12, media_type: "movie", title: "Exact Movie Extended", release_date: "2024" },
    ];
    const trailer = await tmdb.getTrailer("Exact Movie", 2024, "movie");
    assert.equal(trailer.found, true);
    assert.equal(trailer.key, "abc123");
    assert.ok(requests.some((url) => new URL(url).pathname === "/3/movie/11/videos"));

    const requestCount = requests.length;
    searchResults = [
      { id: 21, media_type: "movie", title: "Ambiguous Movie", release_date: "2024" },
      { id: 22, media_type: "movie", title: "Ambiguous Movie", release_date: "2024" },
    ];
    const ambiguous = await tmdb.getTrailer("Ambiguous Movie", 2024, "movie");
    assert.equal(ambiguous.found, false);
    assert.equal(ambiguous.isSearchFallback, true);
    assert.equal(requests.length, requestCount + 1);
  } finally {
    globalThis.fetch = oldFetch;
    delete process.env.TMDB_API_KEY;
    delete process.env.DHAKAFLIX_METADATA_PATH;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
