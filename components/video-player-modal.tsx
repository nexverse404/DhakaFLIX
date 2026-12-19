"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import type { MoviElement } from "movi-player/react/slim";
import { X, Play, AlertTriangle, Loader2, AudioLines, Cpu } from "lucide-react";
import { useScrollLock } from "@/hooks/use-scroll-lock";
import {
  closeMoviAudioContext,
  planAudioContextDisposal,
} from "@/lib/movi-audio-context";
import { enableSoftwareDecodingAtCurrentPosition } from "@/lib/player-recovery";

// movi-player runs fully in the browser (FFmpeg WASM + WebCodecs), so it is
// loaded only when the player opens and never during server rendering.
const MoviPlayer = dynamic(
  () => import("movi-player/react/slim").then((mod) => mod.MoviPlayer),
  { ssr: false }
);
const MoviSource = dynamic(
  () => import("movi-player/react/slim").then((mod) => mod.MoviSource),
  { ssr: false }
);

const LOAD_TIMEOUT_MS = 20000;
const MAX_EXTERNAL_AUDIO_TRACKS = 8;

export interface BuiltInPlayerSource {
  src: string;
  title: string;
  poster?: string | null;
  /** Real alternate encodes. Empty/undefined keeps the original single-source path. */
  renditions?: Array<{
    src: string;
    label: string;
    height: number;
    default: boolean;
  }>;
  /** Explicit separate audio files; embedded tracks are discovered by Movi. */
  audioTracks?: Array<{ src: string; label: string; language?: string }>;
}

interface LocalAudioTrack {
  src: string;
  label: string;
}

interface PlaybackError {
  title?: string | null;
  message?: string | null;
  canTrySoftware?: boolean;
}

interface PlaybackStatus {
  key: string;
  connecting: boolean;
  error: PlaybackError | null;
}

interface VideoPlayerModalProps {
  source: BuiltInPlayerSource | null;
  onClose: () => void;
}

