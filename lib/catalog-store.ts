import fs from "fs";
import path from "path";
import { parseFolderTitle } from "./dhakaflix";
import { classifyMedia } from "./media-classification";
import { searchLocalMetadata, getPosterUrl, getBackdropUrl } from "./tmdb";

function isSeriesItem(item: any): boolean {
  return classifyMedia({
    category: item.category,
    serverUrl: item.serverUrl,
    rawName: item.rawName || item.videoFileName,
    title: item.title,
    hasSnapshotSeasons: Array.isArray(item.seasons) && item.seasons.length > 0,
  }) === "series";
}

const CATEGORY_KEY_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

const categoryCache = new Map<string, { data: any; loadedAt: number }>();
const categoryInFlight = new Map<string, Promise<any | null>>();
const homeInFlight = { current: null as Promise<any | null> | null };
const CACHE_TTL = 30 * 60 * 1000; // 30 minutes
const MAX_CATALOG_FILE_BYTES = 32 * 1024 * 1024;
const MAX_CATALOG_TOTAL_BYTES = 128 * 1024 * 1024;
const CATALOG_READ_CHUNK_BYTES = 64 * 1024;

async function readJsonSnapshot(
  filePath: string
): Promise<{ data: any; bytes: number } | null> {
  const handle = await fs.promises.open(filePath, "r").catch(() => null);
  if (!handle) return null;
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    // Read one byte beyond the limit so growth during the read is detected.
    while (total <= MAX_CATALOG_FILE_BYTES) {
      const chunk = Buffer.allocUnsafe(
        Math.min(CATALOG_READ_CHUNK_BYTES, MAX_CATALOG_FILE_BYTES + 1 - total)
      );
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > MAX_CATALOG_FILE_BYTES) return null;
    const raw = Buffer.concat(chunks, total);
    return { data: JSON.parse(raw.toString("utf8")), bytes: total };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function getCatalogDir(): string {
  const publicPath = path.join(process.cwd(), "public", "catalog");
  if (fs.existsSync(publicPath)) return publicPath;
  const dataPath = path.join(process.cwd(), "data", "catalog");
  if (fs.existsSync(dataPath)) return dataPath;
  return publicPath;
}

/**
 * Fast search across modular catalog files on demand without ever loading 35k items at once.
 */
export async function searchModularCatalog(query: string, maxResults = 36): Promise<any[]> {
  const cleanQ = query.trim().toLowerCase();
  if (!cleanQ) return [];

  const tokens = cleanQ.split(/\s+/).filter(Boolean);
  const isMatch = (item: any): boolean => {
    const t = (item.title || "").toLowerCase();
    const r = (item.rawName || "").toLowerCase();
    const y = String(item.year || "");
    const combined = `${t} ${r} ${y}`;
    if (combined.includes(cleanQ)) return true;
    return tokens.every((tok) => combined.includes(tok));
  };

  const results: any[] = [];
  const seen = new Set<string>();

  // 1. Check Home catalog first (covers curated trending items in ~1ms)
  const home = await getHomeCatalog();
  if (home?.sections) {
    for (const sec of home.sections) {
      for (const item of sec.items || []) {
        const idKey = item.id || item.serverUrl;
        if (seen.has(idKey)) continue;
        if (isMatch(item)) {
          seen.add(idKey);
          results.push(item);
        }
      }
    }
  }

  // 2. Search main sections in priority order
  const prioritySections = ["tvSeries", "koreanTv", "cartoonTv", "movies1080p", "hindi", "imdb250", "southDubbed", "animation1080p", "documentary", "foreign", "kolkata"];
  for (const catKey of prioritySections) {
    const catalog = await getCategoryCatalog(catKey);
    if (!catalog?.items) continue;
    for (const item of catalog.items) {
      const idKey = item.id || item.serverUrl;
      if (seen.has(idKey)) continue;
      if (isMatch(item)) {
        seen.add(idKey);
        results.push(item);
        if (results.length >= maxResults * 2) break;
      }
    }
    if (results.length >= maxResults * 2) break;
  }

  // Rank exact title matches and prefix matches to the top
  results.sort((a, b) => {
    const aTitle = (a.title || "").toLowerCase();
    const bTitle = (b.title || "").toLowerCase();

    const aExact = aTitle === cleanQ;
    const bExact = bTitle === cleanQ;
    if (aExact && !bExact) return -1;
    if (!aExact && bExact) return 1;

    const aStarts = aTitle.startsWith(cleanQ);
    const bStarts = bTitle.startsWith(cleanQ);
    if (aStarts && !bStarts) return -1;
    if (!aStarts && bStarts) return 1;

    // Prioritize items with HD posters
    const aHasPoster = Boolean(a.poster && !a.poster.endsWith("a_AL_.jpg"));
    const bHasPoster = Boolean(b.poster && !b.poster.endsWith("a_AL_.jpg"));
    if (aHasPoster && !bHasPoster) return -1;
    if (!aHasPoster && bHasPoster) return 1;

    return 0;
  });

  return results.slice(0, maxResults);
}

/**
 * Reads one category snapshot from dir. Large catalogs are split into
 * `{key}-part1.json`, `{key}-part2.json`, ... shards so no single static asset
 * exceeds the 25 MiB Cloudflare Workers file limit.
 */
async function readCategoryFile(dir: string, categoryKey: string): Promise<any | null> {
  if (!CATEGORY_KEY_PATTERN.test(categoryKey)) return null;
  const singlePath = path.join(dir, `${categoryKey}.json`);
  const single = await readJsonSnapshot(singlePath);
  if (single) return single.data;

  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    return null;
  }

  const prefix = `${categoryKey}-part`;
  const shards = entries
    .map((name) => {
      if (!name.startsWith(prefix) || !name.endsWith(".json")) return null;
      const partNumber = Number(name.slice(prefix.length, -5));
      return Number.isInteger(partNumber) && partNumber > 0 ? { name, partNumber } : null;
    })
    .filter((entry): entry is { name: string; partNumber: number } => entry !== null)
    .sort((a, b) => a.partNumber - b.partNumber);

  if (shards.length === 0) return null;
  // Never silently combine a partial or duplicate shard sequence.
  for (let index = 0; index < shards.length; index += 1) {
    if (shards[index].partNumber !== index + 1) return null;
  }

  let base: any = null;
  const items: any[] = [];
  let totalBytes = 0;
  for (const shard of shards) {
    const snapshot = await readJsonSnapshot(path.join(dir, shard.name));
    if (!snapshot) return null;
    totalBytes += snapshot.bytes;
    if (totalBytes > MAX_CATALOG_TOTAL_BYTES) return null;
    const part = snapshot.data;
    if (!part || typeof part !== "object" || !Array.isArray(part.items)) return null;
    if (!base) base = part;
    for (const item of part.items) items.push(item);
  }

  return { ...base, items, total: items.length };
}

