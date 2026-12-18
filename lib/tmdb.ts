import fs from "fs";
import path from "path";

// Optional server-side enrichment only. Never expose a credential through a
// NEXT_PUBLIC variable and never fall back to a key committed in source.
const TMDB_API_KEY = process.env.TMDB_API_KEY?.trim();
const TMDB_BASE_URL = "https://api.themoviedb.org/3";
const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p";

export interface TMDBMedia {
  id: number;
  title?: string;
  name?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  media_type: "movie" | "tv";
  release_date?: string;
  first_air_date?: string;
  vote_average?: number;
  vote_count?: number;
  genre_ids?: number[];
  runtime?: number;
  number_of_seasons?: number;
  number_of_episodes?: number;
  imdb_id?: string;
  /** Local snapshots use a synthetic UI ID unless a real TMDb ID is present. */
  isLocal?: boolean;
  tmdbId?: number;
}

interface LocalMetadataTitle {
  imdbId?: string;
  tmdbId?: number;
  title?: string;
  catalogTitles?: string[];
  year?: number | null;
  mediaType?: string;
  runtimeMinutes?: number;
  genres?: string[];
  rating?: number;
  votes?: number;
  overview?: string;
  posterPath?: string | null;
  backdropPath?: string | null;
}

interface LocalMetadataSnapshot {
  titles?: LocalMetadataTitle[];
}

let localSnapshotPromise: Promise<LocalMetadataTitle[]> | null = null;
const MAX_LOCAL_SNAPSHOT_BYTES = 64 * 1024 * 1024;

async function readLimitedUtf8(filePath: string): Promise<string> {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= MAX_LOCAL_SNAPSHOT_BYTES) {
      const chunk = Buffer.allocUnsafe(
        Math.min(64 * 1024, MAX_LOCAL_SNAPSHOT_BYTES + 1 - total)
      );
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > MAX_LOCAL_SNAPSHOT_BYTES) {
      throw new Error("Local metadata snapshot is too large");
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle.close();
  }
}

function hasTmdbKey(): boolean {
  return Boolean(TMDB_API_KEY && TMDB_API_KEY !== "your_tmdb_api_key_here");
}

async function readLocalSnapshot(): Promise<LocalMetadataTitle[]> {
  const candidates = [
    process.env.DHAKAFLIX_METADATA_PATH,
    path.join(process.cwd(), "data", "metadata", "local.json"),
    path.join(process.cwd(), "public", "metadata", "local.json"),
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    try {
      const raw = await readLimitedUtf8(candidate);
      const parsed = JSON.parse(raw) as LocalMetadataSnapshot;
      return Array.isArray(parsed.titles) ? parsed.titles : [];
    } catch {
      // A missing optional snapshot is the normal quota-free offline state.
    }
  }
  return [];
}

function localTitles(): Promise<LocalMetadataTitle[]> {
  if (!localSnapshotPromise) {
    localSnapshotPromise = readLocalSnapshot().catch(() => []);
  }
  return localSnapshotPromise;
}

function localTmdbId(title: LocalMetadataTitle): number | undefined {
  return typeof title.tmdbId === "number" && Number.isSafeInteger(title.tmdbId) && title.tmdbId > 0
    ? title.tmdbId
    : undefined;
}

function numericId(title: LocalMetadataTitle): number {
  const tmdbId = localTmdbId(title);
  if (tmdbId !== undefined) return tmdbId;
  const source = title.imdbId || title.title || "unknown";
  let hash = 0;
  for (let index = 0; index < source.length; index += 1) {
    hash = (hash * 31 + source.charCodeAt(index)) % 2_000_000_000;
  }
  // Negative IDs cannot be mistaken for real, positive TMDb identifiers.
  return -(hash + 1);
}

function fromLocal(title: LocalMetadataTitle): TMDBMedia {
  const mediaType = title.mediaType?.toLowerCase().includes("tv") ||
    title.mediaType?.toLowerCase().includes("series") ? "tv" : "movie";
  const year = title.year ? String(title.year) : undefined;
  const tmdbId = localTmdbId(title);
  return {
    id: numericId(title),
    title: title.title,
    name: mediaType === "tv" ? title.title : undefined,
    overview: title.overview || "",
    poster_path: title.posterPath || null,
    backdrop_path: title.backdropPath || null,
    media_type: mediaType,
    release_date: mediaType === "movie" ? year : undefined,
    first_air_date: mediaType === "tv" ? year : undefined,
    vote_average: title.rating,
    vote_count: title.votes,
    runtime: title.runtimeMinutes,
    imdb_id: title.imdbId,
    isLocal: tmdbId === undefined,
    tmdbId,
  };
}

