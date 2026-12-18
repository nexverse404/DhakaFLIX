import test from "node:test";
import assert from "node:assert/strict";
import {
  parseH5aiDirectory,
  resolveClientSeasons,
} from "../lib/dhakaflix-client";

function row(name: string, href: string, size = "", date = "2026-01-01"): string {
  return `<tr class="row"><td data-x="1" class="fb-n extra"><a class="link" href="${href}"><span>${name}</span></a></td><td class="fb-d">${date}</td><td class="fb-s">${size}</td></tr>`;
}

function listing(rows: string[]): string {
  return `<html><table>${rows.join("")}</table></html>`;
}

function installTestWindow(): () => void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    value: { location: new URL("http://localhost:3000/") },
    configurable: true,
    writable: true,
  });
  return () => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  };
}

test("h5ai parser accepts extra classes and nested markup", () => {
  const entries = parseH5aiDirectory(
    listing([
      row("Parent Directory", "../"),
      row("Season 1", "/Show/Season%201/"),
      row("Show.S01E01.1080p.mkv", "/Show/Season%201/Show.S01E01.1080p.mkv", "1.2 GB"),
    ]),
    "http://172.16.50.14/Show/"
  );
  assert.equal(entries.length, 2);
  assert.equal(entries[0].name, "Season 1");
  assert.equal(entries[0].isFolder, true);
  assert.equal(entries[1].isFolder, false);
  assert.equal(entries[1].size, "1.2 GB");
});

test("scanner excludes extras, groups variants, and preserves unknown episode numbers", async () => {
  const root = "http://172.16.50.14/Show-%RANDOM%/";
  const uniqueRoot = root.replace("%RANDOM%", String(Date.now()));
  const season = `${uniqueRoot}Season%201/`;
  const extras = `${uniqueRoot}Extras/`;
  const pages = new Map<string, string>([
    [uniqueRoot, listing([
      row("Season 1", season),
      row("Extras", extras),
    ])],
    [season, listing([
      row("Show.S01E01.720p.mkv", `${season}Show.S01E01.720p.mkv`, "700 MB"),
      row("Show.S01E01.1080p.mkv", `${season}Show.S01E01.1080p.mkv`, "1.5 GB"),
      row("Show.S01E02.720p.mkv", `${season}Show.S01E02.720p.mkv`, "710 MB"),
      row("Unnumbered.mkv", `${season}Unnumbered.mkv`, "600 MB"),
      row("Trailer.mp4", `${season}Trailer.mp4`, "20 MB"),
    ])],
    [extras, listing([row("Trailer.mp4", `${extras}Trailer.mp4`, "20 MB")])],
  ]);
  const requested: string[] = [];
  const originalFetch = globalThis.fetch;
  const restoreWindow = installTestWindow();
  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const raw = String(input);
    const url = new URL(raw, "http://localhost:3000/");
    const target = url.pathname === "/api/local/list"
      ? url.searchParams.get("url") || ""
      : url.href;
    requested.push(target);
    const body = pages.get(target);
    return body === undefined
      ? new Response("not found", { status: 404 })
      : new Response(body, { status: 200, headers: { "Content-Type": "text/html" } });
  };

  try {
    const seasons = await resolveClientSeasons({
      id: "show",
      title: "Show",
      rawName: "Show (TV Series 2024)",
      year: 2024,
      quality: "1080p",
      serverUrl: uniqueRoot,
      sourceServer: "Server 14",
      category: "TV & Web Series",
      poster: "",
      modifiedDate: "2024",
      seasons: [],
    });
    assert.equal(seasons.length, 1);
    assert.equal(seasons[0].seasonNumber, 1);
    assert.equal(seasons[0].episodes.length, 3);
    const first = seasons[0].episodes.find((episode) => episode.episodeNumber === 1);
    assert.ok(first);
    assert.equal(first.variants?.length, 2);
    assert.equal(first.quality, "1080p");
    const second = seasons[0].episodes.find((episode) => episode.episodeNumber === 2);
    assert.ok(second);
    const unnumbered = seasons[0].episodes.find((episode) => episode.episodeNumber === null);
    assert.ok(unnumbered);
    assert.equal(unnumbered.title, "Unnumbered video");
    assert.equal(seasons.some((season) => season.seasonNumber === 101), false);
    assert.equal(requested.includes(extras), false);
    assert.equal(seasons[0].episodes.some((episode) => episode.fileName === "Trailer.mp4"), false);
  } finally {
    globalThis.fetch = originalFetch;
    restoreWindow();
  }
});

test("scanner retains root videos without inventing a season", async () => {
  const root = `http://172.16.50.14/Root-${Date.now()}/`;
  const season = `${root}Season%201/`;
  const pages = new Map<string, string>([
    [root, listing([
      row("Season 1", season),
      row("Show.S01E02.1080p.mkv", `${root}Show.S01E02.1080p.mkv`, "1 GB"),
      row("RootUnknown.mkv", `${root}RootUnknown.mkv`, "600 MB"),
    ])],
    [season, listing([
      row("Show.S01E01.1080p.mkv", `${season}Show.S01E01.1080p.mkv`, "1 GB"),
    ])],
  ]);
  const originalFetch = globalThis.fetch;
  const restoreWindow = installTestWindow();
  globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(String(input), "http://localhost:3000/");
    const target = url.pathname === "/api/local/list"
      ? url.searchParams.get("url") || ""
      : url.href;
    const body = pages.get(target);
    return body === undefined
      ? new Response("not found", { status: 404 })
      : new Response(body, { status: 200, headers: { "Content-Type": "text/html" } });
  };

  try {
    const seasons = await resolveClientSeasons({
      id: "root-show",
      title: "Root Show",
      rawName: "Root Show (TV Series)",
      year: 2024,
      quality: "Unknown",
      serverUrl: root,
      sourceServer: "Server 14",
      category: "TV & Web Series",
      poster: "",
      modifiedDate: "Unknown",
      seasons: [],
    });
    assert.equal(seasons.length, 2);
    const known = seasons.find((item) => item.seasonNumber === 1);
    assert.ok(known);
    assert.deepEqual(known.episodes.map((episode) => episode.episodeNumber), [1, 2]);
    const unknown = seasons.find((item) => item.seasonNumber === null);
    assert.ok(unknown);
    assert.equal(unknown.seasonName, "Unknown season");
    assert.equal(unknown.episodes.length, 1);
    assert.equal(unknown.episodes[0].episodeNumber, null);
    assert.equal(unknown.episodes[0].seasonNumber, null);
  } finally {
    globalThis.fetch = originalFetch;
    restoreWindow();
  }
});
