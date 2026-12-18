"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import type { MoviElement } from "movi-player/react/slim";
import { X, Play, AlertTriangle, Loader2 } from "lucide-react";
import { useScrollLock } from "@/hooks/use-scroll-lock";

// movi-player runs fully in the browser (FFmpeg WASM + WebCodecs), so it is
// loaded only when the player opens and never during server rendering.
const MoviPlayer = dynamic(
  () => import("movi-player/react/slim").then((mod) => mod.MoviPlayer),
  { ssr: false }
);

const LOAD_TIMEOUT_MS = 20000;

export interface BuiltInPlayerSource {
  src: string;
  title: string;
  poster?: string | null;
}

interface VideoPlayerModalProps {
  source: BuiltInPlayerSource | null;
  onClose: () => void;
}

export function VideoPlayerModal({ source, onClose }: VideoPlayerModalProps) {
  useScrollLock(Boolean(source));

  const [attempt, setAttempt] = useState(0);
  const [connecting, setConnecting] = useState(false);
  const [errorInfo, setErrorInfo] = useState<{
    title?: string | null;
    message?: string | null;
    canTrySoftware?: boolean;
  } | null>(null);

  // Set to true when the player reports it can show frames.
  const progressRef = useRef(false);
  const readyCleanupRef = useRef<(() => void) | null>(null);
  const playerRef = useRef<MoviElement | null>(null);

  const isMixedContent =
    typeof window !== "undefined" &&
    window.location.protocol === "https:" &&
    Boolean(source?.src) &&
    /^http:\/\//i.test(source!.src);

  useEffect(() => {
    if (!source) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Let the browser leave fullscreen first, then close on the next Escape.
      if (typeof document !== "undefined" && document.fullscreenElement) return;
      onClose();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [source, onClose]);

  // Remove the media event listeners when the player unmounts.
  useEffect(() => {
    return () => {
      readyCleanupRef.current?.();
      readyCleanupRef.current = null;
      playerRef.current = null;
    };
  }, []);

  // Some load failures never send an error event. Watch for progress and
  // show a clear message instead of spinning forever.
  useEffect(() => {
    if (!source) return;
    progressRef.current = false;
    setErrorInfo(null);
    setConnecting(Boolean(source.src) && !isMixedContent);
    if (isMixedContent) return;

    const timer = setTimeout(() => {
      if (progressRef.current) return;
      setConnecting(false);
      setErrorInfo(
        (prev) =>
          prev ?? {
            title: "Video is taking too long to load",
            message:
              "The player did not start within 20 seconds. Check that this PC can reach the DhakaFLIX servers on the BDIX network, then try again.",
          }
      );
    }, LOAD_TIMEOUT_MS);

    return () => clearTimeout(timer);
  }, [source, attempt, isMixedContent]);

  const handleReady = useCallback((el: MoviElement) => {
    readyCleanupRef.current?.();
    playerRef.current = el;
    const markProgress = () => {
      progressRef.current = true;
      setConnecting(false);
      setErrorInfo(null);
    };
    el.addEventListener("playing", markProgress);
    el.addEventListener("canplay", markProgress);
    readyCleanupRef.current = () => {
      el.removeEventListener("playing", markProgress);
      el.removeEventListener("canplay", markProgress);
    };
  }, []);

  const handlePlay = useCallback(() => {
    progressRef.current = true;
    setConnecting(false);
    setErrorInfo(null);
  }, []);

  // Fallback for heavy files (8K, 10-bit HEVC) whose hardware decoder fails.
  const handleTrySoftware = useCallback(() => {
    const player = playerRef.current;
    if (!player) return;
    setErrorInfo(null);
    progressRef.current = false;
    setConnecting(true);
    void player.enableSoftwareDecoding().catch((err) => {
      console.error("Software decoding failed:", err);
      setConnecting(false);
      setErrorInfo({
        title: "Software decoding failed",
        message: "The switch to software decoding did not work. Close the player and try again.",
      });
    });
  }, []);

  if (!source) return null;

  const mixedContentError = isMixedContent
    ? {
        title: "Use the DhakaFLIX desktop app to watch",
        message:
          "This page is loaded over HTTPS. Browsers block direct http:// DhakaFLIX video on an HTTPS page. Open the DhakaFLIX desktop app on your PC to watch.",
      }
    : null;
  const visibleError = errorInfo || mixedContentError;
  const showLoading = connecting && !visibleError && !isMixedContent;

  return (
    <div
      className="fixed inset-0 z-[80] flex flex-col bg-[#08080a]/97 backdrop-blur-md animate-fade-in overscroll-contain"
      role="dialog"
      aria-modal="true"
      aria-label={source.title}
    >
      {/* Top Bar */}
      <div className="flex items-center justify-between gap-3 px-3 sm:px-5 py-3 bg-gradient-to-b from-[#151518] to-[#101013] border-b border-white/10 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="bg-[#e50914] text-white text-[10px] font-black px-2 py-0.5 rounded uppercase tracking-wide shrink-0">
            Built-in Player
          </span>
          <h3 className="text-xs sm:text-sm font-bold text-white truncate">
            {source.title}
          </h3>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <span className="hidden lg:inline-flex items-center gap-1.5 text-[11px] text-neutral-500">
            Press
            <kbd className="px-1.5 py-0.5 rounded border border-white/15 bg-white/5 font-mono text-[10px] text-neutral-300">
              Esc
            </kbd>
            to close
          </span>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-neutral-300 hover:text-white transition min-w-[36px] min-h-[36px] flex items-center justify-center cursor-pointer"
            aria-label="Close player"
            title="Close player"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Player Stage */}
      <div className="flex-1 min-h-0 flex items-center justify-center p-2 sm:p-4">
        <div className="relative w-full max-w-7xl max-h-full aspect-video flex items-center justify-center rounded-xl overflow-hidden bg-black ring-1 ring-white/10 shadow-2xl shadow-black">
          {source.src && !isMixedContent ? (
            <MoviPlayer
              key={attempt}
              // The wrapper writes props in JSX order. Set the cap before src;
              // the postinstall patch also applies it during source construction.
              buffersize={64}
              src={source.src}
              poster={source.poster || undefined}
              title={source.title}
              controls
              autoplay
              playsinline
              smoothwarning
              nolinkwarning
              subtitlepicker
              persist="volume speed audiolang subtitlelang"
              persistkey="dhakaflix"
              theme="dark"
              themecolor="#e50914"
              wasmurl="/movi.wasm"
              fallback="native"
              className="w-full h-full"
              style={{ width: "100%", height: "100%" }}
              onReady={handleReady}
              onPlay={handlePlay}
              onErrorDisplay={(info) => {
                setConnecting(false);
                setErrorInfo(info);
              }}
            />
          ) : (
            <div className="flex flex-col items-center justify-center gap-3 text-neutral-400 text-sm">
              <Play className="w-8 h-8 text-neutral-600" />
              <span>
                {source.src
                  ? "The video cannot load on an HTTPS page."
                  : "No playable video stream found for this title."}
              </span>
            </div>
          )}

          {showLoading && (
            <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center">
              <div className="flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-black/75 border border-white/10 text-[11px] font-medium text-neutral-300 backdrop-blur-sm">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#e50914]" />
                <span>Starting the built-in player…</span>
              </div>
            </div>
          )}

          {visibleError && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 p-5 sm:p-8 bg-black/90 text-center">
              <AlertTriangle className="w-8 h-8 text-amber-400" />
              <p className="text-sm sm:text-base font-bold text-white">
                {visibleError.title || "Could not play this video"}
              </p>
              <p className="text-xs sm:text-sm text-neutral-400 max-w-md leading-relaxed">
                {visibleError.message ||
                  "The video stream could not be loaded. Check your network connection and try again."}
              </p>
              <p className="text-[11px] text-neutral-500 max-w-md leading-relaxed">
                This player loads the video through the local DhakaFLIX app on this PC,
                so this PC must be on the BDIX network.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {!isMixedContent && errorInfo?.canTrySoftware && (
                  <button
                    onClick={handleTrySoftware}
                    className="px-4 py-2 rounded-lg bg-[#e50914] hover:bg-red-600 text-white text-xs font-bold transition active:scale-95 cursor-pointer"
                  >
                    Try Software Decoding
                  </button>
                )}
                {!isMixedContent && (
                  <button
                    onClick={() => {
                      setErrorInfo(null);
                      progressRef.current = false;
                      setAttempt((prev) => prev + 1);
                    }}
                    className={`px-4 py-2 rounded-lg text-xs font-bold transition active:scale-95 cursor-pointer ${
                      errorInfo?.canTrySoftware
                        ? "bg-white/10 hover:bg-white/20 text-neutral-200"
                        : "bg-[#e50914] hover:bg-red-600 text-white"
                    }`}
                  >
                    Try Again
                  </button>
                )}
                <button
                  onClick={onClose}
                  className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-neutral-200 text-xs font-bold transition active:scale-95 cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