function normalizeQuery(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9\p{L}\p{N}]+/gu, "");
}

function localNameMatches(title: LocalMetadataTitle, query: string, exactOnly = false): boolean {
  return [title.title || "", ...(title.catalogTitles || [])].some((name) => {
    const candidate = normalizeQuery(name);
    return Boolean(candidate) && (candidate === query || (!exactOnly &&
      (candidate.startsWith(query) || query.startsWith(candidate))));
  });
}

export async function searchLocalMetadata(
  query: string,
  year?: number,
  mediaType?: "movie" | "tv"
): Promise<TMDBMedia[]> {
  const cleanQuery = normalizeQuery(query);
  if (!cleanQuery) return [];
  const titles = await localTitles();
  return titles
    .filter((title) => {
      if (!localNameMatches(title, cleanQuery)) return false;
      if (year !== undefined && title.year !== year) return false;
      if (mediaType) {
        const actual = title.mediaType?.toLowerCase().includes("tv") ||
          title.mediaType?.toLowerCase().includes("series") ? "tv" : "movie";
        if (actual !== mediaType) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const exactDifference = Number(localNameMatches(b, cleanQuery, true)) -
        Number(localNameMatches(a, cleanQuery, true));
      return exactDifference || (b.rating || 0) - (a.rating || 0);
    })
    .map(fromLocal);
}

export function getPosterUrl(pathName?: string | null, size: "w342" | "w500" | "original" = "w500"): string {
  if (!pathName) return "/placeholder-poster.svg";
  if (/^https?:\/\//i.test(pathName)) return pathName;
  return `${TMDB_IMAGE_BASE}/${size}${pathName}`;
}

export function getBackdropUrl(pathName?: string | null, size: "w1280" | "original" = "w1280"): string {
  if (!pathName) return "";
  if (/^https?:\/\//i.test(pathName)) return pathName;
  return `${TMDB_IMAGE_BASE}/${size}${pathName}`;
}

export function formatMediaDuration(item: TMDBMedia): string {
  if (item.media_type === "tv") return "Series";
  if (item.runtime && item.runtime > 0) {
    const hours = Math.floor(item.runtime / 60);
    const minutes = item.runtime % 60;
    return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
  }
  return "Runtime unknown";
}

export function getMediaTitle(item: TMDBMedia): string {
  return item.title || item.name || "Untitled";
}

export function getMediaYear(item: TMDBMedia): number | undefined {
  const dateStr = item.release_date || item.first_air_date;
  if (!dateStr) return undefined;
  const year = Number.parseInt(dateStr.substring(0, 4), 10);
  return Number.isFinite(year) ? year : undefined;
}

async function fetchTmdb(pathName: string): Promise<unknown | null> {
  if (!hasTmdbKey()) return null;
  try {
    const separator = pathName.includes("?") ? "&" : "?";
    const response = await fetch(
      `${TMDB_BASE_URL}${pathName}${separator}api_key=${encodeURIComponent(TMDB_API_KEY as string)}&language=en-US`,
      { next: { revalidate: 3600 } }
    );
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function resultsOf(data: unknown): Array<Record<string, unknown>> {
  if (!data || typeof data !== "object") return [];
  const results = (data as { results?: unknown }).results;
  return Array.isArray(results)
    ? results.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    : [];
}

function mapRemote(item: Record<string, unknown>, forcedType?: "movie" | "tv"): TMDBMedia {
  const value = item as unknown as TMDBMedia;
  return {
    ...value,
    media_type: forcedType || (value.media_type === "tv" || value.first_air_date ? "tv" : "movie"),
  };
}

export type MetadataSource = "local-snapshot" | "tmdb-live";
export interface MetadataListResult {
  results: TMDBMedia[];
  source: MetadataSource;
}

async function localOrRemoteList(
  pathName: string,
  forcedType?: "movie" | "tv"
): Promise<MetadataListResult> {
  const local = (await localTitles())
    .map(fromLocal)
    .filter((item) => !forcedType || item.media_type === forcedType)
    .sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0))
    .slice(0, 24);
  if (!hasTmdbKey()) return { results: local, source: "local-snapshot" };
  const data = await fetchTmdb(pathName);
  const remote = resultsOf(data).map((item) => mapRemote(item, forcedType));
  return remote.length > 0
    ? { results: remote, source: "tmdb-live" }
    : { results: local, source: "local-snapshot" };
}

/** List metadata with an explicit provenance label for API consumers. */
export async function getMetadataList(
  pathName: string,
  forcedType?: "movie" | "tv"
): Promise<MetadataListResult> {
  return localOrRemoteList(pathName, forcedType);
}

export async function getTrendingMedia(
  mediaType: "all" | "movie" | "tv" = "all",
  timeWindow: "day" | "week" = "day"
): Promise<TMDBMedia[]> {
  return (await getMetadataList(
    `/trending/${mediaType}/${timeWindow}`,
    mediaType === "all" ? undefined : mediaType
  )).results;
}

export async function getPopularMovies(): Promise<TMDBMedia[]> {
  return (await getMetadataList("/movie/popular?page=1", "movie")).results;
}

export async function getPopularShows(): Promise<TMDBMedia[]> {
  return (await getMetadataList("/tv/popular?page=1", "tv")).results;
}

export async function getUpcomingReleases(): Promise<TMDBMedia[]> {
  return (await getMetadataList("/movie/upcoming?page=1", "movie")).results;
}

const tmdbSearchCache = new Map<string, { data: TMDBMedia[]; timestamp: number }>();
const TMDB_CACHE_TTL = 30 * 60 * 1000;

export async function searchTMDb(query: string): Promise<TMDBMedia[]> {
  const cleanQ = query.trim().toLowerCase();
  if (!cleanQ) return [];
  const cached = tmdbSearchCache.get(cleanQ);
  if (cached && Date.now() - cached.timestamp < TMDB_CACHE_TTL) return cached.data;

  const local = await searchLocalMetadata(query);
  let results = local;
  if (hasTmdbKey()) {
    const data = await fetchTmdb(`/search/multi?query=${encodeURIComponent(query)}&page=1`);
    const remote = resultsOf(data)
      .filter((item) => item.media_type === "movie" || item.media_type === "tv")
      .map((item) => mapRemote(item));
    if (remote.length > 0) results = remote;
  }
  if (tmdbSearchCache.size >= 500) tmdbSearchCache.clear();
  tmdbSearchCache.set(cleanQ, { data: results, timestamp: Date.now() });
  return results;
}

export interface TrailerResult {
  found: boolean;
  embedUrl: string | null;
  youtubeSearchUrl: string;
  youtubeUrl?: string;
  trailerTitle: string;
  key?: string;
  isSearchFallback?: boolean;
}

/** Use local data first; only an explicitly configured key permits video lookup. */
export async function getTrailer(
  title: string,
  year?: number,
  mediaType?: "movie" | "tv"
): Promise<TrailerResult> {
  const youtubeSearchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(
    `${title} ${year || ""} official trailer`
  )}`;
  const fallback: TrailerResult = {
    found: false,
    embedUrl: null,
    youtubeSearchUrl,
    trailerTitle: `${title} - Official Trailer`,
    isSearchFallback: true,
  };
  if (!hasTmdbKey()) return fallback;

  const matches = await searchTMDb(title);
  const best = matches.find((item) => {
    if (mediaType && item.media_type !== mediaType) return false;
    if (year !== undefined) {
      const date = item.release_date || item.first_air_date;
      return Boolean(date && date.startsWith(String(year)));
    }
    return true;
  });
  if (!best) return fallback;
  // Never send a synthetic local UI key to TMDb. A local record must carry a
  // real tmdbId before its trailer endpoint can be queried.
  const remoteId = best.tmdbId ?? (best.isLocal ? undefined : best.id);
  if (remoteId === undefined || !Number.isSafeInteger(remoteId) || remoteId <= 0) {
    return fallback;
  }

  const data = await fetchTmdb(`/${best.media_type}/${remoteId}/videos`);
  const videos = resultsOf(data).filter((video) => video.site === "YouTube");
  const selected = videos.find((video) => video.type === "Trailer" && video.official === true) ||
    videos.find((video) => video.type === "Trailer") ||
    videos.find((video) => video.type === "Teaser") || videos[0];
  const key = typeof selected?.key === "string" ? selected.key : "";
  if (!key) return fallback;
  return {
    found: true,
    isSearchFallback: false,
    key,
    embedUrl: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(key)}?autoplay=1&rel=0`,
    youtubeSearchUrl,
    youtubeUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(key)}`,
    trailerTitle: typeof selected?.name === "string" ? selected.name : `${title} - Official Trailer`,
  };
}
