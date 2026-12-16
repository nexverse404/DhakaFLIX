"use client";

import { useSyncExternalStore } from "react";

type TauriWindow = Window & { __TAURI_INTERNALS__?: unknown };

const subscribe = () => () => {};

/**
 * True only when the app runs on the user's own PC: the Tauri desktop app or
 * a local Next.js server (http://localhost:3000 or http://127.0.0.1:3000).
 * On Vercel and other remote HTTPS hosts this returns false.
 */
export function isLocalPlaybackAvailable(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
    return true;
  }
  return Boolean((window as TauriWindow).__TAURI_INTERNALS__);
}

/**
 * Client hook for local playback detection.
 * Returns false during server render and hydration, then the real value.
 */
export function useLocalPlayback(): boolean {
  return useSyncExternalStore(subscribe, isLocalPlaybackAvailable, () => false);
}