/**
 * Loads a modular category JSON from data/catalog/{categoryKey}.json on demand.
 * Cached in memory so subsequent reads take 0ms.
 */
export async function getCategoryCatalog(categoryKey: string): Promise<any | null> {
  if (!CATEGORY_KEY_PATTERN.test(categoryKey)) return null;
  const cached = categoryCache.get(categoryKey);
  if (cached && Date.now() - cached.loadedAt < CACHE_TTL) {
    return cached.data;
  }

  // Share one disk read and parse when several requests ask for the same file.
  const pending = categoryInFlight.get(categoryKey);
  if (pending) return pending;

  const task = loadCategoryCatalog(categoryKey).finally(() => {
    categoryInFlight.delete(categoryKey);
  });
  categoryInFlight.set(categoryKey, task);
  return task;
}

async function loadCategoryCatalog(categoryKey: string): Promise<any | null> {
  try {
    const data = await readCategoryFile(getCatalogDir(), categoryKey);
    if (data) {
      categoryCache.set(categoryKey, { data, loadedAt: Date.now() });
      return data;
    }
  } catch {
    // A malformed or missing category is reported to its caller below.
  }

  // Never substitute a different category: doing so mislabels WWE, TV
  // snapshots, and unknown categories as unrelated movies or series.
  return null;
}

