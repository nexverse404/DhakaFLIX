import test from "node:test";
import assert from "node:assert/strict";
import {
  createLocalStreamHeaders,
  guessVideoContentType,
  isLocalRequestHost,
  localStreamFileName,
  parseDhakaUrl,
  shouldForwardAcceptRanges,
} from "../lib/local-proxy";
import {
  fetchDhakaWithValidatedRedirects,
  readLimitedListing,
} from "../lib/local-proxy";
import {
  buildLocalDownloadUrl,
  buildLocalListUrl,
  buildLocalStreamUrl,
  unwrapStreamUrl,
} from "../lib/relay-config";

test("isLocalRequestHost accepts loopback hosts only", () => {
  assert.equal(isLocalRequestHost("localhost:3000"), true);
  assert.equal(isLocalRequestHost("127.0.0.1:3456"), true);
  assert.equal(isLocalRequestHost("[::1]:3000"), true);
  assert.equal(isLocalRequestHost("dhakaflix.vercel.app"), false);
  assert.equal(isLocalRequestHost("localhost.example.com"), false);
  assert.equal(isLocalRequestHost("[::1].example.com"), false);
  assert.equal(isLocalRequestHost("[::1]evil"), false);
  assert.equal(isLocalRequestHost("[localhost]:3000"), false);
  assert.equal(isLocalRequestHost("localhost:"), false);
  assert.equal(isLocalRequestHost("localhost:65536"), false);
  assert.equal(isLocalRequestHost("::1"), false);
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

test("ignored Range responses do not advertise random access", () => {
  assert.equal(shouldForwardAcceptRanges("bytes=100-", 200), false);
  assert.equal(shouldForwardAcceptRanges("bytes=100-", 206), true);
  assert.equal(shouldForwardAcceptRanges("bytes=100-", 416), true);
  assert.equal(shouldForwardAcceptRanges(null, 200), true);
});

test("stream headers preserve framing and sanitize ignored ranges", () => {
  const target = new URL("http://172.16.50.14/Movie/My%20Movie.mkv");
  const partial = new Response(null, {
    status: 206,
    headers: {
      "Content-Length": "1",
      "Content-Range": "bytes 0-0/1000",
      "Accept-Ranges": "bytes",
    },
  });
  const partialHeaders = createLocalStreamHeaders(partial, target, "bytes=0-0");
  assert.equal(partialHeaders.get("content-length"), "1");
  assert.equal(partialHeaders.get("content-range"), "bytes 0-0/1000");
  assert.equal(partialHeaders.get("accept-ranges"), "bytes");
  assert.equal(partialHeaders.get("content-type"), "video/x-matroska");

  const ignored = new Response(null, {
    status: 200,
    headers: {
      "Content-Length": "1000",
      "Content-Range": "bytes 0-0/*",
      "Accept-Ranges": "bytes",
    },
  });
  const ignoredHeaders = createLocalStreamHeaders(ignored, target, "bytes=0-0", true);
  assert.equal(ignoredHeaders.get("content-length"), "1000");
  assert.equal(ignoredHeaders.get("content-range"), null);
  assert.equal(ignoredHeaders.get("accept-ranges"), null);
  assert.match(ignoredHeaders.get("content-disposition") || "", /My%20Movie\.mkv/);
  assert.equal(localStreamFileName("/bad%"), "bad%");
  assert.equal(localStreamFileName("/"), "video");

  const staleFullResponse = createLocalStreamHeaders(new Response(null, {
    status: 200,
    headers: { "Content-Range": "bytes 0-0/1000", "Accept-Ranges": "bytes" },
  }), target, null);
  assert.equal(staleFullResponse.get("content-range"), null);
  assert.equal(staleFullResponse.get("accept-ranges"), "bytes");
});

test("stream URLs unwrap and stay on DhakaFLIX", () => {
  const wrapped = "http://localhost:3000/api/stream?url=http%3A%2F%2F172.16.50.14%2FMovie%2Fmovie.mkv";
  assert.equal(unwrapStreamUrl(wrapped), "http://172.16.50.14/Movie/movie.mkv");
  assert.equal(
    unwrapStreamUrl("http://172.16.50.14/Movie/movie.mkv"),
    "http://172.16.50.14/Movie/movie.mkv"
  );
  // Escaped characters in the file path must not be decoded a second time.
  const encodedFile =
    "http://localhost:3000/api/local/stream/x.mkv?url=http%3A%2F%2F172.16.50.14%2FMovie%2520%282025%29%2Fmy%2520file.mkv";
  assert.equal(
    unwrapStreamUrl(encodedFile),
    "http://172.16.50.14/Movie%20(2025)/my%20file.mkv"
  );
});

test("proxy redirects are revalidated and listings are byte capped", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(null, {
      status: 302,
      headers: { Location: "http://example.com/steal" },
    });
  };
  try {
    await assert.rejects(
      fetchDhakaWithValidatedRedirects(new URL("http://172.16.50.14/start")),
      /allowed subnet/
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const large = new Uint8Array(2 * 1024 * 1024 + 1);
  await assert.rejects(
    readLimitedListing(new Response(large)),
    /too large/
  );
});

test("local list and stream URLs use same-origin proxy routes", () => {
  const folder = "http://172.16.50.14/DHAKA-FLIX-14/Movie (2025)/";
  assert.equal(
    buildLocalListUrl(folder),
    `/api/local/list?url=${encodeURIComponent(folder)}`
  );

  const file = "http://172.16.50.14/DHAKA-FLIX-14/Movie (2025)/Movie.2025.1080p.mkv";
  const streamUrl = `/api/local/stream/${encodeURIComponent("Movie.2025.1080p.mkv")}?url=${encodeURIComponent(file)}`;
  assert.equal(buildLocalStreamUrl(file), streamUrl);
  assert.equal(buildLocalDownloadUrl(file), `${streamUrl}&download=1`);
});
