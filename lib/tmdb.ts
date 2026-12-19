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
  media_type: "movie" | "tv" | "unknown";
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
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object") return [];
      const titles = (parsed as LocalMetadataSnapshot).titles;
      if (!Array.isArray(titles)) return [];
      return titles
        .map(parseLocalTitle)
        .filter((title): title is LocalMetadataTitle => title !== null);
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

function isValidYear(year: number): boolean {
  return Number.isInteger(year) && year >= 1000 && year <= 9999;
}

function parseMediaYear(value: string): number | undefined {
  const match = /^(\d{4})(?:-(\d{2})-(\d{2}))?$/.exec(value);
  if (!match) return undefined;
  const year = Number(match[1]);
  if (!isValidYear(year)) return undefined;
  if (match[2] === undefined) return year;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return undefined;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth ? year : undefined;
}

function parseLocalTitle(value: unknown): LocalMetadataTitle | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.title !== "string" || !record.title.trim()) return null;

  for (const key of ["imdbId", "mediaType", "overview"]) {
    if (record[key] !== undefined && record[key] !== null && typeof record[key] !== "string") {
      return null;
    }
  }
  for (const key of ["posterPath", "backdropPath"]) {
    if (record[key] !== undefined && record[key] !== null && typeof record[key] !== "string") {
      return null;
    }
  }
  for (const key of ["catalogTitles", "genres"]) {
    if (record[key] !== undefined && (!Array.isArray(record[key]) ||
      !record[key].every((entry) => typeof entry === "string"))) return null;
  }
  if (record.tmdbId !== undefined && record.tmdbId !== null &&
    (typeof record.tmdbId !== "number" || !Number.isSafeInteger(record.tmdbId) || record.tmdbId <= 0)) {
    return null;
  }
  if (record.year !== undefined && record.year !== null &&
    (typeof record.year !== "number" || !isValidYear(record.year))) return null;
  for (const key of ["runtimeMinutes", "votes"]) {
    if (record[key] !== undefined && record[key] !== null &&
      (typeof record[key] !== "number" || !Number.isSafeInteger(record[key]) || record[key] < 0)) {
      return null;
    }
  }
  if (record.rating !== undefined && record.rating !== null &&
    (typeof record.rating !== "number" || !Number.isFinite(record.rating) ||
      record.rating < 0 || record.rating > 10)) return null;

  return {
    imdbId: typeof record.imdbId === "string" ? record.imdbId : undefined,
    tmdbId: typeof record.tmdbId === "number" ? record.tmdbId : undefined,
    title: record.title,
    catalogTitles: Array.isArray(record.catalogTitles) ? record.catalogTitles as string[] : [],
    year: typeof record.year === "number" ? record.year : null,
    mediaType: typeof record.mediaType === "string" ? record.mediaType : "",
    runtimeMinutes: typeof record.runtimeMinutes === "number" ? record.runtimeMinutes : undefined,
    genres: Array.isArray(record.genres) ? record.genres as string[] : [],
    rating: typeof record.rating === "number" ? record.rating : undefined,
    votes: typeof record.votes === "number" ? record.votes : undefined,
    overview: typeof record.overview === "string" ? record.overview : "",
    posterPath: typeof record.posterPath === "string" ? record.posterPath : null,
    backdropPath: typeof record.backdropPath === "string" ? record.backdropPath : null,
  };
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

function localMediaType(title: LocalMetadataTitle): "movie" | "tv" | "unknown" {
  const value = title.mediaType?.trim().toLowerCase() || "";
  if (value.includes("tv") || value.includes("series") || value.includes("episode")) {
    return "tv";
  }
  if (value.includes("movie") || value.includes("film") || value.includes("video")) {
    return "movie";
  }
  return "unknown";
}

function fromLocal(title: LocalMetadataTitle): TMDBMedia {
  const mediaType = localMediaType(title);
  const year = typeof title.year === "number" && isValidYear(title.year)
    ? String(title.year)
    : undefined;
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
      if (mediaType && localMediaType(title) !== mediaType) return false;
      return true;
    })
    .sort((a, b) => {
      const exactDifference = Number(localNameMatches(b, cleanQuery, true)) -
        Number(localNameMatches(a, cleanQuery, true));
      return exactDifference || (b.rating || 0) - (a.rating || 0);
    })
    .map(fromLocal);
}

/**
 * Automatic enrichment is deliberately stricter than interactive search.
 * Return a record only for one exact title/alias match after all supplied
 * filters; partial names and ambiguous remakes must remain unmatched.
 */
