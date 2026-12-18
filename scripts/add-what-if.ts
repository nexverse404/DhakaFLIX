import fs from "fs";
import path from "path";
import { catalogFileExists, readCategoryCatalog, writeCategoryCatalog } from "./catalog-io";

const TMDB_API_KEY = process.env.TMDB_API_KEY?.trim() || "";
const TMDB_BASE_URL = "https://api.themoviedb.org/3";
const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p";
const VIDEO_EXTENSIONS = /\.(mkv|mp4|avi|mov|wmv|m4v|webm)$/i;

const folderUrl = "http://172.16.50.10/DHAKA-FLIX-10/Anime%20%26%20Cartoon%20TV%20Series/Anime-TV%20Series%20%E2%99%A6%20%20T%20%20%E2%80%94%20%20Z/What%20If...%20%28TV%20Cartoon%202021%E2%80%932024%29%201080p/";
const folderName = "What If... (TV Cartoon 2021–2024) 1080p";

function formatBytes(input: string): string {
  const kbMatch = String(input || "").match(/([\d\.]+)\s*KB/i);
  if (kbMatch) {
    const kb = parseFloat(kbMatch[1]);
    if (kb >= 1024 * 1024) return (kb / (1024 * 1024)).toFixed(2) + " GB";
    return (kb / 1024).toFixed(0) + " MB";
  }
  return input || "";
}

