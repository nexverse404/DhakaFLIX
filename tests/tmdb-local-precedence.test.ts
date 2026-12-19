import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("trailer enrichment is filtered, local-first, and never uses synthetic IDs", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dhakaflix-trailer-local-"));
  const snapshot = path.join(directory, "local.json");
  fs.writeFileSync(snapshot, JSON.stringify({ titles: [
    { title: "Synthetic Local", year: 2024, mediaType: "movie" },
    { title: "Linked Local", tmdbId: 555, year: 2024, mediaType: "movie" },
    { title: "Other Year", year: 2020, mediaType: "movie" },
    { title: "Partial Local Extended", year: 2024, mediaType: "movie" },
  ] }));
  process.env.DHAKAFLIX_METADATA_PATH = snapshot;
  process.env.TMDB_API_KEY = "test-key";
  const tmdb = await import("../lib/tmdb");

  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  const remote: Record<string, Record<string, unknown>> = {
    "Synthetic Local": { id: 101, media_type: "movie", title: "Synthetic Local", release_date: "2024" },
    "Other Year": { id: 102, media_type: "movie", title: "Other Year", release_date: "2024" },
    "Partial Local": { id: 103, media_type: "movie", title: "Partial Local", release_date: "2024" },
  };
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    if (url.pathname.endsWith("/videos")) {
      return Response.json({ results: [{
        site: "YouTube",
        type: "Trailer",
        official: true,
        key: "abc123",
        name: "Official trailer",
      }] });
    }
    const query = url.searchParams.get("query") || "";
    return Response.json({ results: remote[query] ? [remote[query]] : [] });
  };

  try {
    const synthetic = await tmdb.getTrailer("Synthetic Local", 2024, "movie");
    assert.equal(synthetic.found, false);
    assert.equal(requests.length, 0, "remote data must not override an exact local record");

    const linked = await tmdb.getTrailer("Linked Local", 2024, "movie");
    assert.equal(linked.found, true);
    assert.deepEqual(requests, ["/3/movie/555/videos"]);

    const otherYear = await tmdb.getTrailer("Other Year", 2024, "movie");
    assert.equal(otherYear.found, true, "an unrelated local year must not block a remote match");
    assert.deepEqual(requests.slice(1), ["/3/search/multi", "/3/movie/102/videos"]);

    const requestCount = requests.length;
    const partial = await tmdb.getTrailer("Partial Local", 2024, "movie");
    assert.equal(partial.found, false);
    assert.equal(requests.length, requestCount, "a partial local match must fail closed");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.TMDB_API_KEY;
    delete process.env.DHAKAFLIX_METADATA_PATH;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
