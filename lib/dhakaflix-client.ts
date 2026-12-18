"use client";

import type { CatalogMovie } from "@/lib/catalog-types";
import type {
  DhakaEpisode,
  DhakaEpisodeVariant,
  DhakaFlixStream,
  DhakaSeason,
} from "@/lib/dhakaflix";
import {
  detectQuality,
  isExtrasName,
  isVideoFile,
  parseEpisodeNumber,
  parseSeasonNumber,
  qualityRank,
} from "@/lib/media-classification";
import { isLocalPlaybackAvailable } from "@/lib/app-mode";
import { buildLocalListUrl } from "@/lib/relay-config";

export type CatalogMovieWithSeasons = CatalogMovie & {
  seasons?: DhakaSeason[];
  tmdbId?: number;
};

export interface DhakaDirEntry {
  href: string;
  name: string;
  date: string;
  size: string;
  isFolder: boolean;
}

const DIRECTORY_TTL_MS = 5 * 60 * 1000;
const MAX_DIRECTORY_CACHE_ENTRIES = 200;
const MAX_LISTING_BYTES = 2 * 1024 * 1024;
const SCAN_CONCURRENCY = 3;

const directoryCache = new Map<string, { entries: DhakaDirEntry[]; savedAt: number }>();
const inFlightDirectories = new Map<string, Promise<DhakaDirEntry[]>>();

function cacheDirectory(folderUrl: string, entries: DhakaDirEntry[]) {
  if (!directoryCache.has(folderUrl) && directoryCache.size >= MAX_DIRECTORY_CACHE_ENTRIES) {
    const oldestKey = directoryCache.keys().next().value;
    if (oldestKey !== undefined) directoryCache.delete(oldestKey);
  }
  directoryCache.set(folderUrl, { entries, savedAt: Date.now() });
}

function decodeHtml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const point = Number.parseInt(hex, 16);
      return Number.isFinite(point) ? String.fromCodePoint(point) : "";
    })
    .replace(/&#(\d+);/g, (_, decimal: string) => {
      const point = Number.parseInt(decimal, 10);
      return Number.isFinite(point) ? String.fromCodePoint(point) : "";
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function stripTags(value: string): string {
  return value.replace(/<[^>]*>/g, "");
}

function attribute(attributes: string, name: string): string {
  const match = attributes.match(
    new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i")
  );
  return decodeHtml(match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
}

function hasClass(attributes: string, className: string): boolean {
  return attribute(attributes, "class").split(/\s+/).includes(className);
}

/**
 * Parse h5ai rows by cell class rather than one exact whitespace/layout
 * string. Extra classes, nested markup, and attribute ordering are accepted.
 */
export function parseH5aiDirectory(html: string, baseUrl: string): DhakaDirEntry[] {
  const entries: DhakaDirEntry[] = [];
  for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)) {
    const cells = [...row[1].matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td\s*>/gi)];
    const nameCell = cells.find((cell) => hasClass(cell[1], "fb-n"));
    if (!nameCell) continue;
    const anchor = nameCell[2].match(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/i);
    if (!anchor) continue;

    const name = decodeHtml(stripTags(anchor[2])).trim();
    if (!name || /^parent directory$/i.test(name)) continue;
    const rawHref = attribute(anchor[1], "href");
    if (!rawHref) continue;

    let href = rawHref;
    try {
      href = new URL(rawHref, baseUrl).href;
    } catch {
      // Keep a relative href if the host supplied a malformed base URL.
    }
    const dateCell = cells.find((cell) => hasClass(cell[1], "fb-d"));
    const sizeCell = cells.find((cell) => hasClass(cell[1], "fb-s"));
    const date = decodeHtml(stripTags(dateCell?.[2] || "")).trim();
    const size = decodeHtml(stripTags(sizeCell?.[2] || "")).trim();
    entries.push({ href, name, date, size, isFolder: !size && href.endsWith("/") });
  }
  return entries;
}

function looksLikeDirectoryListing(html: string): boolean {
  return /\bfb-n\b|\bfb-d\b|\bfb-s\b/i.test(html) ||
    (/<table\b/i.test(html) && /parent directory/i.test(html));
}

