import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("catalog IDs require canonical base64url and a validated DhakaFLIX URL", async () => {
  const originalDirectory = process.cwd();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dhakaflix-catalog-security-"));
  const catalogDirectory = path.join(directory, "public", "catalog");
  fs.mkdirSync(catalogDirectory, { recursive: true });

  const externalUrl = "http://example.com/Movies/Example.2024.1080p.mkv";
  const externalItem = {
    id: "external-id",
    serverUrl: externalUrl,
    title: "External row",
  };
  fs.writeFileSync(path.join(catalogDirectory, "home.json"), JSON.stringify({
    sections: Array.from({ length: 10 }, (_, index) => ({
      items: index === 0 ? [externalItem] : [],
    })),
  }));

  try {
    process.chdir(directory);
    const { findCatalogMovieById } = await import("../lib/catalog-store");
    const externalId = Buffer.from(externalUrl).toString("base64url");
    assert.equal(await findCatalogMovieById(externalId), null,
      "a matching snapshot row must not make an external URL trusted");

    let validUrl = "http://172.16.50.199/Unknown/Example.2024.1080p.mkv";
    while (Buffer.from(validUrl).toString("base64url").length % 4 === 0) {
      validUrl += "x";
    }
    const canonical = Buffer.from(validUrl).toString("base64url");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = canonical.length - 1;
    const noncanonical = canonical.slice(0, last) +
      alphabet[alphabet.indexOf(canonical[last]) ^ 1];
    assert.deepEqual(Buffer.from(noncanonical, "base64url"), Buffer.from(validUrl),
      "the fixture must exercise Node's lenient trailing-bit decoding");
    assert.equal(await findCatalogMovieById(noncanonical), null);

    const padded = Buffer.from(validUrl).toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    assert.ok(padded.endsWith("="));
    const synthesized = await findCatalogMovieById(padded);
    assert.equal(synthesized?.serverUrl, validUrl);
    assert.equal(synthesized?.sourceServer, "Unknown");
  } finally {
    process.chdir(originalDirectory);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
