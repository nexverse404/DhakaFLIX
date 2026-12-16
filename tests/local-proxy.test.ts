import test from "node:test";
import assert from "node:assert/strict";
import {
  guessVideoContentType,
  isLocalRequestHost,
  parseDhakaUrl,
} from "../lib/local-proxy";
import {
  buildLocalListUrl,
  buildLocalStreamUrl,
  getDirectDownloadUrl,
  unwrapStreamUrl,
} from "../lib/relay-config";

test("isLocalRequestHost accepts loopback hosts only", () => {
  assert.equal(isLocalRequestHost("localhost:3000"), true);
  assert.equal(isLocalRequestHost("127.0.0.1:3456"), true);
  assert.equal(isLocalRequestHost("[::1]:3000"), true);
  assert.equal(isLocalRequestHost("dhakaflix.vercel.app"), false);
  assert.equal(isLocalRequestHost("localhost.example.com"), false);
  assert.equal(isLocalRequestHost(null), false);
});

test("parseDhakaUrl accepts only http 172.16.50.x URLs", () => {
  assert.equal(
    parseDhakaUrl("http://172.16.50.14/DHAKA-FLIX-14/Movie/movie.mkv")?.hostname,
    "172.16.50.14"
  );
  assert.equal(parseDhakaUrl("https://172.16.50.14/file.mkv"), null);
  assert.equal(parseDhakaUrl("http://172.16.51.14/file.mkv"), null);
  assert.equal(parseDhakaUrl("http://172.16.50.999/file.mkv"), null);
  assert.equal(parseDhakaUrl("http://172.16.50.0/file.mkv"), null);
  assert.equal(parseDhakaUrl("http://user:pass@172.16.50.14/file.mkv"), null);
  assert.equal(parseDhakaUrl("http://example.com/file.mkv"), null);
  assert.equal(parseDhakaUrl(null), null);
});

test("guessVideoContentType maps common video extensions", () => {
  assert.equal(guessVideoContentType("movie.mkv"), "video/x-matroska");
  assert.equal(guessVideoContentType("clip.MP4"), "video/mp4");
  assert.equal(guessVideoContentType("notes.txt"), null);
  assert.equal(guessVideoContentType("no-extension"), null);
});

test("stream URLs unwrap and stay on DhakaFLIX", () => {
  const wrapped = "http://localhost:3000/api/stream?url=http%3A%2F%2F172.16.50.14%2FMovie%2Fmovie.mkv";
  assert.equal(unwrapStreamUrl(wrapped), "http://172.16.50.14/Movie/movie.mkv");
  assert.equal(
    getDirectDownloadUrl("http://172.16.50.14/Movie/movie.mkv"),
    "http://172.16.50.14/Movie/movie.mkv"
  );
});

test("local list and stream URLs use same-origin proxy routes", () => {
  const folder = "http://172.16.50.14/DHAKA-FLIX-14/Movie (2025)/";
  assert.equal(
    buildLocalListUrl(folder),
    `/api/local/list?url=${encodeURIComponent(folder)}`
  );

  const file = "http://172.16.50.14/DHAKA-FLIX-14/Movie (2025)/Movie.2025.1080p.mkv";
  assert.equal(
    buildLocalStreamUrl(file),
    `/api/local/stream/${encodeURIComponent("Movie.2025.1080p.mkv")}?url=${encodeURIComponent(file)}`
  );
});