async function readLimitedText(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > MAX_LISTING_BYTES) throw new Error("Directory listing is too large");
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).length > MAX_LISTING_BYTES) {
      throw new Error("Directory listing is too large");
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_LISTING_BYTES) {
      await reader.cancel();
      throw new Error("Directory listing is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function fetchText(url: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    const response = await fetch(url, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await readLimitedText(response);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("The directory scan was cancelled", "AbortError");
}

/** Read one listing with a byte limit and an optional caller cancellation. */
export async function fetchDhakaDirectory(
  folderUrl: string,
  signal?: AbortSignal
): Promise<DhakaDirEntry[]> {
  if (!folderUrl || typeof window === "undefined") return [];
  throwIfAborted(signal);

  const cached = directoryCache.get(folderUrl);
  if (cached && Date.now() - cached.savedAt < DIRECTORY_TTL_MS) return cached.entries;
  if (!signal) {
    const pending = inFlightDirectories.get(folderUrl);
    if (pending) return pending;
  }

  const task = (async (): Promise<DhakaDirEntry[]> => {
    const candidates: string[] = [];
    if (isLocalPlaybackAvailable()) candidates.push(buildLocalListUrl(folderUrl));
    candidates.push(folderUrl);

    for (const url of candidates) {
      throwIfAborted(signal);
      try {
        const html = await fetchText(url, 12000, signal);
        const entries = parseH5aiDirectory(html, folderUrl);
        // A valid empty folder is a successful result, not a reason to retry
        // through another route.
        if (entries.length > 0 || looksLikeDirectoryListing(html)) {
          cacheDirectory(folderUrl, entries);
          return entries;
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        // Try the next route when the local/proxy route is unavailable.
      }
    }
    return [];
  })();

  if (!signal) {
    inFlightDirectories.set(folderUrl, task);
    void task.finally(() => inFlightDirectories.delete(folderUrl));
  }
  return task;
}

function hostToServerName(url: string): string {
  try {
    const host = new URL(url).hostname;
    const names: Record<string, string> = {
      "172.16.50.14": "Server 14",
      "172.16.50.7": "Server 7",
      "172.16.50.12": "Server 12",
      "172.16.50.10": "Server 10",
      "172.16.50.8": "Server 8",
    };
    return names[host] || host || "DhakaFlix";
  } catch {
    return "DhakaFlix";
  }
}

function formatBytes(input: string | number): string {
  if (typeof input === "number") {
    if (input >= 1024 * 1024 * 1024) return `${(input / 1024 / 1024 / 1024).toFixed(2)} GB`;
    if (input >= 1024 * 1024) return `${(input / 1024 / 1024).toFixed(0)} MB`;
    if (input >= 1024) return `${(input / 1024).toFixed(0)} KB`;
    return `${input} B`;
  }
  const str = String(input || "").trim();
  if (!str) return "";
  if (/^\d+$/.test(str)) return formatBytes(Number.parseInt(str, 10));
  return str;
}

function toBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function buildMovieStream(
  movie: CatalogMovie,
  href: string,
  fileName: string,
  size?: string,
  date?: string
): DhakaFlixStream {
  const folderUrl = movie.serverUrl || href;
  return {
    title: movie.title,
    year: movie.year,
    quality: detectQuality(fileName, folderUrl, movie.quality),
    fileName,
    streamUrl: href,
    folderUrl,
    fileSizeBytes: 0,
    fileSizeFormatted: formatBytes(size || "") || movie.videoFileSize || "",
    sourceServer: movie.sourceServer || hostToServerName(href),
    category: movie.category || "DhakaFlix Media",
    modifiedDate: date || movie.modifiedDate || "Unknown",
  };
}

export async function resolveClientStreams(
  movie: CatalogMovie,
  signal?: AbortSignal
): Promise<DhakaFlixStream[]> {
  const streams: DhakaFlixStream[] = [];
  const seen = new Set<string>();
  const add = (stream: DhakaFlixStream) => {
    if (!stream.streamUrl || seen.has(stream.streamUrl)) return;
    seen.add(stream.streamUrl);
    streams.push(stream);
  };

  const folderUrl = movie.serverUrl || "";
  const isDirectFileFolder = isVideoFile(folderUrl);
  if (folderUrl && !isDirectFileFolder) {
    const entries = await fetchDhakaDirectory(folderUrl, signal);
    const videos = entries
      .filter((entry) => !entry.isFolder && isVideoFile(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const video of videos) {
      add(buildMovieStream(movie, video.href, video.name, video.size, video.date));
    }
  }

  if (streams.length === 0 && movie.videoUrl && !movie.videoUrl.endsWith("/")) {
    const fallbackName =
      movie.videoFileName ||
      decodeURIComponent(movie.videoUrl.split("?")[0].split("/").pop() || `${movie.title}.mkv`);
    add(buildMovieStream(movie, movie.videoUrl, fallbackName, movie.videoFileSize, movie.modifiedDate));
  }
  if (streams.length === 0 && isDirectFileFolder) {
    const fileName = decodeURIComponent(folderUrl.split("?")[0].split("/").pop() || `${movie.title}.mkv`);
    add(buildMovieStream(movie, folderUrl, fileName, movie.videoFileSize, movie.modifiedDate));
  }
  return streams.sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality));
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        throwIfAborted(signal);
        const index = nextIndex++;
        results[index] = await worker(items[index]);
      }
    })
  );
  return results;
}

