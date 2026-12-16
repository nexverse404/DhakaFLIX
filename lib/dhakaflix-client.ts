"use client";

import type { CatalogMovie } from "@/app/api/dhakaflix/catalog/route";
import type { DhakaFlixStream, DhakaSeason, DhakaEpisode } from "@/lib/dhakaflix";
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

const VIDEO_EXTENSIONS = /\.(mkv|mp4|avi|mov|wmv|m4v|webm|ts)$/i;
const DIRECTORY_TTL_MS = 5 * 60 * 1000;

const MAX_DIRECTORY_CACHE_ENTRIES = 200;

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
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

export function parseH5aiDirectory(html: string, baseUrl: string): DhakaDirEntry[] {
  const matches = [
    ...html.matchAll(
      /<td class="fb-n"><a href="([^"]+)">([^<]+)<\/a><\/td><td class="fb-d">([^<]*)<\/td><td class="fb-s">([^<]*)<\/td>/g
    ),
  ];

  const entries: DhakaDirEntry[] = [];
  for (const m of matches) {
    const name = decodeHtml(m[2]).trim();
    if (!name || name === "Parent Directory") continue;

    let href = m[1];
    try {
      href = new URL(m[1], baseUrl).href;
    } catch {}

    const date = (m[3] || "").trim();
    const size = (m[4] || "").trim();
    const isFolder = !size && href.endsWith("/");
    entries.push({ href, name, date, size, isFolder });
  }
  return entries;
}