/**
 * Loads the curated Home payload (home.json: ~274KB).
 * Eliminates loading the 47MB snapshot when opening the Home page!
 */
export const ALL_HOME_CATEGORIES = [
  { id: "movies1080p", title: "Latest 1080p Releases" },
  { id: "tvSeries", title: "Popular TV & Web Series" },
  { id: "koreanTv", title: "Korean TV & Web Series" },
  { id: "cartoonTv", title: "Anime & Cartoon TV Series" },
  { id: "hindi", title: "Hindi & Bollywood" },
  { id: "imdb250", title: "IMDb Top 250" },
  { id: "documentary", title: "Documentaries & Docuseries" },
  { id: "southDubbed", title: "South Hindi Dubbed" },
  { id: "southMovies", title: "South Indian Movies" },
  { id: "kolkata", title: "Kolkata Bangla" },
  { id: "animation1080p", title: "Animation (1080p)" },
  { id: "foreign", title: "Foreign Language Cinema" },
  { id: "movies720p", title: "English Movies (720p)" },
  { id: "animation", title: "Animation Classics" },
  { id: "movies3D", title: "3D Movies" },
];

/**
 * Loads the curated Home payload.
 * Guarantees all categories have curated rails rendered on the homepage.
 */
export async function getHomeCatalog(): Promise<any | null> {
  const cached = categoryCache.get("home");
  if (cached && Date.now() - cached.loadedAt < CACHE_TTL) {
    return cached.data;
  }

  if (homeInFlight.current) return homeInFlight.current;
  const task = loadHomeCatalog().finally(() => {
    homeInFlight.current = null;
  });
  homeInFlight.current = task;
  return task;
}

async function loadHomeCatalog(): Promise<any | null> {
  const filePath = path.join(getCatalogDir(), "home.json");
  const snapshot = await readJsonSnapshot(filePath);
  const data = snapshot?.data;
  if (data?.sections && data.sections.length >= 10) {
    categoryCache.set("home", { data, loadedAt: Date.now() });
    return data;
  }

  // Synthesize dynamically from modular category files if home.json is missing or partial
  const sections: any[] = [];
  for (const cat of ALL_HOME_CATEGORIES) {
    const catData = await getCategoryCatalog(cat.id);
    if (catData?.items?.length) {
      sections.push({
        id: cat.id,
        title: cat.title,
        total: catData.items.length,
        items: catData.items.slice(0, 24),
      });
    }
  }

  // An empty fallback is not a successful home catalog. Let the route/UI
  // report that no local snapshot is available instead of caching a fake home.
  if (sections.length === 0) return null;

  const firstItems = sections[0]?.items || [];
  const candidateSpotlight = firstItems.filter((i: any) => i.backdrop);
  const spotlight = (candidateSpotlight.length >= 3 ? candidateSpotlight : firstItems).slice(0, 5);

  const fallbackData = {
    updatedAt: new Date().toISOString(),
    spotlight,
    sections,
  };

  categoryCache.set("home", { data: fallbackData, loadedAt: Date.now() });
  return fallbackData;
}

/**
 * Find a specific TV series item from data/catalog/tvSeries.json
 */
