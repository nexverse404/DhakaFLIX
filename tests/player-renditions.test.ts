import test from "node:test";
import assert from "node:assert/strict";
import { resolutionHeight } from "../lib/media-classification";
import { buildPlayerRenditions } from "../lib/player-renditions";

const episode = (quality: string, name = `${quality}.mkv`) => ({
  streamUrl: `https://media.test/${name}`,
  quality,
  fileName: name,
});

test("resolution heights come only from explicit quality evidence", () => {
  assert.equal(resolutionHeight("Show.S01E01.2160p.mkv"), 2160);
  assert.equal(resolutionHeight("Show.S01E01.1080p.mkv"), 1080);
  assert.equal(resolutionHeight("Show.S01E01.720p.mkv"), 720);
  assert.equal(resolutionHeight("Show.S01E01.576p.mkv"), 576);
  assert.equal(resolutionHeight("Show.S01E01.mkv"), null);
  assert.equal(resolutionHeight("Show.RM4K.mkv"), null);
});

test("one encode and an unknown selected resolution keep the single-source path", () => {
  const selected = episode("1080p", "Show.S01E01.1080p.mkv");
  assert.deepEqual(buildPlayerRenditions(selected, [selected]), []);
  assert.deepEqual(
    buildPlayerRenditions(
      { streamUrl: selected.streamUrl, fileName: "Show.S01E01.mkv" },
      [selected, episode("720p", "Show.S01E01.720p.mkv")]
    ),
    []
  );
  assert.deepEqual(buildPlayerRenditions({ ...selected, streamUrl: "" }, [selected]), []);
});

test("distinct real resolutions form a sorted ladder and preserve the clicked default", () => {
  const high = episode("1080p", "Show.S01E01.1080p.mkv");
  const low = episode("720p", "Show.S01E01.720p.mkv");
  const lowest = episode("480p", "Show.S01E01.480p.mkv");
  assert.deepEqual(buildPlayerRenditions(low, [high, low, lowest]), [
    { streamUrl: high.streamUrl, label: "1080p", height: 1080, selected: false },
    { streamUrl: low.streamUrl, label: "720p", height: 720, selected: true },
    { streamUrl: lowest.streamUrl, label: "480p", height: 480, selected: false },
  ]);
});

test("duplicate heights and repeated URLs cannot become surprise Auto switches", () => {
  const selected = episode("1080p", "Show.S01E01.1080p.mkv");
  const sameHeight = episode("Full HD 1080p", "Show.S01E01.1080p.alternate.mkv");
  const low = episode("720p", "Show.S01E01.720p.mkv");
  const ladder = buildPlayerRenditions(selected, [
    selected,
    sameHeight,
    low,
    low,
    { streamUrl: "", quality: "480p", fileName: "blank.mkv" },
    { streamUrl: "https://media.test/unknown.mkv", quality: "Unknown", fileName: "unknown.mkv" },
  ]);
  assert.equal(ladder.length, 2);
  assert.equal(ladder[0].streamUrl, selected.streamUrl);
  assert.equal(ladder[0].selected, true);
  assert.equal(ladder[1].streamUrl, low.streamUrl);
});

test("filename resolution wins over a conflicting stale catalog label", () => {
  const selected = {
    streamUrl: "https://media.test/actual-720",
    quality: "1080p",
    fileName: "Movie.720p.mkv",
  };
  const high = episode("1080p", "Movie.1080p.mkv");
  const ladder = buildPlayerRenditions(selected, [selected, high]);
  assert.deepEqual(ladder.map((rendition) => rendition.height), [1080, 720]);
  assert.equal(ladder[1].selected, true);
});

test("filename resolution evidence produces clear labels when catalog labels are generic", () => {
  const selected = { streamUrl: "https://media.test/high", quality: "Unknown", fileName: "Movie.2160p.mkv" };
  const low = { streamUrl: "https://media.test/low", quality: "HD", fileName: "Movie.720p.mkv" };
  const ladder = buildPlayerRenditions(selected, [selected, low]);
  assert.deepEqual(ladder.map((rendition) => rendition.height), [2160, 720]);
  assert.equal(ladder[0].label, "4K UHD");
  assert.equal(ladder[1].label, "720p");
});