async function fetchText(url: string, timeoutMs: number): Promise<string> {
  const res = await fetch(url, {
    method: "GET",
    cache: "no-store",
    credentials: "omit",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/**
 * Reads one DhakaFLIX (h5ai) folder listing directly from the client device.
 * The browser contacts the DhakaFLIX server (172.16.50.x) directly.
 * The app server never contacts the DhakaFLIX servers.
 */
export async function fetchDhakaDirectory(folderUrl: string): Promise<DhakaDirEntry[]> {
  if (!folderUrl || typeof window === "undefined") return [];

  const cached = directoryCache.get(folderUrl);
  if (cached && Date.now() - cached.savedAt < DIRECTORY_TTL_MS) {
    return cached.entries;
  }

  const pending = inFlightDirectories.get(folderUrl);
  if (pending) return pending;

  const task = (async (): Promise<DhakaDirEntry[]> => {
    // In the desktop app (or localhost dev) the folder listing goes through
    // the local server on this PC, so CORS does not block it.
    const candidates: string[] = [];
    if (isLocalPlaybackAvailable()) {
      candidates.push(buildLocalListUrl(folderUrl));
    }
    candidates.push(folderUrl);

    for (const url of candidates) {
      try {
        const html = await fetchText(url, 12000);
        const entries = parseH5aiDirectory(html, folderUrl);
        if (entries.length > 0) {
          cacheDirectory(folderUrl, entries);
          return entries;
        }
      } catch {
        // Try the next route (for example, direct listing when not on BDIX).
      }
    }
    return [];
  })().finally(() => {
    inFlightDirectories.delete(folderUrl);
  });

  inFlightDirectories.set(folderUrl, task);
  return task;
}

function hostToServerName(url: string): string {
  try {
    const host = new URL(url).hostname;
    if (host === "172.16.50.14") return "Server 14";
    if (host === "172.16.50.7") return "Server 7";
    if (host === "172.16.50.12") return "Server 12";
    if (host === "172.16.50.10") return "Server 10";
    if (host === "172.16.50.8") return "Server 8";
    return host || "DhakaFlix";
  } catch {
    return "DhakaFlix";
  }
}

function formatBytes(input: string | number): string {
  if (typeof input === "number") {
    if (input >= 1024 * 1024 * 1024) return (input / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    if (input >= 1024 * 1024) return (input / (1024 * 1024)).toFixed(0) + " MB";
    if (input >= 1024) return (input / 1024).toFixed(0) + " KB";
    return input + " B";
  }
  const str = String(input || "").trim();
  if (!str) return "";
  if (/^\d+$/.test(str)) return formatBytes(parseInt(str, 10));
  return str;
}

function detectQuality(fileName: string, folderUrl: string, baseQuality?: string): string {
  const combined = `${fileName} ${folderUrl}`;
  let quality = baseQuality || "";
  if (!quality) {
    if (/2160p|4k/i.test(combined)) quality = "4K UHD";
    else if (/1080p/i.test(combined)) quality = "1080p";
    else if (/480p/i.test(combined)) quality = "480p";
    else quality = "720p";
  }
  if (/Dual\s*Audio/i.test(combined) && !/Dual Audio/i.test(quality)) quality += " Dual Audio";
  if (/IMAX/i.test(combined) && !/IMAX/i.test(quality)) quality += " IMAX";
  return quality;
}

function toBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function parseEpisodeNumber(fileName: string, defaultNumber: number): number {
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

  return defaultNumber;
}

function parseSeasonNumber(folderName: string, fallbackIndex: number): number {
  const match =
    folderName.match(/\bseason[\s._-]*(\d{1,2})\b/i) ||
    folderName.match(/\bS(\d{1,2})\b/);
  if (match) return parseInt(match[1], 10);
  return 100 + fallbackIndex;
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
    modifiedDate: date || movie.modifiedDate || "2026",
  };
}

/**
 * Resolves playable video files for a movie directly on the client.
 * Uses the movie folder listing when reachable, and falls back to the catalog
 * entry's videoUrl (or the serverUrl itself when it is already a file).
 */
export async function resolveClientStreams(movie: CatalogMovie): Promise<DhakaFlixStream[]> {
  const streams: DhakaFlixStream[] = [];
  const seen = new Set<string>();
  const add = (stream: DhakaFlixStream) => {
    if (!stream.streamUrl || seen.has(stream.streamUrl)) return;
    seen.add(stream.streamUrl);
    streams.push(stream);
  };

  const folderUrl = movie.serverUrl || "";
  const isDirectFileFolder = VIDEO_EXTENSIONS.test(folderUrl.split("?")[0]);

  if (folderUrl && !isDirectFileFolder) {
    const entries = await fetchDhakaDirectory(folderUrl);
    const videos = entries
      .filter((entry) => !entry.isFolder && VIDEO_EXTENSIONS.test(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

    for (const video of videos) {
      add(buildMovieStream(movie, video.href, video.name, video.size, video.date));
    }
  }

  // Fallback to the catalog's pre-indexed video file.
  if (streams.length === 0 && movie.videoUrl && !movie.videoUrl.endsWith("/")) {
    const fallbackName =
      movie.videoFileName ||
      decodeURIComponent(movie.videoUrl.split("?")[0].split("/").pop() || `${movie.title}.mkv`);
    add(buildMovieStream(movie, movie.videoUrl, fallbackName, movie.videoFileSize, movie.modifiedDate));
  }

  // Last fallback: serverUrl is already a direct file URL.
  if (streams.length === 0 && isDirectFileFolder) {
    const fileName = decodeURIComponent(folderUrl.split("?")[0].split("/").pop() || `${movie.title}.mkv`);
    add(buildMovieStream(movie, folderUrl, fileName, movie.videoFileSize, movie.modifiedDate));
  }

  return streams;
}

async function collectVideosFromFolder(
  folderHref: string
): Promise<Array<{ entry: DhakaDirEntry; nestedName?: string }>> {
  const entries = await fetchDhakaDirectory(folderHref);
  const directVideos = entries.filter((entry) => !entry.isFolder && VIDEO_EXTENSIONS.test(entry.name));
  if (directVideos.length > 0) {
    return directVideos.map((entry) => ({ entry }));
  }

  // Some season folders hold one more level of folders before the episode files.
  const subFolders = entries.filter((entry) => entry.isFolder);
  if (subFolders.length === 0) return [];

  const nested: Array<{ entry: DhakaDirEntry; nestedName?: string }> = [];
  const results = await Promise.all(
    subFolders.map(async (subFolder) => {
      const subEntries = await fetchDhakaDirectory(subFolder.href);
      return subEntries
        .filter((entry) => !entry.isFolder && VIDEO_EXTENSIONS.test(entry.name))
        .map((entry) => ({ entry, nestedName: subFolder.name }));
    })
  );
  for (const list of results) nested.push(...list);
  return nested;
}

/**
 * Resolves seasons and episodes for a series directly on the client by reading
 * the series folder -> season folders -> episode files from DhakaFLIX.
 * Falls back to the snapshot seasons when the live folder is not reachable.
 */
export async function resolveClientSeasons(movie: CatalogMovieWithSeasons): Promise<DhakaSeason[]> {
  const snapshotSeasons = Array.isArray(movie.seasons) ? movie.seasons : [];
  const seriesFolder = movie.serverUrl || "";
  if (!seriesFolder || VIDEO_EXTENSIONS.test(seriesFolder.split("?")[0])) {
    return snapshotSeasons;
  }

  const rootEntries = await fetchDhakaDirectory(seriesFolder);
  if (rootEntries.length === 0) return snapshotSeasons;

  // Snapshot metadata (TMDb episode names, overviews, stills) keyed by season/episode.
  const metaByEpisode = new Map<string, DhakaEpisode>();
  for (const season of snapshotSeasons) {
    for (const episode of season.episodes || []) {
      metaByEpisode.set(`${season.seasonNumber}-${episode.episodeNumber}`, episode);
    }
  }

  const seasonFolders = rootEntries.filter((entry) => entry.isFolder);
  const rootVideos = rootEntries.filter(
    (entry) => !entry.isFolder && VIDEO_EXTENSIONS.test(entry.name)
  );

  const groups: Array<{
    seasonNumber: number;
    seasonName: string;
    folderUrl: string;
    videos: Array<{ entry: DhakaDirEntry; nestedName?: string }>;
  }> = [];

  if (seasonFolders.length > 0) {
    const seasonNumbers = new Map<string, number>();
    seasonFolders.forEach((folder, index) => {
      seasonNumbers.set(folder.href, parseSeasonNumber(folder.name, index));
    });

    const collected = await Promise.all(
      seasonFolders.map(async (folder) => ({
        folder,
        videos: await collectVideosFromFolder(folder.href),
      }))
    );

    // Folders with the same season number (for example "Season 1 (Ep 001–052)"
    // and "Season 1 (Ep 053–099)") merge into one season with ordered episodes.
    const bySeason = new Map<
      number,
      {
        seasonNumber: number;
        seasonName: string;
        folderUrl: string;
        videos: Array<{ entry: DhakaDirEntry; nestedName?: string }>;
        names: Set<string>;
      }
    >();

    for (const item of collected) {
      if (item.videos.length === 0) continue;
      const seasonNumber = seasonNumbers.get(item.folder.href) ?? 100;
      const existing = bySeason.get(seasonNumber);
      if (existing) {
        existing.videos.push(...item.videos);
        existing.names.add(item.folder.name);
        if (existing.names.size > 1 && seasonNumber < 100) {
          existing.seasonName = `Season ${seasonNumber}`;
        }
      } else {
        bySeason.set(seasonNumber, {
          seasonNumber,
          seasonName: item.folder.name,
          folderUrl: item.folder.href,
          videos: [...item.videos],
          names: new Set([item.folder.name]),
        });
      }
    }

    for (const group of [...bySeason.values()].sort((a, b) => a.seasonNumber - b.seasonNumber)) {
      groups.push({
        seasonNumber: group.seasonNumber,
        seasonName: group.seasonName,
        folderUrl: group.folderUrl,
        videos: group.videos,
      });
    }
  } else if (rootVideos.length > 0) {
    groups.push({
      seasonNumber: 1,
      seasonName: "Season 1",
      folderUrl: seriesFolder,
      videos: rootVideos.map((entry) => ({ entry })),
    });
  }

  if (groups.length === 0) return snapshotSeasons;

  groups.sort((a, b) => {
    if (a.seasonNumber !== b.seasonNumber) return a.seasonNumber - b.seasonNumber;
    return a.seasonName.localeCompare(b.seasonName, undefined, { numeric: true });
  });

  const seasons: DhakaSeason[] = groups.map((group) => {
    const sortedVideos = [...group.videos].sort((a, b) => {
      const epA = parseEpisodeNumber(a.entry.name, 0);
      const epB = parseEpisodeNumber(b.entry.name, 0);
      if (epA !== epB) return epA - epB;
      return a.entry.name.localeCompare(b.entry.name, undefined, { numeric: true });
    });

    const episodes: DhakaEpisode[] = sortedVideos.map((video, index) => {
      const episodeNumber = parseEpisodeNumber(video.entry.name, index + 1);
      const meta = metaByEpisode.get(`${group.seasonNumber}-${episodeNumber}`);
      return {
        id: toBase64Url(video.entry.href),
        episodeNumber,
        seasonNumber: group.seasonNumber,
        title: meta?.title || `Episode ${episodeNumber}`,
        overview: meta?.overview || "",
        still: meta?.still || null,
        voteAverage: meta?.voteAverage,
        fileName: video.entry.name,
        streamUrl: video.entry.href,
        fileSize: formatBytes(video.entry.size) || meta?.fileSize || "",
        date: video.entry.date || meta?.date,
      };
    });

    return {
      seasonNumber: group.seasonNumber,
      seasonName: group.seasonName,
      folderUrl: group.folderUrl,
      episodes,
    };
  });

  const liveSeasons = seasons.filter((season) => season.episodes.length > 0);
  if (liveSeasons.length === 0) return snapshotSeasons;

  // Keep any snapshot season that the live scan did not return.
  const liveNumbers = new Set(liveSeasons.map((season) => season.seasonNumber));
  const merged = [...liveSeasons];
  for (const snapshotSeason of snapshotSeasons) {
    if (!liveNumbers.has(snapshotSeason.seasonNumber) && snapshotSeason.episodes?.length > 0) {
      merged.push(snapshotSeason);
    }
  }
  merged.sort((a, b) => a.seasonNumber - b.seasonNumber);
  return merged;
}