export function VideoPlayerModal({ source, onClose }: VideoPlayerModalProps) {
  useScrollLock(Boolean(source));

  const [attempt, setAttempt] = useState(0);
  const [timeoutRevision, setTimeoutRevision] = useState(0);
  const [readySession, setReadySession] = useState<string | null>(null);
  const [softwareSession, setSoftwareSession] = useState<string | null>(null);

  // Readiness is not proof that a frame was presented; it only controls this
  // modal's startup indicator. Movi's own watchdog handles frozen pictures.
  const progressRef = useRef<string | null>(null);
  const readyCleanupRef = useRef<(() => void) | null>(null);
  const playerRef = useRef<MoviElement | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const localAudioUrlsRef = useRef<string[]>([]);
  const [audioRevision, setAudioRevision] = useState(0);
  const [audioSelection, setAudioSelection] = useState<{
    sourceSrc: string;
    tracks: LocalAudioTrack[];
  }>({ sourceSrc: "", tracks: [] });
  const [audioNotice, setAudioNotice] = useState<{
    sourceSrc: string;
    message: string;
  } | null>(null);

  const sourceSrc = source?.src ?? "";
  const renditionKey = source?.renditions?.map((rendition) => rendition.src).join("|") ?? "";
  const localAudioTracks = useMemo(
    () => (audioSelection.sourceSrc === sourceSrc ? audioSelection.tracks : []),
    [audioSelection, sourceSrc]
  );
  const declaredAudioTrackCount = source?.audioTracks?.length ?? 0;
  const visibleAudioNotice =
    audioNotice?.sourceSrc === sourceSrc ? audioNotice.message : null;
  const isMixedContent =
    typeof window !== "undefined" &&
    window.location.protocol === "https:" &&
    Boolean(sourceSrc) &&
    /^http:\/\//i.test(sourceSrc);
  const sessionKey = `${attempt}:${sourceSrc}:${renditionKey}:${audioRevision}`;
  const freshStatus = (): PlaybackStatus => ({
    key: sessionKey,
    connecting: Boolean(sourceSrc) && !isMixedContent,
    error: null,
  });
  const [playback, setPlayback] = useState<PlaybackStatus>(freshStatus);

  // Reset status synchronously when the external source/session changes. This
  // is React's render-time adjustment pattern; the timer effect below only
  // responds to external player events and never resets state in its body.
  if (playback.key !== sessionKey) setPlayback(freshStatus());
  const connecting = playback.key === sessionKey
    ? playback.connecting
    : Boolean(sourceSrc) && !isMixedContent;
  const errorInfo = playback.key === sessionKey ? playback.error : null;
  const playerReady = readySession === sessionKey && Boolean(sourceSrc);
  const softwareDecoding = softwareSession === sessionKey;
  const softwarePending = softwareSession === `pending:${sessionKey}`;

  // disconnectedCallback() destroys the WASM player but does not run Movi's
  // full native-fallback cleanup. Dispose before closing so no audio element
  // can survive the modal, and clear any native media as a final safeguard.
  // Movi shares its AudioContext to preserve autoplay unlock between sources.
  // Retain it for replacement/retry, but close our last context on final close.
  const disposePlayer = useCallback((closeAudioContext = false) => {
    readyCleanupRef.current?.();
    readyCleanupRef.current = null;
    const player = playerRef.current;
    playerRef.current = null;
    const disposal = planAudioContextDisposal(player, audioContextRef.current, closeAudioContext);
    audioContextRef.current = disposal.retainedContext;
    const contextToClose = disposal.contextToClose;

    if (player) {
      try {
        player.pause();
      } catch {
        // The player may already be destroyed.
      }
      try {
        player.dispose();
      } catch {
        // Continue with the native-media safeguard below.
      }
      player.shadowRoot?.querySelectorAll<HTMLMediaElement>("video, audio").forEach((media) => {
        try {
          media.pause();
          media.removeAttribute("src");
          media.load();
        } catch {
          // A detached media element is already released.
        }
      });
    }
    void closeMoviAudioContext(contextToClose);
  }, []);

  const handleClose = useCallback(() => {
    disposePlayer(true);
    setAudioSelection({ sourceSrc: "", tracks: [] });
    setAudioNotice(null);
    onClose();
  }, [disposePlayer, onClose]);

  useEffect(() => {
    if (!source) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Let the browser leave fullscreen first, then close on the next Escape.
      if (typeof document !== "undefined" && document.fullscreenElement) return;
      handleClose();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [source, handleClose]);

  // Final unmount closes the last shared context even when a parent removes
  // the modal without calling handleClose. The ref makes cleanup order safe.
  useEffect(() => () => disposePlayer(true), [disposePlayer]);

  // Also covers a direct source-to-source replacement, not just closing the
  // whole modal. React runs the old session's cleanup before the new onReady.
  useEffect(() => () => disposePlayer(false), [disposePlayer, sessionKey]);

  // Revoke object URLs only after their source is closed or replaced.
  useEffect(() => {
    return () => {
      for (const url of localAudioUrlsRef.current) URL.revokeObjectURL(url);
      localAudioUrlsRef.current = [];
    };
  }, [sourceSrc]);

  // Some load failures never send an error event. Watch for progress and
  // show a clear message instead of spinning forever.
  useEffect(() => {
    if (!sourceSrc || isMixedContent) return;
    progressRef.current = null;

    const timer = setTimeout(() => {
      if (progressRef.current === sessionKey) return;
      setPlayback((previous) => {
        if (previous.key !== sessionKey) return previous;
        return {
          key: sessionKey,
          connecting: false,
          error: previous.error ?? {
            title: "Video is taking too long to load",
            message:
              "The player did not start within 20 seconds. Check that this PC can reach the DhakaFLIX servers on the BDIX network, then try again.",
          },
        };
      });
    }, LOAD_TIMEOUT_MS);

    return () => clearTimeout(timer);
  }, [sourceSrc, sessionKey, timeoutRevision, isMixedContent]);

  const handleReady = useCallback((el: MoviElement) => {
    readyCleanupRef.current?.();
    playerRef.current = el;
    setReadySession(sessionKey);
    const markProgress = () => {
      progressRef.current = sessionKey;
      const actualSoftware = el.player?.isSoftwareDecoding() ?? false;
      setSoftwareSession((current) => {
        if (current === `pending:${sessionKey}`) return current;
        // Movi may deliberately retry hardware after a rendition switch.
        // Reflect that fact instead of leaving a stale "Software On" button.
        return actualSoftware ? sessionKey : null;
      });
      setPlayback((previous) => previous.key === sessionKey
        ? { key: sessionKey, connecting: false, error: null }
        : previous
      );
    };
    el.addEventListener("playing", markProgress);
    el.addEventListener("canplay", markProgress);
    readyCleanupRef.current = () => {
      el.removeEventListener("playing", markProgress);
      el.removeEventListener("canplay", markProgress);
    };
  }, [sessionKey]);

  const handleErrorDisplay = useCallback(
    (info: {
      title: string | null;
      message: string | null;
      canRetry: boolean;
      canTrySoftware: boolean;
    }) => {
      setPlayback((previous) => previous.key === sessionKey
        ? { key: sessionKey, connecting: false, error: info }
        : previous
      );
    },
    [sessionKey]
  );

  const handleRetry = useCallback(() => {
    disposePlayer();
    setAudioNotice(null);
    progressRef.current = null;
    setAttempt((prev) => prev + 1);
  }, [disposePlayer]);

  const handleAddAudio = useCallback(
    (files: FileList | null) => {
      if (!files?.length || !sourceSrc) return;
      const remaining =
        MAX_EXTERNAL_AUDIO_TRACKS - declaredAudioTrackCount - localAudioTracks.length;
      if (remaining <= 0) {
        setAudioNotice({
          sourceSrc,
          message: `Up to ${MAX_EXTERNAL_AUDIO_TRACKS} separate audio tracks can be added.`,
        });
        return;
      }
      const supported = Array.from(files).filter(
        (file) =>
          file.type.startsWith("audio/") ||
          /\.(?:mp3|m4a|m4b|aac|flac|wav|ogg|oga|opus|ac3|ec3|eac3|mka|dts|mkv)$/i.test(file.name)
      );
      if (supported.length === 0) {
        setAudioNotice({
          sourceSrc,
          message: "Choose an audio file or an MKV/MKA file containing an audio track.",
        });
        return;
      }
      const added = supported.slice(0, remaining).map((file) => {
        const url = URL.createObjectURL(file);
        localAudioUrlsRef.current.push(url);
        return { src: url, label: file.name };
      });
      disposePlayer();
      setAudioSelection({
        sourceSrc,
        tracks: [...localAudioTracks, ...added],
      });
      setAudioNotice({
        sourceSrc,
        message: `${added.length} separate audio ${added.length === 1 ? "track" : "tracks"} added. Use the player's Audio menu to switch when multiple tracks are available.`,
      });
      progressRef.current = null;
      setAudioRevision((prev) => prev + 1);
    },
    [declaredAudioTrackCount, disposePlayer, localAudioTracks, sourceSrc]
  );

  // Manual recovery for a frozen picture with continuing audio. This is also
  // useful for diagnosing heavy 10-bit HEVC/AV1 without waiting for an error.
  const handleTrySoftware = useCallback(() => {
    const player = playerRef.current;
    if (!player || softwareDecoding || softwarePending) return;
    progressRef.current = null;
    setTimeoutRevision((previous) => previous + 1);
    setSoftwareSession(`pending:${sessionKey}`);
    setPlayback((previous) => previous.key === sessionKey
      ? { key: sessionKey, connecting: true, error: null }
      : previous
    );
    void enableSoftwareDecodingAtCurrentPosition(
      player,
      () => playerRef.current === player
    ).then(() => {
      if (playerRef.current !== player) return;
      setSoftwareSession(player.player?.isSoftwareDecoding() ? sessionKey : null);
    }).catch((err) => {
      if (playerRef.current !== player) return;
      setSoftwareSession(null);
      console.error("Software decoding failed:", err);
      setPlayback((previous) => previous.key === sessionKey
        ? {
            key: sessionKey,
            connecting: false,
            error: {
              title: "Software decoding failed",
              message: "The switch to software decoding did not work. Close the player and try again.",
            },
          }
        : previous
      );
    });
  }, [sessionKey, softwareDecoding, softwarePending]);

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
  const softwareButtonLabel = softwarePending
    ? "Starting software decoding"
    : softwareDecoding ? "Software decoding is on" : "Try software decoding";
  const softwareButtonText = softwarePending
    ? "Starting…"
    : softwareDecoding ? "Software On" : "Software";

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
          {!isMixedContent && (
            <button
              type="button"
              onClick={handleTrySoftware}
              disabled={!playerReady || softwareDecoding || softwarePending}
              aria-pressed={softwareDecoding}
              className="min-h-[36px] inline-flex items-center gap-1.5 px-2.5 rounded-lg bg-white/10 hover:bg-white/20 text-neutral-300 hover:text-white transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              aria-label={softwareButtonLabel}
              title="If the picture is frozen while audio continues, rebuild with software decoding. This can use more CPU and battery."
            >
              <Cpu className="w-4 h-4" />
              <span className="hidden sm:inline text-[11px] font-medium">
                {softwareButtonText}
              </span>
            </button>
          )}
          <input
            ref={audioInputRef}
            type="file"
            multiple
            className="hidden"
            accept="audio/*,.mka,.mkv,.mp3,.m4a,.m4b,.aac,.flac,.wav,.ogg,.oga,.opus,.ac3,.ec3,.eac3,.dts"
            onChange={(event) => {
              handleAddAudio(event.target.files);
              event.target.value = "";
            }}
          />
          <button
            type="button"
            onClick={() => audioInputRef.current?.click()}
            className="min-h-[36px] inline-flex items-center gap-1.5 px-2.5 rounded-lg bg-white/10 hover:bg-white/20 text-neutral-300 hover:text-white transition cursor-pointer"
            aria-label="Add separate audio tracks"
            title="Add separate audio files. Embedded multi-audio tracks are detected automatically."
          >
            <AudioLines className="w-4 h-4" />
            <span className="hidden sm:inline text-[11px] font-medium">Audio</span>
            {declaredAudioTrackCount + localAudioTracks.length > 0 && (
              <span className="text-[10px] text-neutral-400">
                {declaredAudioTrackCount + localAudioTracks.length}
              </span>
            )}
          </button>
          <span className="hidden lg:inline-flex items-center gap-1.5 text-[11px] text-neutral-500">
            Press
            <kbd className="px-1.5 py-0.5 rounded border border-white/15 bg-white/5 font-mono text-[10px] text-neutral-300">
              Esc
            </kbd>
            to close
          </span>
          <button
            onClick={handleClose}
            className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-neutral-300 hover:text-white transition min-w-[36px] min-h-[36px] flex items-center justify-center cursor-pointer"
            aria-label="Close player"
            title="Close player"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {visibleAudioNotice && (
        <div className="px-4 py-2 bg-[#151518] border-b border-white/10 text-[11px] leading-relaxed text-neutral-400 shrink-0">
          {visibleAudioNotice}
        </div>
      )}

      {/* Player Stage */}
      <div className="flex-1 min-h-0 flex items-center justify-center p-2 sm:p-4">
        <div className="relative w-full max-w-7xl max-h-full aspect-video flex items-center justify-center rounded-xl overflow-hidden bg-black ring-1 ring-white/10 shadow-2xl shadow-black">
          {source.src && !isMixedContent ? (
            <MoviPlayer
              key={sessionKey}
              buffersize={64}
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
              onErrorDisplay={handleErrorDisplay}
            >
              {source.renditions && source.renditions.length > 0 ? (
                source.renditions.map((rendition) => (
                  <MoviSource
                    key={rendition.src}
                    src={rendition.src}
                    label={rendition.label}
                    height={rendition.height}
                    default={rendition.default}
                  />
                ))
              ) : (
                <MoviSource src={source.src} />
              )}
              {(source.audioTracks || []).map((track) => (
                <MoviSource
                  key={track.src}
                  src={track.src}
                  kind="audio"
                  srcLang={track.language}
                  label={track.label}
                />
              ))}
              {localAudioTracks.map((track) => (
                <MoviSource
                  key={track.src}
                  src={track.src}
                  kind="audio"
                  label={track.label}
                />
              ))}
            </MoviPlayer>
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
                {!isMixedContent && errorInfo?.canTrySoftware && !softwareDecoding && !softwarePending && (
                  <button
                    onClick={handleTrySoftware}
                    className="px-4 py-2 rounded-lg bg-[#e50914] hover:bg-red-600 text-white text-xs font-bold transition active:scale-95 cursor-pointer"
                  >
                    Try Software Decoding
                  </button>
                )}
                {!isMixedContent && (
                  <button
                    onClick={handleRetry}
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
                  onClick={handleClose}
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
