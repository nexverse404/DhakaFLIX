import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyMedia,
  detectQuality,
  isExtrasName,
  parseEpisodeNumber,
  parseSeasonNumber,
  qualityRank,
  resolutionFromText,
} from "../lib/media-classification";

test("movie titles containing Season or S3 are not series evidence", () => {
  for (const title of ["Wedding Season", "Killing Season", "Open Season 3", "Romeo S3"]) {
    assert.equal(
      classifyMedia({ category: "Hindi Movies", rawName: `${title} (2022) 720p`, title }),
      "movie",
      title
    );
  }
  assert.equal(classifyMedia({ category: "TV & Web Series", rawName: "Wedding Season" }), "series");
  assert.equal(classifyMedia({ rawName: "Show.S01E01.720p.mkv" }), "series");
  assert.equal(classifyMedia({ rawName: "Show.S01 E01.720p.mkv" }), "series");
  assert.equal(classifyMedia({ rawName: "Show.Episode 2.mkv" }), "series");
  assert.equal(classifyMedia({ rawName: "TVSeries.mkv" }), "series");
  assert.equal(classifyMedia({ rawName: "Show.S01E.720p" }), "unknown");
  assert.equal(classifyMedia({ rawName: "Movie.2024.1080p.mkv" }), "unknown");
  assert.equal(classifyMedia({ rawName: "Movie.2024.1080p.mkv", serverUrl: "http://172.16.50.14/Movies/Movie.2024.1080p.mkv" }), "movie");
  assert.equal(classifyMedia({ category: "Foreign Language Movies", rawName: "Black & White Episode 1: The Dawn of Assault (2012) 480p" }), "movie");
  assert.equal(classifyMedia({ category: "Foreign Language Movies", rawName: "5x2 (2004) (France)" }), "movie");
  assert.equal(classifyMedia({ category: "English Movies", rawName: "10x10 (2018) 720p [Dual Audio]" }), "movie");
  assert.equal(classifyMedia({ category: "Drama Movies", rawName: "Ordinary Drama" }), "movie");
});

test("quality tokens are bounded and unknown is not guessed", () => {
  assert.equal(resolutionFromText("Movie.DS4K.720p.mkv"), "720p");
  assert.equal(resolutionFromText("Movie.RM4K.mkv"), null);
  assert.equal(resolutionFromText("Movie.576p.mkv"), "576p");
  assert.equal(resolutionFromText("Movie.540p.mkv"), "540p");
  assert.equal(detectQuality("Movie.720p.DS4K.mkv", "", "1080p"), "720p");
  assert.equal(detectQuality("Movie.mkv", "/Movies/1080p/", "720p"), "1080p");
  assert.equal(detectQuality("Movie.mkv", "", ""), "Unknown");
  assert.equal(detectQuality("Movie.2160p.mkv", "", ""), "4K UHD");
  assert.ok(qualityRank("4K UHD") > qualityRank("1080p"));
  assert.ok(qualityRank("1080p") > qualityRank("720p"));
  assert.ok(qualityRank("540p") > qualityRank("480p"));
  assert.ok(qualityRank("576p") > qualityRank("540p"));
  assert.equal(qualityRank("Unknown"), 0);
});

test("season and episode parsers require structural evidence", () => {
  assert.equal(parseSeasonNumber("Season 02"), 2);
  assert.equal(parseSeasonNumber("Extras"), null);
  assert.equal(parseSeasonNumber("S01E01"), 1);
  assert.equal(parseSeasonNumber("S01E"), null);
  assert.equal(parseSeasonNumber("Show.1x03.mkv"), 1);
  assert.equal(parseEpisodeNumber("Show.S01E07.1080p.mkv"), 7);
  assert.equal(parseEpisodeNumber("Show.1x03.mkv"), 3);
  assert.equal(parseEpisodeNumber("Show.E07.mkv"), 7);
  assert.equal(parseEpisodeNumber("Show.07.mkv"), 7);
  assert.equal(parseEpisodeNumber("Show.1234.mkv"), null);
  assert.equal(parseEpisodeNumber("Show.S01E.720p"), null);
  assert.equal(parseEpisodeNumber("Trailer.mp4"), null);
  assert.equal(parseEpisodeNumber("Unnumbered.mkv"), null);
  assert.equal(isExtrasName("Extras/Trailer.mp4"), true);
  assert.equal(isExtrasName("Show.S01E01.mkv"), false);
});