export async function findTvSeriesItem(url?: string, title?: string): Promise<any | null> {
  const catKeys = ["tvSeries", "koreanTv", "cartoonTv"];
  const cleanT = (s?: string) =>
    (s || "")
      .toLowerCase()
      .replace(/[\(\[]?tv\s+(?:mini\s+)?series[^\)\]]*[\)\]]?/gi, "")
      .replace(/\b(1080p|720p|2160p|4k)\b/gi, "")
      .trim();

  const normUrl = url ? url.toLowerCase().replace(/\/+$/, "") : "";
  const normTitle = cleanT(title);

  const catalogs: any[] = [];
  for (const catKey of catKeys) {
    const tvCatalog = await getCategoryCatalog(catKey);
    if (tvCatalog?.items && Array.isArray(tvCatalog.items)) {
      catalogs.push(tvCatalog.items);
    }
  }

  // Pass 1: Exact serverUrl match across all series catalogs
  if (normUrl) {
    for (const items of catalogs) {
      for (const item of items) {
        if (item.serverUrl) {
          const itemUrl = item.serverUrl.toLowerCase().replace(/\/+$/, "");
          if (itemUrl === normUrl) return item;
        }
      }
    }

    // Pass 2: URL inclusion match
    for (const items of catalogs) {
      for (const item of items) {
        if (item.serverUrl) {
          const itemUrl = item.serverUrl.toLowerCase().replace(/\/+$/, "");
          if (normUrl.includes(itemUrl) || itemUrl.includes(normUrl)) return item;
        }
      }
    }
  }

  // Pass 3: Exact title match
  if (normTitle) {
    for (const items of catalogs) {
      for (const item of items) {
        if (item.title) {
          const itemClean = cleanT(item.title);
          if (itemClean === normTitle && isSeriesItem(item)) return item;
        }
      }
    }

    // Pass 4: Fuzzy / inclusion title match
    if (normTitle.length >= 3) {
      for (const items of catalogs) {
        for (const item of items) {
          if (item.title) {
            const itemClean = cleanT(item.title);
            if ((itemClean.includes(normTitle) || normTitle.includes(itemClean)) && isSeriesItem(item)) return item;
          }
        }
      }
    }
  }

  return null;
}

/**
 * Global snapshot item lookup for direct streams (movies and series)
 */
export async function findCatalogStreamItem(url?: string, title?: string): Promise<any | null> {
  if (!url && !title) return null;

  // 1. Check TV Series if url or title looks like a series
  const isSeries = classifyMedia({
    serverUrl: url,
    title,
    rawName: title,
    hasSnapshotSeasons: false,
  }) === "series";

  if (isSeries) {
    const tvItem = await findTvSeriesItem(url, title);
    if (tvItem) return tvItem;
  }

  // 2. Check Home items first (fast ~250 items scan)
  const home = await getHomeCatalog();
  if (home?.sections) {
    const normUrl = url ? url.toLowerCase().replace(/\/+$/, "") : "";
    const normTitle = title ? title.toLowerCase().trim() : "";
    for (const sec of home.sections) {
      for (const item of sec.items || []) {
        if (normUrl && item.serverUrl && item.serverUrl.toLowerCase().replace(/\/+$/, "") === normUrl) {
          return item;
        }
        if (normTitle && item.title && item.title.toLowerCase().trim() === normTitle) {
          return item;
        }
      }
    }
  }

  // 3. Fallback to movies1080p, hindi, foreign
  const priorityCategories = ["movies1080p", "hindi", "movies720p", "foreign", "southDubbed", "animation1080p"];
  const normUrl = url ? url.toLowerCase().replace(/\/+$/, "") : "";
  const normTitle = title ? title.toLowerCase().trim() : "";

  for (const cat of priorityCategories) {
    const catalog = await getCategoryCatalog(cat);
    if (!catalog?.items) continue;
    for (const item of catalog.items) {
      if (normUrl && item.serverUrl && item.serverUrl.toLowerCase().replace(/\/+$/, "") === normUrl) {
        return item;
      }
      if (normTitle && item.title && item.title.toLowerCase().trim() === normTitle) {
        return item;
      }
    }
  }

  return null;
}

/**
 * Resolves a CatalogMovie by its ID (base64url folder URL or catalog item ID).
 * Instant in-memory cache lookup (<2ms) across home and all category catalogs,
 * with resilient fallback to base64url URL decoding.
 */