async function collectVideosFromFolder(
  folderHref: string,
  signal?: AbortSignal
): Promise<DhakaDirEntry[]> {
  const entries = await fetchDhakaDirectory(folderHref, signal);
  const directVideos = entries.filter(
    (entry) => !entry.isFolder && isVideoFile(entry.name) && !isExtrasName(entry.name)
  );
  if (directVideos.length > 0) return directVideos;

  const subFolders = entries.filter((entry) => entry.isFolder && !isExtrasName(entry.name));
  const results = await mapWithConcurrency(
    subFolders,
    SCAN_CONCURRENCY,
    async (subFolder) => {
      const subEntries = await fetchDhakaDirectory(subFolder.href, signal);
      return subEntries.filter(
        (entry) => !entry.isFolder && isVideoFile(entry.name) && !isExtrasName(entry.name)
      );
    },
    signal
  );
  return results.flat();
}

interface SeasonGroup {
  seasonNumber: number | null;
  seasonName: string;
  folderUrl: string;
  videos: DhakaDirEntry[];
  names: Set<string>;
}

function seasonKey(value: number | null | undefined): string {
  return value === null || value === undefined ? "unknown" : String(value);
}

function seasonSortValue(value: number | null | undefined): number {
  return value ?? Number.MAX_SAFE_INTEGER;
}