export async function findUniqueLocalMetadata(
  query: string,
  year?: number,
  mediaType?: "movie" | "tv"
): Promise<TMDBMedia | null> {
  const cleanQuery = normalizeQuery(query);
  if (!cleanQuery) return null;
  const titles = await localTitles();
  const matches = titles.filter((title) => {
    if (!localNameMatches(title, cleanQuery, true)) return false;
    if (year !== undefined && title.year !== year) return false;
    if (mediaType && localMediaType(title) !== mediaType) return false;
    return true;
  });
  return matches.length === 1 ? fromLocal(matches[0]) : null;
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
  const dateStr = item.media_type === "tv"
    ? item.first_air_date
    : item.media_type === "movie"
      ? item.release_date
      : undefined;
  return dateStr ? parseMediaYear(dateStr) : undefined;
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

function mapRemote(
  item: Record<string, unknown>,
  forcedType?: "movie" | "tv"
): TMDBMedia | null {
  const declaredType = item.media_type;
  if (declaredType !== undefined && declaredType !== "movie" && declaredType !== "tv") {
    return null;
  }
  if (forcedType && declaredType && declaredType !== forcedType) return null;
  const mediaType = forcedType || declaredType;
  if ((mediaType !== "movie" && mediaType !== "tv") ||
    typeof item.id !== "number" || !Number.isSafeInteger(item.id) || item.id <= 0) {
    return null;
  }

  for (const key of [
    "title", "name", "overview", "poster_path", "backdrop_path",
    "release_date", "first_air_date", "imdb_id",
  ]) {
    const value = item[key];
    if (value !== undefined && value !== null && typeof value !== "string") return null;
  }
  for (const key of ["release_date", "first_air_date"]) {
    const value = item[key];
    if (typeof value === "string" && value && !parseMediaYear(value)) return null;
  }
  for (const key of [
    "vote_average", "vote_count", "runtime", "number_of_seasons", "number_of_episodes",
  ]) {
    const value = item[key];
    if (value !== undefined && value !== null &&
      (typeof value !== "number" || !Number.isFinite(value) || value < 0)) return null;
  }
  if (typeof item.vote_average === "number" && item.vote_average > 10) return null;
  for (const key of ["vote_count", "runtime", "number_of_seasons", "number_of_episodes"]) {
    const value = item[key];
    if (typeof value === "number" && !Number.isSafeInteger(value)) return null;
  }
  if (item.genre_ids !== undefined && item.genre_ids !== null &&
    (!Array.isArray(item.genre_ids) || !item.genre_ids.every((genre) =>
      typeof genre === "number" && Number.isSafeInteger(genre) && genre >= 0))) return null;

  const title = typeof item.title === "string" ? item.title : undefined;
  const name = typeof item.name === "string" ? item.name : undefined;
  if (mediaType === "movie" ? !title?.trim() : !name?.trim()) return null;
  const stringOrUndefined = (key: string) =>
    typeof item[key] === "string" ? item[key] as string : undefined;
  const numberOrUndefined = (key: string) =>
    typeof item[key] === "number" ? item[key] as number : undefined;
  return {
    id: item.id,
    title,
    name,
    overview: stringOrUndefined("overview") || "",
    poster_path: item.poster_path === null ? null : stringOrUndefined("poster_path"),
    backdrop_path: item.backdrop_path === null ? null : stringOrUndefined("backdrop_path"),
    media_type: mediaType,
    release_date: stringOrUndefined("release_date"),
    first_air_date: stringOrUndefined("first_air_date"),
    vote_average: numberOrUndefined("vote_average"),
    vote_count: numberOrUndefined("vote_count"),
    genre_ids: Array.isArray(item.genre_ids) ? item.genre_ids as number[] : undefined,
    runtime: numberOrUndefined("runtime"),
    number_of_seasons: numberOrUndefined("number_of_seasons"),
    number_of_episodes: numberOrUndefined("number_of_episodes"),
    imdb_id: stringOrUndefined("imdb_id"),
  };
}

function remoteResults(
  data: unknown,
  forcedType?: "movie" | "tv"
): TMDBMedia[] {
  return resultsOf(data)
    .map((item) => mapRemote(item, forcedType))
    .filter((item): item is TMDBMedia => item !== null);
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
  const remote = remoteResults(data, forcedType);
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

export async function searchTMDb(
  query: string,
  year?: number,
  mediaType?: "movie" | "tv"
): Promise<TMDBMedia[]> {
  const cleanQ = query.trim().toLowerCase();
  if (!cleanQ) return [];
  const cacheKey = JSON.stringify([cleanQ, year ?? null, mediaType ?? null]);
  const cached = tmdbSearchCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < TMDB_CACHE_TTL) return cached.data;

  const local = await searchLocalMetadata(query, year, mediaType);
  let results = local;
  // Automatic enrichment is local-first after all supplied filters. Remote
  // results must not override an exact, partial, or ambiguous local match.
  if (local.length === 0 && hasTmdbKey()) {
    const data = await fetchTmdb(`/search/multi?query=${encodeURIComponent(query)}&page=1`);
    results = remoteResults(data);
  }
  if (tmdbSearchCache.size >= 500) tmdbSearchCache.clear();
  tmdbSearchCache.set(cacheKey, { data: results, timestamp: Date.now() });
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
  if (year !== undefined && !isValidYear(year)) return fallback;

  const matches = await searchTMDb(title, year, mediaType);
  const cleanTitle = normalizeQuery(title);
  const exactMatches = matches.filter((item) => {
    if (item.media_type !== "movie" && item.media_type !== "tv") return false;
    if (mediaType && item.media_type !== mediaType) return false;
    const names = [item.title || "", item.name || ""];
    if (!names.some((name) => normalizeQuery(name) === cleanTitle)) return false;
    if (year !== undefined && getMediaYear(item) !== year) return false;
    return true;
  });
  // A trailer is automatic enrichment too: never pick the first partial or
  // same-title result when the match is ambiguous.
  if (exactMatches.length !== 1) return fallback;
  const best = exactMatches[0];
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
  const key = typeof selected?.key === "string" && /^[a-zA-Z0-9_-]+$/.test(selected.key)
    ? selected.key
    : "";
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
