import test from "node:test";
import assert from "node:assert/strict";
import { normalizeWatchHistory } from "../lib/user-store";

test("history migration keeps catalog identity and deduplicates numbered episodes", () => {
  const result = normalizeWatchHistory([
    {
      id: "show-catalog-id",
      title: "Show",
      isSeries: true,
      seasonNumber: 1,
      episodeNumber: 2,
      quality: "720p",
      watchedAt: 10,
    },
    {
      id: "show-catalog-id",
      title: "Show",
      isSeries: true,
      seasonNumber: 1,
      episodeNumber: 2,
      quality: "1080p",
      watchedAt: 20,
    },
    { id: "movie-catalog-id", title: "Movie", year: null, watchedAt: 5 },
  ]);

  assert.equal(result.length, 2);
  assert.equal(result[0].id, "show-catalog-id:S1E2");
  assert.equal(result[0].catalogId, "show-catalog-id");
  assert.equal(result[0].quality, "1080p");
  assert.equal(result[1].id, "movie-catalog-id");
  assert.equal(result[1].year, null);
});

test("history migration preserves unknown episodes and uses stream identity", () => {
  const streamUrl = "http://172.16.50.14/Show/Unnumbered.mkv";
  const migrated = normalizeWatchHistory([
    {
      id: "show-catalog-id",
      title: "Show",
      isSeries: true,
      seasonNumber: 1,
      episodeNumber: null,
      videoUrl: streamUrl,
      watchedAt: 1,
    },
  ]);
  assert.equal(migrated.length, 1);
  assert.equal(migrated[0].episodeNumber, null);
  assert.equal(
    migrated[0].id,
    `show-catalog-id:unnumbered:${encodeURIComponent(streamUrl)}`
  );

  const current = normalizeWatchHistory([migrated[0]]);
  assert.equal(current[0].id, migrated[0].id);
  assert.equal(current[0].episodeNumber, null);
});

test("history normalization rejects malformed rows and caps retained items", () => {
  const rows = Array.from({ length: 25 }, (_, index) => ({
    id: `movie-${index}`,
    title: `Movie ${index}`,
    watchedAt: index,
  }));
  const result = normalizeWatchHistory([null, ...rows]);
  assert.equal(result.length, 20);
  assert.equal(result[0].id, "movie-24");
  assert.equal(result.some((item) => item.id === "movie-0"), false);
});