function parseEpisodeNumber(fileName: string, defaultIdx: number): number {
  const sEpMatch = fileName.match(/s\d+[\.\-_ ]?e(\d+)/i) || fileName.match(/\b\d+x(\d+)\b/i);
  if (sEpMatch) return parseInt(sEpMatch[1], 10);

  const epMatch = fileName.match(/(?:ep|episode)[\.\-_ ]?(\d+)/i);
  if (epMatch) return parseInt(epMatch[1], 10);

  const singleEMatch = fileName.match(/[\.\-_\s]E(\d{1,3})[\.\-_\s]/i);
  if (singleEMatch) return parseInt(singleEMatch[1], 10);

  const isolatedNum = fileName.match(/[\.\-_\s](\d{1,3})(?:v\d+)?\.(?:mkv|mp4|avi|m4v|webm|mov|ts|wmv)$/i);
  if (isolatedNum) return parseInt(isolatedNum[1], 10);

  const bracketedNum = fileName.match(/[\.\-_\s](\d{1,3})(?:v\d+)?\s*(?:\[|\()/i);
  if (bracketedNum) return parseInt(bracketedNum[1], 10);

  return defaultIdx;
}

async function fetchH5aiDirectory(urlStr: string) {
  try {
    const res = await fetch(urlStr, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return [];
    const html = await res.text();
    const regex = /<td class="fb-n"><a href="([^"]+)">([^<]+)<\/a><\/td><td class="fb-d">([^<]*)<\/td><td class="fb-s">([^<]*)<\/td>/g;
    const matches = [...html.matchAll(regex)];

    return matches
      .filter((m) => m[2] !== "Parent Directory")
      .map((m) => {
        const href = new URL(m[1], urlStr).href;
        const name = m[2];
        const date = m[3];
        const size = m[4];
        const isFolder = !size && href.endsWith("/");
        return { href, name, date, size, isFolder };
      });
  } catch (e) {
    console.error("fetchH5aiDirectory error:", e);
    return [];
  }
}

async function main() {
  if (!TMDB_API_KEY) {
    throw new Error("Remote enrichment is disabled. Set TMDB_API_KEY explicitly or use the local Rust metadata importer; no catalog files were changed.");
  }
  console.log("=== Indexing 'What If...?' TV Series ===");

  // 1. Fetch Show details from TMDb
  console.log("1. Fetching show metadata from TMDb...");
  const tmdbSearchUrl = `${TMDB_BASE_URL}/search/tv?api_key=${TMDB_API_KEY}&query=${encodeURIComponent("What If...?")}&first_air_date_year=2021&language=en-US`;
  const searchRes = await fetch(tmdbSearchUrl);
  const searchData = await searchRes.json();
  const showMatch = searchData.results?.[0];

  if (!showMatch) {
    throw new Error("Could not find What If...? on TMDb!");
  }

  const showId = showMatch.id;
  const showTitle = showMatch.name || "What If...?";
  const poster = showMatch.poster_path ? `${TMDB_IMAGE_BASE}/w500${showMatch.poster_path}` : `${folderUrl}a_AL_.jpg`;
  const backdrop = showMatch.backdrop_path ? `${TMDB_IMAGE_BASE}/w1280${showMatch.backdrop_path}` : undefined;
  const overview = showMatch.overview;
  const rating = showMatch.vote_average ? Number(showMatch.vote_average.toFixed(1)) : 8.0;

  console.log(`✓ TMDb Show Match: ${showTitle} (ID: ${showId}, Rating: ${rating})`);

  // 2. Fetch Seasons from BDIX Server 10
  console.log("2. Fetching seasons & files from BDIX Server 10...");
  const rootItems = await fetchH5aiDirectory(folderUrl);
  const seasonFolders = rootItems.filter((i) => i.isFolder && /season|s\d+/i.test(i.name));

  seasonFolders.sort((a, b) => {
    const numA = parseInt(a.name.match(/\d+/)?.[0] || "0", 10);
    const numB = parseInt(b.name.match(/\d+/)?.[0] || "0", 10);
    return numA - numB;
  });

  const seasons: any[] = [];

  for (let sIdx = 0; sIdx < seasonFolders.length; sIdx++) {
    const sf = seasonFolders[sIdx];
    const sNumMatch = sf.name.match(/\d+/);
    const sNum = sNumMatch ? parseInt(sNumMatch[0], 10) : sIdx + 1;

    console.log(`  Scanning ${sf.name} (Season ${sNum})...`);

    // Fetch TMDb season episodes for episode metadata enrichment
    let tmdbEps: any[] = [];
    try {
      const tmdbSeasonUrl = `${TMDB_BASE_URL}/tv/${showId}/season/${sNum}?api_key=${TMDB_API_KEY}`;
      const tmdbSeasonRes = await fetch(tmdbSeasonUrl);
      if (tmdbSeasonRes.ok) {
        const tmdbSeasonData = await tmdbSeasonRes.json();
        tmdbEps = tmdbSeasonData.episodes || [];
      }
    } catch (err) {
      console.warn(`  Warning: Could not fetch TMDb season ${sNum} details`);
    }

    const subFiles = await fetchH5aiDirectory(sf.href);
    const videoFiles = subFiles.filter((f) => !f.isFolder && VIDEO_EXTENSIONS.test(f.name));

    videoFiles.sort((a, b) => {
      const epA = parseEpisodeNumber(a.name, 0);
      const epB = parseEpisodeNumber(b.name, 0);
      return epA !== epB ? epA - epB : a.name.localeCompare(b.name, undefined, { numeric: true });
    });

    const episodes = videoFiles.map((vf, idx) => {
      const epNum = parseEpisodeNumber(vf.name, idx + 1);
      const tmdbEp = tmdbEps.find((e: any) => e.episode_number === epNum);

      return {
        id: Buffer.from(vf.href).toString("base64url"),
        episodeNumber: epNum,
        seasonNumber: sNum,
        title: tmdbEp?.name || `Episode ${epNum}`,
        overview: tmdbEp?.overview || "",
        still: tmdbEp?.still_path ? `${TMDB_IMAGE_BASE}/w500${tmdbEp.still_path}` : null,
        voteAverage: tmdbEp?.vote_average ? Number(tmdbEp.vote_average.toFixed(1)) : undefined,
        fileName: vf.name,
        streamUrl: vf.href,
        fileSize: formatBytes(vf.size),
        date: vf.date || tmdbEp?.air_date || "2024-12-29",
      };
    });

    console.log(`  ✓ Season ${sNum}: ${episodes.length} episodes indexed`);

    seasons.push({
      seasonNumber: sNum,
      seasonName: sf.name,
      folderUrl: sf.href,
      episodes,
    });
  }

  const totalEpisodes = seasons.reduce((acc, s) => acc + s.episodes.length, 0);
  const id = Buffer.from(folderUrl).toString("base64url");

  const whatIfCartoonItem = {
    id,
    title: showTitle,
    rawName: folderName,
    year: 2021,
    quality: "1080p",
    serverUrl: folderUrl,
    sourceServer: "Server 10",
    category: "Anime & Cartoon TV Series",
    poster,
    backdrop,
    overview,
    rating,
    modifiedDate: "2024-12-29 20:24",
    seasons,
    totalSeasons: seasons.length,
    totalEpisodes,
  };

  const whatIfTvItem = {
    ...whatIfCartoonItem,
    category: "TV & Web Series",
  };

  console.log(`\nSuccessfully constructed What If...? item: ${seasons.length} seasons, ${totalEpisodes} episodes.`);

  // 3. Update public/catalog/cartoonTv.json & data/catalog/cartoonTv.json
  const cartoonCatalogPaths = [
    path.join(process.cwd(), "public", "catalog", "cartoonTv.json"),
    path.join(process.cwd(), "data", "catalog", "cartoonTv.json"),
  ];

  for (const catalogPath of cartoonCatalogPaths) {
    if (!fs.existsSync(catalogPath)) continue;
    console.log(`Updating ${catalogPath}...`);
    const data = JSON.parse(fs.readFileSync(catalogPath, "utf-8"));

    // Remove if already present (to avoid duplication)
    data.items = (data.items || []).filter(
      (i: any) =>
        i.id !== id &&
        i.serverUrl?.toLowerCase().replace(/\/+$/, "") !== folderUrl.toLowerCase().replace(/\/+$/, "") &&
        !/^what\s*if/i.test(i.title || "")
    );

    // Prepend to front of items list
    data.items.unshift(whatIfCartoonItem);
    data.total = data.items.length;

    fs.writeFileSync(catalogPath, JSON.stringify(data), "utf-8");
    console.log(`✓ Updated ${path.basename(catalogPath)} (${data.items.length} total items)`);
  }

  // 4. Update public/catalog & data/catalog tvSeries
  const tvCatalogDirs = [
    path.join(process.cwd(), "public", "catalog"),
    path.join(process.cwd(), "data", "catalog"),
  ];

  for (const catalogDir of tvCatalogDirs) {
    if (!catalogFileExists(catalogDir, "tvSeries")) continue;
    console.log(`Updating ${catalogDir}/tvSeries...`);
    const data = readCategoryCatalog(catalogDir, "tvSeries");

    // Remove if matching folderUrl or same "What If...?" title
    data.items = (data.items || []).filter(
      (i: any) =>
        i.id !== id &&
        i.serverUrl?.toLowerCase().replace(/\/+$/, "") !== folderUrl.toLowerCase().replace(/\/+$/, "") &&
        i.title?.toLowerCase() !== "what if...?"
    );

    // Prepend to front of items list
    data.items.unshift(whatIfTvItem);
    data.total = data.items.length;

    writeCategoryCatalog(catalogDir, "tvSeries", data);
    console.log(`✓ Updated tvSeries (${data.items.length} total items)`);
  }

  // 5. Update public/catalog/home.json & data/catalog/home.json
  const homeCatalogPaths = [
    path.join(process.cwd(), "public", "catalog", "home.json"),
    path.join(process.cwd(), "data", "catalog", "home.json"),
  ];

  for (const homePath of homeCatalogPaths) {
    if (!fs.existsSync(homePath)) continue;
    console.log(`Updating ${homePath}...`);
    const homeData = JSON.parse(fs.readFileSync(homePath, "utf-8"));

    // Add to spotlight (at the beginning)
    if (Array.isArray(homeData.spotlight)) {
      homeData.spotlight = homeData.spotlight.filter(
        (i: any) => i.id !== id && i.serverUrl?.toLowerCase().replace(/\/+$/, "") !== folderUrl.toLowerCase().replace(/\/+$/, "") && i.title?.toLowerCase() !== "what if...?"
      );
      homeData.spotlight.unshift(whatIfCartoonItem);
      if (homeData.spotlight.length > 5) {
        homeData.spotlight = homeData.spotlight.slice(0, 5);
      }
    }

    // Add to TV & Web Series section
    if (Array.isArray(homeData.sections)) {
      const tvSec = homeData.sections.find((s: any) => s.id === "tvSeries");
      if (tvSec) {
        tvSec.items = (tvSec.items || []).filter(
          (i: any) => i.id !== id && i.serverUrl?.toLowerCase().replace(/\/+$/, "") !== folderUrl.toLowerCase().replace(/\/+$/, "") && i.title?.toLowerCase() !== "what if...?"
        );
        tvSec.items.unshift(whatIfTvItem);
        if (tvSec.items.length > 24) {
          tvSec.items = tvSec.items.slice(0, 24);
        }
        tvSec.total = (tvSec.total || 0) + 1;
      }

      // If cartoonTv section exists in home, update it too
      const cartoonSec = homeData.sections.find((s: any) => s.id === "cartoonTv");
      if (cartoonSec) {
        cartoonSec.items = (cartoonSec.items || []).filter(
          (i: any) => i.id !== id && i.serverUrl?.toLowerCase().replace(/\/+$/, "") !== folderUrl.toLowerCase().replace(/\/+$/, "") && i.title?.toLowerCase() !== "what if...?"
        );
        cartoonSec.items.unshift(whatIfCartoonItem);
        if (cartoonSec.items.length > 24) {
          cartoonSec.items = cartoonSec.items.slice(0, 24);
        }
        cartoonSec.total = (cartoonSec.total || 0) + 1;
      }
    }

    homeData.updatedAt = new Date().toISOString();
    fs.writeFileSync(homePath, JSON.stringify(homeData), "utf-8");
    console.log(`✓ Updated ${path.basename(homePath)} successfully`);
  }

  console.log("\n=== Finished Adding 'What If...?' TV Series ===");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
