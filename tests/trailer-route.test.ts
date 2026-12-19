import test from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

const originalKey = process.env.TMDB_API_KEY;
delete process.env.TMDB_API_KEY;
const { GET } = await import("../app/api/media/trailer/route");

test("trailer API rejects ambiguous years and types before enrichment", async () => {
  const invalidQueries = [
    "year=2024junk",
    "year=2023-02-29",
    "year=20.5",
    "year=999",
    "year=10000",
    "type=person",
    "type=",
  ];
  try {
    for (const query of invalidQueries) {
      const response = await GET(new NextRequest(
        `http://localhost/api/media/trailer?title=Example&${query}`
      ));
      assert.equal(response.status, 400, query);
    }

    const valid = await GET(new NextRequest(
      "http://localhost/api/media/trailer?title=Example&year=2024&type=movie"
    ));
    assert.equal(valid.status, 200);
    const payload = await valid.json();
    assert.equal(payload.found, false);
    assert.equal(payload.isSearchFallback, true);
  } finally {
    if (originalKey === undefined) delete process.env.TMDB_API_KEY;
    else process.env.TMDB_API_KEY = originalKey;
  }
});