/** Resolve logical episodes and keep alternate encodes as variants. */
export async function resolveClientSeasons(
  movie: CatalogMovieWithSeasons,
  signal?: AbortSignal
): Promise<DhakaSeason[]> {
  const snapshotSeasons = Array.isArray(movie.seasons) ? movie.seasons : [];
  const seriesFolder = movie.serverUrl || "";
  if (!seriesFolder || isVideoFile(seriesFolder)) return snapshotSeasons;

  const rootEntries = await fetchDhakaDirectory(seriesFolder, signal);
  if (rootEntries.length === 0) return snapshotSeasons;
  const metaByEpisode = new Map<string, DhakaEpisode>();
  for (const season of snapshotSeasons) {
    for (const episode of season.episodes || []) {
      if (season.seasonNumber !== null && episode.episodeNumber !== null && episode.episodeNumber !== undefined) {
        metaByEpisode.set(`${season.seasonNumber}-${episode.episodeNumber}`, episode);
      }
    }
  }

  const seasonFolders = rootEntries.filter((entry) => {
    return entry.isFolder && !isExtrasName(entry.name) && parseSeasonNumber(entry.name) !== null;
  });
  const rootVideos = rootEntries.filter(
    (entry) => !entry.isFolder && isVideoFile(entry.name) && !isExtrasName(entry.name)
  );
  const bySeason = new Map<string, SeasonGroup>();
  const addGroup = (
    seasonNumber: number | null,
    seasonName: string,
    folderUrl: string,
    videos: DhakaDirEntry[],
    folderName = seasonName
  ) => {
    if (videos.length === 0) return;
    const key = seasonKey(seasonNumber);
    const existing = bySeason.get(key);
    if (existing) {
      existing.videos.push(...videos);
      existing.names.add(folderName);
      if (existing.names.size > 1 && seasonNumber !== null) {
        existing.seasonName = `Season ${seasonNumber}`;
      }
    } else {
      bySeason.set(key, {
        seasonNumber,
        seasonName,
        folderUrl,
        videos: [...videos],
        names: new Set([folderName]),
      });
    }
  };

  if (seasonFolders.length > 0) {
    const collected = await mapWithConcurrency(
      seasonFolders,
      SCAN_CONCURRENCY,
      async (folder) => ({
        folder,
        seasonNumber: parseSeasonNumber(folder.name) as number,
        videos: await collectVideosFromFolder(folder.href, signal),
      }),
      signal
    );
    for (const item of collected) {
      addGroup(
        item.seasonNumber,
        item.folder.name,
        item.folder.href,
        item.videos,
        item.folder.name
      );
    }
  }

  // Root videos are evidence too. Join them to a season only when the file
  // name supplies one; otherwise retain them in an explicitly unknown group.
  const rootGroups = new Map<string, { seasonNumber: number | null; videos: DhakaDirEntry[] }>();
  for (const video of rootVideos) {
    const seasonNumber = parseSeasonNumber(video.name);
    const key = seasonKey(seasonNumber);
    const group = rootGroups.get(key) || { seasonNumber, videos: [] };
    group.videos.push(video);
    rootGroups.set(key, group);
  }
  for (const group of rootGroups.values()) {
    const seasonName = group.seasonNumber === null
      ? "Unknown season"
      : `Season ${group.seasonNumber}`;
    addGroup(group.seasonNumber, seasonName, seriesFolder, group.videos, seasonName);
  }

  const groups = [...bySeason.values()].sort(
    (a, b) => seasonSortValue(a.seasonNumber) - seasonSortValue(b.seasonNumber) ||
      a.seasonName.localeCompare(b.seasonName)
  );
  if (groups.length === 0) return snapshotSeasons;

  const seasons: DhakaSeason[] = groups.map((group) => {
    const numbered = new Map<number, DhakaDirEntry[]>();
    const unnumbered: DhakaDirEntry[] = [];
    for (const video of group.videos) {
      const episodeNumber = parseEpisodeNumber(video.name);
      if (episodeNumber === null) unnumbered.push(video);
      else numbered.set(episodeNumber, [...(numbered.get(episodeNumber) || []), video]);
    }
    const logicalGroups: Array<{
      number: number | null;
      videos: DhakaDirEntry[];
      numbered: boolean;
    }> = [
      [...numbered.entries()].map(([number, videos]) => ({ number, videos, numbered: true })),
      unnumbered.map((video) => ({
        number: null,
        videos: [video],
        numbered: false,
      })),
    ].flat();

    logicalGroups.sort((a, b) => {
      const numberOrder = (a.number ?? Number.MAX_SAFE_INTEGER) -
        (b.number ?? Number.MAX_SAFE_INTEGER);
      return numberOrder || (a.videos[0]?.name || "").localeCompare(b.videos[0]?.name || "");
    });
    const episodes = logicalGroups.map((logical) => {
      const variants: DhakaEpisodeVariant[] = logical.videos
        .map((video) => ({
          id: toBase64Url(video.href),
          quality: detectQuality(video.name, group.folderUrl, movie.quality),
          fileName: video.name,
          streamUrl: video.href,
          fileSize: formatBytes(video.size),
          date: video.date,
        }))
        .sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality) || a.fileName.localeCompare(b.fileName));
      const primary = variants[0];
      if (!primary) return null;
      const meta = logical.numbered && group.seasonNumber !== null
        ? metaByEpisode.get(`${group.seasonNumber}-${logical.number}`)
        : undefined;
      const identity = logical.numbered && group.seasonNumber !== null
        ? `${seriesFolder}#S${group.seasonNumber}E${logical.number}`
        : primary.streamUrl;
      const episode: DhakaEpisode = {
        id: toBase64Url(identity),
        episodeNumber: logical.number,
        seasonNumber: group.seasonNumber,
        title: meta?.title || (logical.numbered ? `Episode ${logical.number}` : "Unnumbered video"),
        overview: meta?.overview || "",
        still: meta?.still || null,
        voteAverage: meta?.voteAverage,
        fileName: primary.fileName,
        streamUrl: primary.streamUrl,
        fileSize: primary.fileSize || meta?.fileSize || "",
        date: primary.date || meta?.date,
        quality: primary.quality,
        variants,
      };
      return episode;
    }).filter((episode): episode is DhakaEpisode => episode !== null);

    return {
      seasonNumber: group.seasonNumber,
      seasonName: group.seasonName,
      folderUrl: group.folderUrl,
      episodes,
    };
  });

  const liveSeasons = seasons.filter((season) => season.episodes.length > 0);
  if (liveSeasons.length === 0) return snapshotSeasons;
  const liveNumbers = new Set(liveSeasons.map((season) => seasonKey(season.seasonNumber)));
  const merged = [...liveSeasons];
  for (const snapshotSeason of snapshotSeasons) {
    if (!liveNumbers.has(seasonKey(snapshotSeason.seasonNumber)) && snapshotSeason.episodes?.length > 0) {
      merged.push(snapshotSeason);
    }
  }
  return merged.sort((a, b) =>
    seasonSortValue(a.seasonNumber) - seasonSortValue(b.seasonNumber) ||
    a.seasonName.localeCompare(b.seasonName)
  );
}
