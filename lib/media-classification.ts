export type MediaKind = "movie" | "series" | "unknown";

export interface MediaClassificationInput {
  category?: string;
  serverUrl?: string;
  rawName?: string;
  title?: string;
  hasSnapshotSeasons?: boolean;
}

const SERIES_CATEGORY = /(?:^|\b)(?:tv|series|anime|cartoon|korean|show|drama)(?:\b|$)/i;
const MOVIE_CATEGORY = /(?:^|\b)(?:movie|movies|film|films)(?:\b|$)/i;
const SERIES_PATH = /\/(?:TV-WEB-Series|TV%20Series|TV Series|Anime|Cartoon|KOREAN%20TV|KOREAN TV)(?:\/|$)/i;
const MOVIE_PATH = /\/[^/]*(?:movies?|films?)[^/]*\//i;
const EXPLICIT_SERIES_TAG = /\bTV[\s._-]*(?:Mini[\s._-]*)?Series\b/i;
const STRONG_EPISODE_PATTERN = /\bS\d{1,3}[\s._-]*E\d{1,4}\b/i;
const EPISODE_PATTERN = /(?:\bS\d{1,3}[\s._-]*E\d{1,4}\b|\b\d{1,2}x\d{1,3}\b|\b(?:EP|Episode)[\s._-]*\d{1,4}\b)/i;

/**
 * Classify from structural evidence, not from words in a movie title.
 * `unknown` is intentional: callers must not invent a season for it.
 */
export function classifyMedia({
  category = "",
  serverUrl = "",
  rawName = "",
  hasSnapshotSeasons = false,
}: MediaClassificationInput): MediaKind {
  const movieContext = MOVIE_CATEGORY.test(category) || MOVIE_PATH.test(serverUrl);
  if (hasSnapshotSeasons || SERIES_PATH.test(serverUrl) ||
    (SERIES_CATEGORY.test(category) && !movieContext)) {
    return "series";
  }

  // A strong series tag/episode code is more specific than a movie folder.
  // Ambiguous words such as "Episode 1" and titles such as "5x2" are not.
  if (EXPLICIT_SERIES_TAG.test(rawName) || STRONG_EPISODE_PATTERN.test(rawName)) {
    return "series";
  }
  if (movieContext) return "movie";

  if (EPISODE_PATTERN.test(rawName)) return "series";
  // A video extension proves only that the file is video, not that it is a
  // movie. Without folder/category/episode evidence, leave the kind unknown.
  return "unknown";
}

const RESOLUTION_TOKENS: Array<readonly [string, string]> = [
  ["2160p", "4K UHD"],
  ["4k", "4K UHD"],
  ["1080p", "1080p"],
  ["720p", "720p"],
  ["576p", "576p"],
  ["540p", "540p"],
  ["480p", "480p"],
  ["360p", "360p"],
];

function words(value: string): string[] {
  return value.toLowerCase().match(/[a-z0-9]+/g) || [];
}

/** Return only an explicit, bounded resolution token; never guess 720p. */
export function resolutionFromText(value: string): string | null {
  const tokens = new Set(words(value));
  for (const [token, label] of RESOLUTION_TOKENS) {
    if (tokens.has(token)) return label;
  }
  return null;
}

/** Numeric source height for Movi's data-height quality-ladder attribute. */
export function resolutionHeight(value: string): number | null {
  switch (resolutionFromText(value)) {
    case "4K UHD": return 2160;
    case "1080p": return 1080;
    case "720p": return 720;
    case "576p": return 576;
    case "540p": return 540;
    case "480p": return 480;
    case "360p": return 360;
    default: return null;
  }
}

function hasWord(value: string, expression: RegExp): boolean {
  return expression.test(value);
}

function appendTag(label: string, tag: string, present: boolean): string {
  if (!present || label.toLowerCase().includes(tag.toLowerCase())) return label;
  return `${label} ${tag}`;
}

/**
 * File metadata wins over the folder, which wins over a stale catalog label.
 * Unknown remains visible instead of being silently called 720p.
 */
export function detectQuality(fileName: string, folderUrl = "", baseQuality = ""): string {
  const resolution =
    resolutionFromText(fileName) || resolutionFromText(folderUrl) || resolutionFromText(baseQuality);
  const combined = `${fileName} ${baseQuality} ${folderUrl}`;
  let label = resolution || "Unknown";

  if (hasWord(combined, /(?:^|[^a-z0-9])3d(?:[^a-z0-9]|$)/i)) {
    label = label === "Unknown" ? "3D Half-SBS" : `${label} 3D`;
  }
  label = appendTag(label, "Dual Audio", /\bDual[\s._-]*Audio\b/i.test(combined));
  label = appendTag(label, "Multi Audio", /\bMulti[\s._-]*Audio\b/i.test(combined));
  label = appendTag(label, "IMAX", /\bIMAX\b/i.test(combined));
  return label;
}

export function qualityRank(quality: string): number {
  const resolution = resolutionFromText(quality);
  switch (resolution) {
    case "4K UHD": return 6;
    case "1080p": return 5;
    case "720p": return 4;
    case "576p": return 3;
    case "540p": return 2.5;
    case "480p": return 2;
    case "360p": return 1;
    default: return 0;
  }
}

export function parseSeasonNumber(folderName: string): number | null {
  const match =
    folderName.match(/\bseason[\s._-]*(\d{1,3})\b/i) ||
    folderName.match(/\bs(\d{1,2})[\s._-]*e\d{1,4}\b/i) ||
    folderName.match(/\b(\d{1,2})x\d{1,3}\b/i) ||
    folderName.match(/(?:^|[^a-z0-9])s(\d{1,2})(?:[^a-z0-9]|$)/i);
  if (!match) return null;
  const value = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function parseEpisodeNumber(fileName: string): number | null {
  const patterns = [
    /\bs\d{1,3}[\s._-]*e(\d{1,4})\b/i,
    /\b\d{1,2}x(\d{1,3})\b/i,
    /\b(?:ep|episode)[\s._-]*(\d{1,4})\b/i,
    /(?:^|[\s._-])e(\d{1,3})(?:[\s._-]|$)/i,
    /(?:^|[\s._-])(\d{1,3})(?:v\d+)?\.(?:mkv|mp4|avi|m4v|webm|mov|ts|wmv)$/i,
  ];
  for (const pattern of patterns) {
    const match = fileName.match(pattern);
    if (match) {
      const value = Number.parseInt(match[1], 10);
      if (Number.isSafeInteger(value) && value >= 0) return value;
    }
  }
  return null;
}

export function isExtrasName(name: string): boolean {
  return /(?:^|[\s._\/\\-])(?:extras?|bonus|behind[\s._-]*the[\s._-]*scenes|trailers?|teasers?|samples?|clips?)(?:[\s._\/\\-]|$)/i.test(name);
}

export function isVideoFile(name: string): boolean {
  return /\.(mkv|mp4|avi|mov|wmv|m4v|webm|ts)$/i.test(name.split("?")[0]);
}
