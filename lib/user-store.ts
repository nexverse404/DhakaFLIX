"use client";

import type { CatalogMovie } from "@/lib/catalog-types";

export interface WatchHistoryItem {
  /** Unique history key (includes season/episode for series). */
  id: string;
  /** Stable catalog ID used to reopen the title details page. */
  catalogId?: string;
  title: string;
  year?: number | null;
  quality?: string;
  poster?: string;
  backdrop?: string;
  rating?: number;
  serverUrl?: string;
  videoUrl?: string;
  category?: string;
  sourceServer?: string;
  isSeries?: boolean;
  seasonNumber?: number | null;
  seasonName?: string;
  episodeNumber?: number | null;
  episodeTitle?: string;
  watchedAt: number;
}

export type WatchHistoryInput = Omit<WatchHistoryItem, "watchedAt">;

const STORAGE_KEY_HISTORY = "dhakaflix_watch_history_v1";
const STORAGE_KEY_WATCHLIST = "dhakaflix_watchlist_v1";
const MAX_HISTORY_ITEMS = 20;

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function catalogIdFromLegacyId(id: string): string {
  for (const marker of [":unnumbered:", ":stream:"]) {
    const markerIndex = id.indexOf(marker);
    if (markerIndex >= 0) return id.slice(0, markerIndex);
  }
  const numbered = /^(.*):S\d+E\d+$/.exec(id);
  return numbered?.[1] || id;
}

function unwrapVideoUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  if (!value.includes("?url=")) return value;
  try {
    const url = new URL(value, "http://localhost");
    return url.searchParams.get("url") || value;
  } catch {
    return value;
  }
}

/** Normalize legacy v1 entries while retaining unknown episode numbers as null. */
export function normalizeWatchHistory(value: unknown): WatchHistoryItem[] {
  if (!Array.isArray(value)) return [];
  const byId = new Map<string, WatchHistoryItem>();

  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object") continue;
    const record = candidate as Partial<WatchHistoryItem>;
    const rawId = typeof record.id === "string" ? record.id.trim() : "";
    const catalogId = (typeof record.catalogId === "string" && record.catalogId.trim()) ||
      catalogIdFromLegacyId(rawId);
    if (!rawId && !catalogId) continue;

    const category = typeof record.category === "string" ? record.category : "";
    const isSeries = record.isSeries === true || record.seasonNumber !== undefined ||
      record.episodeNumber !== undefined || /\b(?:tv|series|anime|cartoon|korean)\b/i.test(category);
    const seasonNumber = optionalNumber(record.seasonNumber);
    const episodeNumber = optionalNumber(record.episodeNumber);
    const videoUrl = unwrapVideoUrl(record.videoUrl);
    const hasCurrentIdentity = rawId.includes(":unnumbered:") ||
      rawId.includes(":stream:") || /:S\d+E\d+$/.test(rawId);
    let id = rawId || catalogId;
    if (!hasCurrentIdentity) {
      if (isSeries) {
        const streamIdentity = encodeURIComponent(videoUrl || rawId || catalogId);
        id = seasonNumber !== null && episodeNumber !== null
          ? `${catalogId}:S${seasonNumber}E${episodeNumber}`
          : seasonNumber === null && episodeNumber !== null
            ? `${catalogId}:stream:${streamIdentity}`
            : `${catalogId}:unnumbered:${streamIdentity}`;
      } else {
        id = catalogId;
      }
    }

    const item = { ...record } as WatchHistoryItem;
    item.id = id;
    item.catalogId = catalogId || undefined;
    item.title = typeof record.title === "string" && record.title ? record.title : "Untitled";
    item.videoUrl = videoUrl;
    item.isSeries = isSeries;
    item.seasonNumber = isSeries ? seasonNumber : undefined;
    item.episodeNumber = isSeries ? episodeNumber : undefined;
    item.watchedAt = typeof record.watchedAt === "number" && Number.isFinite(record.watchedAt)
      ? record.watchedAt
      : 0;

    const previous = byId.get(id);
    if (!previous || item.watchedAt >= previous.watchedAt) byId.set(id, item);
  }

  return [...byId.values()]
    .sort((a, b) => b.watchedAt - a.watchedAt)
    .slice(0, MAX_HISTORY_ITEMS);
}

export function getWatchHistory(): WatchHistoryItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY_HISTORY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    const normalized = normalizeWatchHistory(parsed);
    // Persist migrations/deduplication, but never discard readable history if
    // storage is full or unavailable.
    if (JSON.stringify(parsed) !== JSON.stringify(normalized)) {
      try {
        localStorage.setItem(STORAGE_KEY_HISTORY, JSON.stringify(normalized));
      } catch {}
    }
    return normalized;
  } catch {
    return [];
  }
}

export function addToWatchHistory(item: WatchHistoryInput): WatchHistoryItem[] {
  if (typeof window === "undefined") return [];
  try {
    const history = getWatchHistory();
    const newItem = normalizeWatchHistory([{ ...item, watchedAt: Date.now() }])[0];
    if (!newItem) return history;
    const existingIndex = history.findIndex((h) => h.id === newItem.id);
    if (existingIndex !== -1) history.splice(existingIndex, 1);
    history.unshift(newItem);

    const trimmed = history.slice(0, MAX_HISTORY_ITEMS);
    localStorage.setItem(STORAGE_KEY_HISTORY, JSON.stringify(trimmed));
    return trimmed;
  } catch {
    return [];
  }
}

export function removeFromWatchHistory(id: string): WatchHistoryItem[] {
  if (typeof window === "undefined") return [];
  try {
    const history = getWatchHistory().filter((h) => h.id !== id);
    localStorage.setItem(STORAGE_KEY_HISTORY, JSON.stringify(history));
    return history;
  } catch {
    return [];
  }
}

export function clearWatchHistory(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(STORAGE_KEY_HISTORY);
  } catch {}
}

export function getWatchlist(): CatalogMovie[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY_WATCHLIST);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function toggleWatchlist(movie: CatalogMovie): boolean {
  if (typeof window === "undefined") return false;
  try {
    const list = getWatchlist();
    const index = list.findIndex((m) => m.id === movie.id);
    let added = false;

    if (index !== -1) {
      list.splice(index, 1);
      added = false;
    } else {
      list.unshift(movie);
      added = true;
    }

    localStorage.setItem(STORAGE_KEY_WATCHLIST, JSON.stringify(list.slice(0, 50)));
    return added;
  } catch {
    return false;
  }
}

export function isInWatchlist(id: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    const list = getWatchlist();
    return list.some((m) => m.id === id);
  } catch {
    return false;
  }
}
