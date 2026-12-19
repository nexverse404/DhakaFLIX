import test from "node:test";
import assert from "node:assert/strict";
import type { DhakaEpisode, DhakaSeason } from "../lib/dhakaflix";
import {
  initialEpisodeSelection,
  reconcileRefreshedSelection,
} from "../lib/episode-refresh";

function episode(
  seasonNumber: number,
  episodeNumber: number | null,
  id: string,
  streamUrl = `https://media.test/${id}.mkv`
): DhakaEpisode {
  return {
    id,
    seasonNumber,
    episodeNumber,
    title: episodeNumber === null ? "Unnumbered" : `Episode ${episodeNumber}`,
    fileName: `${id}.mkv`,
    streamUrl,
  };
}

function season(seasonNumber: number, episodes: DhakaEpisode[]): DhakaSeason {
  return {
    seasonNumber,
    seasonName: `Season ${seasonNumber}`,
    folderUrl: `https://media.test/season-${seasonNumber}/`,
    episodes,
  };
}

test("initial selection uses the first season containing episodes", () => {
  const empty = season(1, []);
  const second = season(2, [episode(2, 1, "old-1")]);
  assert.deepEqual(initialEpisodeSelection([empty, second]), {
    seasonNumber: 2,
    episode: second.episodes[0],
  });
  assert.deepEqual(initialEpisodeSelection([]), { seasonNumber: null, episode: null });
});

test("refresh preserves logical S/E selection when live IDs and ordering change", () => {
  const oldSelected = episode(2, 4, "old-4");
  const freshSelected = episode(2, 4, "new-4");
  freshSelected.variants = [{
    id: "variant-720",
    quality: "720p",
    fileName: "Show.S02E04.720p.mkv",
    streamUrl: "https://media.test/Show.S02E04.720p.mkv",
  }];
  const refreshed = [
    season(1, [episode(1, 1, "new-1-1")]),
    season(2, [episode(2, 1, "new-2-1"), freshSelected]),
  ];
  const result = reconcileRefreshedSelection(refreshed, {
    seasonNumber: 2,
    episode: oldSelected,
  });
  assert.equal(result.seasonNumber, 2);
  assert.equal(result.episode, freshSelected);
  assert.equal(result.episode?.variants?.[0].quality, "720p");
});

test("refresh retains the active season when no episode was explicitly selected", () => {
  const active = season(3, [episode(3, 2, "new-3-2")]);
  const result = reconcileRefreshedSelection(
    [season(1, [episode(1, 1, "new-1-1")]), active],
    { seasonNumber: 3, episode: null }
  );
  assert.equal(result.seasonNumber, 3);
  assert.equal(result.episode, active.episodes[0]);
});

test("a removed episode falls back inside its season before another season", () => {
  const ownSeason = season(2, [episode(2, 1, "new-2-1")]);
  const result = reconcileRefreshedSelection(
    [season(1, [episode(1, 1, "new-1-1")]), ownSeason],
    { seasonNumber: 2, episode: episode(2, 9, "removed-2-9") }
  );
  assert.equal(result.seasonNumber, 2);
  assert.equal(result.episode, ownSeason.episodes[0]);
});

test("a removed season moves both tab and episode to the first playable season", () => {
  const fallback = season(3, [episode(3, 1, "new-3-1")]);
  const result = reconcileRefreshedSelection(
    [season(1, []), fallback],
    { seasonNumber: 2, episode: episode(2, 4, "removed-2-4") }
  );
  assert.equal(result.seasonNumber, 3);
  assert.equal(result.episode, fallback.episodes[0]);
});

test("unnumbered episodes use stable stream URLs rather than guessing by position", () => {
  const selected = episode(1, null, "old-unnumbered", "https://media.test/special.mkv");
  const fresh = episode(1, null, "new-unnumbered", "https://media.test/special.mkv");
  const result = reconcileRefreshedSelection(
    [season(1, [episode(1, null, "other", "https://media.test/other.mkv"), fresh])],
    { seasonNumber: 1, episode: selected }
  );
  assert.equal(result.episode, fresh);
});

test("an empty refresh clears the episode without inventing a season", () => {
  assert.deepEqual(
    reconcileRefreshedSelection([], {
      seasonNumber: 4,
      episode: episode(4, 1, "old-4-1"),
    }),
    { seasonNumber: 4, episode: null }
  );
});
