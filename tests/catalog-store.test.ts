import test from "node:test";
import assert from "node:assert/strict";
import {
  findCatalogMovieById,
  normalizeCatalogUrl,
  uniqueCatalogMatch,
} from "../lib/catalog-store";

const item = (id: string, serverUrl: string, title = "Example") => ({
  id,
  serverUrl,
  title,
});

test("catalog URL normalization preserves path case and ignores trailing slashes", () => {
  assert.equal(
    normalizeCatalogUrl("HTTP://172.16.50.14/Movies/Example/"),
    normalizeCatalogUrl("http://172.16.50.14/Movies/Example")
  );
  assert.notEqual(
    normalizeCatalogUrl("http://172.16.50.14/Movies/Example"),
    normalizeCatalogUrl("http://172.16.50.14/movies/example")
  );
});

test("catalog identity deduplicates repeats but rejects conflicting rows", () => {
  const original = item("id-1", "http://172.16.50.14/Movies/Example/");
  const repeated = item("id-1", "http://172.16.50.14/Movies/Example", "example");
  assert.equal(uniqueCatalogMatch([original, repeated]), original);
  assert.equal(uniqueCatalogMatch([
    original,
    item("id-1", "http://172.16.50.14/Movies/Other/"),
  ]), null);
  assert.equal(uniqueCatalogMatch([
    original,
    item("id-2", original.serverUrl),
  ]), null);
  assert.equal(uniqueCatalogMatch([
    original,
    item("id-1", original.serverUrl, "Different"),
  ]), null);
  assert.equal(uniqueCatalogMatch([original, item("id-2", "http://172.16.50.14/Movies/Other/")]), null);
});

test("direct synthesis rejects external URLs and does not invent unknown labels", async () => {
  const external = Buffer.from("https://example.com/Movies/Example.2024.1080p.mkv").toString("base64url");
  assert.equal(await findCatalogMovieById(external), null);

  const unknown = Buffer.from("http://172.16.50.199/Unknown/Example.2024.1080p.mkv").toString("base64url");
  const synthesized = await findCatalogMovieById(unknown);
  assert.equal(synthesized?.sourceServer, "Unknown");
  assert.equal(synthesized?.category, "Unknown");
  assert.equal(synthesized?.quality, "1080p");
});