export async function findCatalogMovieById(id: string): Promise<any | null> {
  if (!id) return null;
  let decodedId = id.trim();
  try {
    decodedId = decodeURIComponent(id).trim();
  } catch {
    // Keep the raw id when it contains a malformed percent escape.
  }

  // 1. Check Home catalog first (fastest, covers all spotlight and top rows)
  const home = await getHomeCatalog();
  if (home?.sections) {
    for (const sec of home.sections) {
      for (const item of sec.items || []) {
        if (item.id === decodedId || item.id === id) {
          return item;
        }
      }
    }
  }

  // 2. Decode base64url if applicable
  let decodedUrl = "";
  try {
    const buf = Buffer.from(decodedId, "base64url");
    const str = buf.toString("utf-8");
    if (str.startsWith("http://") || str.startsWith("https://")) {
      decodedUrl = str;
    }
  } catch {}

  const normDecodedUrl = decodedUrl ? decodedUrl.toLowerCase().replace(/\/+$/, "") : "";

  // 3. Search main sections in priority order
  const prioritySections = [
    "tvSeries",
    "koreanTv",
    "cartoonTv",
    "movies1080p",
    "hindi",
    "imdb250",
    "documentary",
    "southDubbed",
    "southMovies",
    "kolkata",
    "animation1080p",
    "foreign",
    "movies720p",
    "animation",
    "movies3D",
  ];

  for (const catKey of prioritySections) {
    const catalog = await getCategoryCatalog(catKey);
    if (!catalog?.items || !Array.isArray(catalog.items)) continue;
    for (const item of catalog.items) {
      if (item.id === decodedId || item.id === id) {
        return item;
      }
      if (normDecodedUrl && item.serverUrl) {
        const itemUrl = item.serverUrl.toLowerCase().replace(/\/+$/, "");
        if (itemUrl === normDecodedUrl) {
          return item;
        }
      }
    }
  }

  // 4. Try global stream lookup via decoded URL
  if (decodedUrl) {
    const streamItem = await findCatalogStreamItem(decodedUrl);
    if (streamItem) return streamItem;

    // 5. On-the-fly synthesis for direct BDIX URLs
    try {
      const u = new URL(decodedUrl);
      const segments = u.pathname.split("/").filter(Boolean);
      const lastSeg = segments[segments.length - 1] || "";
      const rawName = decodeURIComponent(lastSeg);
      const { title, year, quality } = parseFolderTitle(rawName);

      let sourceServer = "Server 14";
      if (decodedUrl.includes("172.16.50.14")) sourceServer = "Server 14";
      else if (decodedUrl.includes("172.16.50.10")) sourceServer = "Server 10";
      else if (decodedUrl.includes("172.16.50.7")) sourceServer = "Server 7";
      else if (decodedUrl.includes("172.16.50.8")) sourceServer = "Server 8";

      const isSeries = classifyMedia({
        serverUrl: decodedUrl,
        rawName,
        title,
        hasSnapshotSeasons: false,
      }) === "series";

      // Direct URLs are resolved entirely from the local optional snapshot;
      // this path never needs a TMDb key or a remote search request.
      const localMatches = await searchLocalMetadata(
        title,
        year,
        isSeries ? "tv" : "movie"
      );
      const best = localMatches[0];
      const localYear = best?.release_date || best?.first_air_date
        ? Number.parseInt((best.release_date || best.first_air_date || "").slice(0, 4), 10)
        : undefined;

      return {
        id: decodedId,
        title: best?.title || best?.name || title,
        rawName,
        year: year ?? localYear,
        quality: quality || "Unknown",
        serverUrl: decodedUrl,
        sourceServer,
        category: isSeries ? "TV & Web Series" : "English Movies - 1080p",
        poster: best?.poster_path ? getPosterUrl(best.poster_path) : "",
        backdrop: best?.backdrop_path ? getBackdropUrl(best.backdrop_path) : undefined,
        overview: best?.overview || "",
        rating: best?.vote_average,
        modifiedDate: (year || localYear)?.toString() || "Unknown",
      };
    } catch {}
  }

  return null;
}

