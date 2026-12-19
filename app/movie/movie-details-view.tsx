"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Download,
  Copy,
  Check,
  Star,
  HardDrive,
  Loader2,
  Film,
  Tv,
  Play,
  Bookmark,
  BookmarkCheck,
  X,
} from "lucide-react";
import type { CatalogMovie } from "@/lib/catalog-types";
import { DhakaFlixStream, DhakaEpisode, DhakaEpisodeVariant, DhakaSeason } from "@/lib/dhakaflix";
import { MoviePosterPlaceholder } from "@/components/movie-poster-placeholder";
import { SiteHeader } from "@/components/site-header";
import { MobileNavBar } from "@/components/mobile-nav-bar";
import { VideoPlayerModal, BuiltInPlayerSource } from "@/components/video-player-modal";
import { addToWatchHistory, isInWatchlist, toggleWatchlist } from "@/lib/user-store";
import { classifyMedia } from "@/lib/media-classification";
import { buildPlayerRenditions } from "@/lib/player-renditions";
import {
  initialEpisodeSelection,
  reconcileRefreshedSelection,
} from "@/lib/episode-refresh";
import { isLocalPlaybackAvailable, useLocalPlayback } from "@/lib/app-mode";
import {
  resolveClientStreams,
  resolveClientSeasons,
  CatalogMovieWithSeasons,
} from "@/lib/dhakaflix-client";
import {
  unwrapStreamUrl,
  buildLocalStreamUrl,
  buildLocalDownloadUrl,
} from "@/lib/relay-config";

function episodeNumberLabel(value: number | null | undefined): string {
  return value === null || value === undefined ? "?" : String(value);
}

function seasonNumberLabel(value: number | null | undefined): string {
  return value === null || value === undefined ? "?" : String(value);
}

function YoutubeIcon({ className = "w-4 h-4", ...props }: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} {...props}>
      <path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z" />
    </svg>
  );
}

interface MovieDetailsViewProps {
  initialMovie: CatalogMovie | null;
  id: string;
}

export function MovieDetailsView({ initialMovie, id }: MovieDetailsViewProps) {
  const router = useRouter();
  // True on the Tauri desktop app and on http://localhost:3000.
  // Remote builds (Vercel) are catalog-only and hide all stream actions.
  const canStream = useLocalPlayback();
  const [movie, setMovie] = useState<CatalogMovie | null>(initialMovie);
  const [movieLoading, setMovieLoading] = useState(!initialMovie);

  const [streams, setStreams] = useState<DhakaFlixStream[]>([]);
  const [loadingStreams, setLoadingStreams] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [imgError, setImgError] = useState(false);
  const [backdropError, setBackdropError] = useState(false);
  const [isSavedInWatchlist, setIsSavedInWatchlist] = useState(false);
  const [toastMessage, setToastMessage] = useState<{ text: string; type: "success" | "error" } | null>(null);

  // TV & Web Series Episode Collection State
  const [isSeries, setIsSeries] = useState(false);
  const [seasons, setSeasons] = useState<DhakaSeason[]>([]);
  const [episodeSelection, setEpisodeSelection] = useState<{
    seasonNumber: number | null;
    episode: DhakaEpisode | null;
  }>({ seasonNumber: null, episode: null });
  const activeSeasonNumber = episodeSelection.seasonNumber;
  const selectedEpisode = episodeSelection.episode;

  // Built-in Browser Video Player State
  const [playerSource, setPlayerSource] = useState<BuiltInPlayerSource | null>(null);

  // YouTube Web Player State
  const [trailerOpen, setTrailerOpen] = useState(false);
  const [trailerLoading, setTrailerLoading] = useState(false);
  const [trailerData, setTrailerData] = useState<{
    embedUrl: string;
    trailerTitle: string;
    youtubeUrl?: string;
  } | null>(null);

  // Timers for toasts and the "copied" state so they clear on unmount.
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Desktop mouse drag-to-scroll refs & handlers for horizontal secondary actions bar
  const actionsBarRef = useRef<HTMLDivElement>(null);
  const isDraggingActionsRef = useRef(false);
  const startXActionsRef = useRef(0);
  const scrollLeftActionsRef = useRef(0);
  const hasMovedActionsRef = useRef(false);

  const handleActionsMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches)) return;
    if (!actionsBarRef.current) return;
    isDraggingActionsRef.current = true;
    hasMovedActionsRef.current = false;
    startXActionsRef.current = e.pageX - actionsBarRef.current.offsetLeft;
    scrollLeftActionsRef.current = actionsBarRef.current.scrollLeft;
  };

  const handleActionsMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isDraggingActionsRef.current || !actionsBarRef.current) return;
    if (typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches) return;
    const x = e.pageX - actionsBarRef.current.offsetLeft;
    const walk = (x - startXActionsRef.current) * 1.5;
    if (Math.abs(walk) > 5) {
      hasMovedActionsRef.current = true;
    }
    actionsBarRef.current.scrollLeft = scrollLeftActionsRef.current - walk;
  };

  const handleActionsMouseUpOrLeave = () => {
    isDraggingActionsRef.current = false;
  };

  const handleActionsClickCapture = (e: React.MouseEvent) => {
    if (hasMovedActionsRef.current) {
      e.preventDefault();
      e.stopPropagation();
      hasMovedActionsRef.current = false;
    }
  };

  // Desktop mouse drag-to-scroll refs & handlers for season selector tabs
  const seasonTabsRef = useRef<HTMLDivElement>(null);
  const isDraggingSeasonsRef = useRef(false);
  const startXSeasonsRef = useRef(0);
  const scrollLeftSeasonsRef = useRef(0);
  const hasMovedSeasonsRef = useRef(false);

  const handleSeasonsMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches)) return;
    if (!seasonTabsRef.current) return;
    isDraggingSeasonsRef.current = true;
    hasMovedSeasonsRef.current = false;
    startXSeasonsRef.current = e.pageX - seasonTabsRef.current.offsetLeft;
    scrollLeftSeasonsRef.current = seasonTabsRef.current.scrollLeft;
  };

  const handleSeasonsMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isDraggingSeasonsRef.current || !seasonTabsRef.current) return;
    if (typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches) return;
    const x = e.pageX - seasonTabsRef.current.offsetLeft;
    const walk = (x - startXSeasonsRef.current) * 1.5;
    if (Math.abs(walk) > 5) {
      hasMovedSeasonsRef.current = true;
    }
    seasonTabsRef.current.scrollLeft = scrollLeftSeasonsRef.current - walk;
  };

  const handleSeasonsMouseUpOrLeave = () => {
    isDraggingSeasonsRef.current = false;
  };

  const handleSeasonsClickCapture = (e: React.MouseEvent) => {
    if (hasMovedSeasonsRef.current) {
      e.preventDefault();
      e.stopPropagation();
      hasMovedSeasonsRef.current = false;
    }
  };

  const handleDownloadClick = (
    _e: React.MouseEvent<HTMLAnchorElement>,
    title: string
  ) => {
    showToast({
      text: `Starting download for "${title}"... Check your browser downloads.`,
      type: "success",
    });
  };

  const showToast = useCallback((msg: { text: string; type: "success" | "error" }) => {
    setToastMessage(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToastMessage(null), 4000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  // Sync Watchlist state on mount or movie change
  useEffect(() => {
    if (movie?.id) {
      setIsSavedInWatchlist(isInWatchlist(movie.id));
    }
  }, [movie]);

  // Fetch movie if initialMovie was null
  useEffect(() => {
    if (initialMovie) {
      setMovie(initialMovie);
      setMovieLoading(false);
      return;
    }

    let isMounted = true;
    const controller = new AbortController();
    setMovie(null);
    setMovieLoading(true);

    fetch(`/api/media/movie?id=${encodeURIComponent(id)}`, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error("Not found");
        return res.json();
      })
      .then((data) => {
        if (isMounted) {
          setMovie(data.movie ?? null);
        }
      })
      .catch((err: unknown) => {
        if (err instanceof Error && err.name === "AbortError") return;
        console.error("Failed to fetch movie details:", err);
      })
      .finally(() => {
        if (isMounted) setMovieLoading(false);
      });

    return () => {
      isMounted = false;
      controller.abort();
    };
  }, [id, initialMovie]);

  // Resolve streams & episodes in the browser directly from DhakaFLIX servers.
  useEffect(() => {
    if (!movie) return;
    setImgError(false);
    setBackdropError(false);
    setCopiedUrl(null);
    setPlayerSource(null);
    setTrailerOpen(false);
    setTrailerData(null);

    const movieWithSeasons = movie as CatalogMovieWithSeasons;
    const snapshotSeasons = Array.isArray(movieWithSeasons.seasons) ? movieWithSeasons.seasons : [];
    const isLikelySeries = classifyMedia({
      category: movie.category,
      serverUrl: movie.serverUrl,
      rawName: movie.rawName || movie.videoFileName,
      title: movie.title,
      hasSnapshotSeasons: snapshotSeasons.length > 0,
    }) === "series";

    // Remote builds (Vercel) show catalog details only. Skip live folder scans.
    if (!isLocalPlaybackAvailable()) {
      setIsSeries(isLikelySeries);
      setSeasons(snapshotSeasons);
      setStreams([]);
      setLoadingStreams(false);
      setEpisodeSelection(initialEpisodeSelection(snapshotSeasons));
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    if (isLikelySeries) {
      // Snapshot episodes remain usable while the live folder scan refreshes
      // them. Only a title with no snapshot needs the blocking scanner UI.
      setLoadingStreams(snapshotSeasons.length === 0);
      setStreams([]);
      setIsSeries(true);
      setSeasons(snapshotSeasons);
      setEpisodeSelection(initialEpisodeSelection(snapshotSeasons));

      resolveClientSeasons(movieWithSeasons, controller.signal)
        .then((resolvedSeasons) => {
          if (cancelled) return;
          const finalSeasons = resolvedSeasons.length > 0 ? resolvedSeasons : snapshotSeasons;
          setSeasons(finalSeasons);
          setEpisodeSelection((current) =>
            reconcileRefreshedSelection(finalSeasons, current)
          );
        })
        .catch((err: unknown) => {
          if (err instanceof Error && err.name === "AbortError") return;
          console.error("Error finding episodes:", err);
        })
        .finally(() => {
          if (!cancelled) setLoadingStreams(false);
        });
    } else {
      setIsSeries(false);
      setSeasons([]);
      setEpisodeSelection({ seasonNumber: null, episode: null });

      // Show the catalog's direct file at once while the live folder listing loads.
      if (movie.videoUrl) {
        setStreams([
          {
            title: movie.title,
            year: movie.year,
            quality: movie.quality,
            fileName: movie.videoFileName || `${movie.title}.mkv`,
            streamUrl: movie.videoUrl,
            folderUrl: movie.serverUrl,
            fileSizeBytes: 0,
            fileSizeFormatted: movie.videoFileSize || "",
            sourceServer: movie.sourceServer || "Server 14",
            category: movie.category,
            modifiedDate: movie.modifiedDate || "Unknown",
          },
        ]);
        setLoadingStreams(false);
      } else {
        setStreams([]);
        setLoadingStreams(true);
      }

      resolveClientStreams(movie, controller.signal)
        .then((liveStreams) => {
          if (cancelled) return;
          if (liveStreams.length > 0) setStreams(liveStreams);
        })
        .catch((err: unknown) => {
          if (err instanceof Error && err.name === "AbortError") return;
          console.error("Error finding streams:", err);
        })
        .finally(() => {
          if (!cancelled) setLoadingStreams(false);
        });
    }

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [movie]);

  // Handle escape key for trailer modal
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && trailerOpen) {
        setTrailerOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [trailerOpen]);

  const handleCopy = (url: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(url)
        .then(() => {
          setCopiedUrl(url);
          showToast({ text: "Stream URL copied to clipboard", type: "success" });
          if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
          copiedTimerRef.current = setTimeout(() => setCopiedUrl(null), 2000);
        })
        .catch(() => {
          showToast({ text: "Failed to copy link", type: "error" });
        });
    }
  };

  const handleToggleWatchlist = () => {
    if (!movie) return;
    const added = toggleWatchlist(movie);
    setIsSavedInWatchlist(added);
    showToast({
      text: added ? `Added "${movie.title}" to Watchlist` : `Removed "${movie.title}" from Watchlist`,
      type: "success",
    });
  };

  const handleOpenTrailer = async () => {
    if (!movie) return;
    if (trailerData) {
      setTrailerOpen(true);
      return;
    }

    setTrailerLoading(true);
    try {
      const cleanTitle = movie.title.replace(/[\(\[]?TV\s+(?:Mini\s+)?Series[^\)\]]*[\)\]]?/i, "").trim();
      const res = await fetch(
        `/api/media/trailer?title=${encodeURIComponent(cleanTitle || movie.title)}&year=${movie.year ?? ""}&type=${isSeries ? "tv" : "movie"}`
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.embedUrl) {
        setTrailerData(data);
        setTrailerOpen(true);
      } else if (data.youtubeSearchUrl) {
        window.open(data.youtubeSearchUrl, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      console.error("Failed to load trailer:", err);
      showToast({ text: "Failed to load trailer", type: "error" });
    } finally {
      setTrailerLoading(false);
    }
  };

  // Open a stream in the built-in player (supports MKV, MP4, H.264, HEVC, AV1, AC-3 and more).
  // Desktop app only. Playback goes through the local app server on this PC.
  const openBuiltInPlayer = (
    streamUrl: string,
    title: string,
    episodeOverride?: DhakaEpisode
  ) => {
    if (!streamUrl || !streamUrl.trim() || streamUrl.endsWith("/")) {
      showToast({ text: `No playable video stream found for "${title}"`, type: "error" });
      return;
    }
    const playerUrl = buildLocalStreamUrl(streamUrl);
    const episode = episodeOverride ?? (isSeries ? activeEpisode : null);
    const selectedCandidate = episode || streams.find(
      (stream) => stream.streamUrl === streamUrl
    ) || {
      streamUrl,
      quality: movie?.quality,
      fileName: movie?.videoFileName || title,
    };
    const candidates = episode
      ? [episode, ...(episode.variants || [])]
      : streams.length > 0 ? streams : [selectedCandidate];
    const renditions = buildPlayerRenditions(selectedCandidate, candidates).map(
      (rendition) => ({
        src: buildLocalStreamUrl(rendition.streamUrl),
        label: rendition.label,
        height: rendition.height,
        default: rendition.selected,
      })
    );
    setPlayerSource({
      src: playerUrl,
      title,
      poster: backdropSource || null,
      renditions: renditions.length > 0 ? renditions : undefined,
    });

    const historyId = isSeries && episode
      ? episode.episodeNumber === null || episode.episodeNumber === undefined
        ? `${movie?.id || "series"}:unnumbered:${encodeURIComponent(streamUrl)}`
        : episode.seasonNumber === null || episode.seasonNumber === undefined
          ? `${movie?.id || "series"}:stream:${encodeURIComponent(streamUrl)}`
          : `${movie?.id || "series"}:S${episode.seasonNumber}E${episode.episodeNumber}`
      : movie?.id || encodeURIComponent(streamUrl);
    addToWatchHistory({
      id: historyId,
      catalogId: movie?.id,
      title: movie?.title || title,
      year: movie?.year,
      quality: episode?.quality || movie?.quality,
      poster: movie?.poster,
      backdrop: movie?.backdrop,
      rating: movie?.rating,
      serverUrl: movie?.serverUrl,
      videoUrl: streamUrl,
      category: movie?.category,
      sourceServer: movie?.sourceServer,
      isSeries,
      seasonNumber: isSeries && episode ? episode.seasonNumber : undefined,
      seasonName: isSeries ? currentSeason?.seasonName : undefined,
      episodeNumber: isSeries && episode ? episode.episodeNumber : undefined,
      episodeTitle: isSeries ? episode?.title : undefined,
    });
  };

  const handlePlayActiveInBrowser = () => {
    if (!movie) return;
    if (isSeries) {
      if (activeEpisode) {
        openBuiltInPlayer(
          activeEpisode.streamUrl,
          `${movie.title} S${seasonNumberLabel(activeSeasonNumber)}E${episodeNumberLabel(activeEpisode.episodeNumber)} - ${activeEpisode.title}`,
          activeEpisode
        );
      } else {
        const el = document.getElementById("episodes-section");
        if (el) {
          el.scrollIntoView({ behavior: "smooth" });
        }
        showToast({ text: "Please select an episode below to stream.", type: "error" });
      }
    } else {
      openBuiltInPlayer(primaryStreamUrl, primaryTitle);
    }
  };

  // Resolve currently active season & episode
  const currentSeason =
    seasons.find((s) => s.seasonNumber === activeSeasonNumber) || seasons[0] || null;
  const currentEpisodes = currentSeason?.episodes || [];
  const activeEpisode = selectedEpisode || currentEpisodes[0] || null;
  const totalEpisodeCount = seasons.reduce((acc, s) => acc + s.episodes.length, 0);

  const primaryStream = streams.length > 0 ? streams[0] : null;
  const primaryStreamUrl = activeEpisode
    ? activeEpisode.streamUrl
    : primaryStream?.streamUrl || movie?.videoUrl || (movie?.serverUrl && !movie.serverUrl.endsWith("/") ? movie.serverUrl : "");
  const primaryTitle = activeEpisode
    ? `${movie?.title} S${seasonNumberLabel(activeSeasonNumber)}E${episodeNumberLabel(activeEpisode.episodeNumber)} - ${activeEpisode.title}`
    : movie?.title || "DhakaFlix Media";
  const fileSize = !isSeries
    ? movie?.videoFileSize || primaryStream?.fileSizeFormatted || primaryStream?.fileSize
    : null;
  const backdropSource = movie?.backdrop || movie?.poster;

  // Header navigation handlers (route to homepage with category or query)
  const handleSelectCategory = (cat: string) => {
    if (cat === "home") {
      router.push("/");
    } else {
      router.push(`/?category=${encodeURIComponent(cat)}`);
    }
  };

  const handleSearch = (q: string) => {
    if (q.trim()) {
      router.push(`/?search=${encodeURIComponent(q.trim())}`);
    }
  };

  // Back navigation: prefer browser history, fallback to home
  const handleBack = () => {
    if (typeof window !== "undefined" && window.history.length > 1) {
      router.back();
    } else {
      router.push("/");
    }
  };

  if (movieLoading) {
    return (
      <div className="min-h-screen bg-[#0e0e0f] text-neutral-200 flex flex-col font-sans">
        <SiteHeader
          activeCategory="home"
          onSelectCategory={handleSelectCategory}
          onSearch={handleSearch}
          onSelectMovie={(m) => router.push(`/movie?id=${encodeURIComponent(m.id)}`)}
          onHomeClick={() => router.push("/")}
        />
        <div className="flex-1 flex flex-col items-center justify-center p-8 space-y-4">
          <Loader2 className="w-10 h-10 animate-spin text-[#e50914]" />
          <p className="text-sm text-neutral-400">Loading title details...</p>
        </div>
      </div>
    );
  }

  if (!movie) {
    return (
      <div className="min-h-screen bg-[#0e0e0f] text-neutral-200 flex flex-col font-sans">
        <SiteHeader
          activeCategory="home"
          onSelectCategory={handleSelectCategory}
          onSearch={handleSearch}
          onSelectMovie={(m) => router.push(`/movie?id=${encodeURIComponent(m.id)}`)}
          onHomeClick={() => router.push("/")}
        />
        <div className="flex-1 max-w-xl mx-auto px-4 py-20 text-center space-y-5">
          <div className="w-16 h-16 rounded-2xl bg-white/5 border border-white/10 mx-auto flex items-center justify-center text-neutral-500">
            <Film className="w-8 h-8" />
          </div>
          <h1 className="text-2xl font-bold text-white">Title Not Found</h1>
          <p className="text-sm text-neutral-400">
            The requested movie or series directory could not be located in the current DhakaFlix catalog index.
          </p>
          <div className="pt-2 flex justify-center gap-3">
            <button
              onClick={handleBack}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-semibold transition"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Go Back</span>
            </button>
            <Link
              href="/"
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#e50914] hover:bg-red-700 text-white text-xs font-bold transition shadow-lg shadow-red-950/40"
            >
              <span>Explore Home</span>
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#0e0e0f] text-neutral-200 flex flex-col font-sans relative pb-28 md:pb-16 selection:bg-[#e50914] selection:text-white">
      {/* 1. Global Site Header */}
      <SiteHeader
        activeCategory="home"
        onSelectCategory={handleSelectCategory}
        onSearch={handleSearch}
        onSelectMovie={(m) => router.push(`/movie?id=${encodeURIComponent(m.id)}`)}
        onHomeClick={() => router.push("/")}
      />

      {/* 2. Floating Mobile Navigation Bar */}
      <MobileNavBar
        activeCategory="home"
        onSelectCategory={handleSelectCategory}
        onOpenSearch={() => {
          const searchInput = document.querySelector('input[name="search"]') as HTMLInputElement | null;
          if (searchInput) searchInput.focus();
        }}
      />

      {/* 3. Toast Notifications */}
      {toastMessage && (
        <div className="fixed top-20 right-4 z-50 flex items-center gap-2.5 px-4 py-3 rounded-xl bg-[#1a1a1e] border border-white/15 shadow-2xl text-xs sm:text-sm font-medium animate-fade-in text-white backdrop-blur-md">
          <span
            className={`w-2 h-2 rounded-full ${
              toastMessage.type === "success" ? "bg-emerald-400" : "bg-red-500"
            }`}
          />
          <span>{toastMessage.text}</span>
        </div>
      )}

      {/* 4. Cinematic Ambient Backdrop Banner */}
      <div className="relative w-full h-[250px] sm:h-[430px] md:h-[500px] overflow-hidden select-none">
        {backdropSource && !backdropError ? (
          <img
            src={backdropSource}
            alt=""
            decoding="async"
            fetchPriority="high"
            draggable={false}
            className="w-full h-full object-cover object-top opacity-35 scale-105 filter blur-xs sm:blur-none"
            onError={() => setBackdropError(true)}
          />
        ) : (
          <div className="w-full h-full bg-gradient-to-b from-red-950/25 via-[#18181b]/50 to-transparent" />
        )}

        {/* Ambient Gradient Masks (Top, Side, Bottom) */}
        <div className="absolute inset-0 bg-gradient-to-t from-[#0e0e0f] via-[#0e0e0f]/60 to-transparent" />
        <div className="absolute inset-0 bg-gradient-to-r from-[#0e0e0f] via-transparent to-[#0e0e0f]/80 hidden md:block" />
        <div className="absolute top-0 inset-x-0 h-24 bg-gradient-to-b from-black/80 to-transparent pointer-events-none" />
      </div>

      {/* 5. Main Content Container (Overlapping Backdrop) */}
      <div className="relative z-10 max-w-[1400px] w-full mx-auto px-4 sm:px-8 -mt-32 sm:-mt-60 md:-mt-72 flex-1 pb-36 sm:pb-24">
        {/* Quick Back Button */}
        <div className="mb-4">
          <button
            onClick={handleBack}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-black/55 hover:bg-black/80 border border-white/10 hover:border-white/25 text-xs font-semibold text-neutral-200 hover:text-white backdrop-blur-md transition active:scale-95 cursor-pointer"
            aria-label="Go back"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back</span>
          </button>
        </div>

        {/* Hero Card: 2-Column Poster + Details Header */}
        <div className="grid grid-cols-1 md:grid-cols-[240px_1fr] lg:grid-cols-[280px_1fr] gap-5 sm:gap-8 items-start">
          
          {/* Column 1: Poster Frame */}
          <div className="w-36 sm:w-52 md:w-full mx-auto md:mx-0 aspect-[2/3] rounded-2xl overflow-hidden bg-black/60 shadow-2xl border border-white/15 ring-1 ring-white/10 relative shrink-0">
            {!movie.poster || imgError ? (
              <MoviePosterPlaceholder
                title={movie.title}
                year={movie.year}
                quality={movie.quality}
                category={movie.category}
                size="modal"
              />
            ) : (
              <img
                src={movie.poster}
                alt={movie.title}
                decoding="async"
                draggable={false}
                className="w-full h-full object-cover"
                onError={() => setImgError(true)}
              />
            )}

            {/* Quality Badge Overlay */}
            <div className="absolute top-2.5 left-2.5 pointer-events-none">
              <span className="bg-[#e50914] text-white text-[10px] sm:text-[11px] font-black px-2 py-0.5 rounded shadow-lg uppercase tracking-wider">
                {movie.quality}
              </span>
            </div>
          </div>

          {/* Column 2: Title, Metadata, Actions, and Overview */}
          <div className="space-y-4 sm:space-y-5 text-center md:text-left min-w-0 max-w-full">
            {/* Title */}
            <div className="space-y-1">
              <h1 className="text-2xl sm:text-4xl lg:text-5xl font-black text-white tracking-tight leading-tight">
                {movie.title}
              </h1>

              {movie.rawName && movie.rawName !== movie.title && (
                <p className="hidden sm:block text-xs font-mono text-neutral-400 truncate max-w-2xl" title={movie.rawName}>
                  {movie.rawName}
                </p>
              )}
            </div>

            {/* Rich Metadata Badges Row */}
            <div className="flex items-center justify-center md:justify-start gap-2 sm:gap-2.5 flex-wrap text-xs sm:text-sm text-neutral-300">
              <span className="bg-[#e50914] text-white text-[10px] sm:text-[11px] font-black px-2 py-0.5 rounded uppercase">
                {movie.quality}
              </span>

              <span className="font-semibold text-white">{movie.year ?? "Unknown"}</span>

              {movie.category && (
                <>
                  <span className="text-neutral-600">•</span>
                  <span className="text-neutral-300">{movie.category}</span>
                </>
              )}

              {isSeries && totalEpisodeCount > 0 ? (
                <>
                  <span className="text-neutral-600">•</span>
                  <span className="bg-purple-600/30 text-purple-300 text-xs font-bold px-2.5 py-0.5 rounded-md border border-purple-500/20">
                    {seasons.length > 1 ? `${seasons.length} Seasons • ` : ""}{totalEpisodeCount} Episodes
                  </span>
                </>
              ) : !isSeries && fileSize ? (
                <>
                  <span className="text-neutral-600">•</span>
                  <span className="font-mono text-neutral-300">{fileSize}</span>
                </>
              ) : null}

              {movie.rating ? (
                <>
                  <span className="text-neutral-600">•</span>
                  <span className="text-amber-400 font-bold flex items-center gap-1">
                    <Star className="w-3.5 h-3.5 fill-amber-400" />
                    {movie.rating.toFixed(1)}
                  </span>
                </>
              ) : null}

              <span className="text-neutral-600">•</span>
              <span className="flex items-center gap-1.5 text-xs text-emerald-400 font-medium bg-emerald-950/30 border border-emerald-500/20 px-2 py-0.5 rounded">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                {movie.sourceServer || "Server 14"}
              </span>

            </div>

            {/* Mobile-Friendly Action Buttons */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 sm:gap-3 pt-1 min-w-0 max-w-full sm:flex-wrap">
              {canStream && (
                <>
              {/* Primary: Watch in Built-in Browser Player */}
              <button
                onClick={handlePlayActiveInBrowser}
                disabled={isSeries && loadingStreams}
                className={`w-full sm:w-auto flex items-center justify-center gap-2.5 px-6 sm:px-8 py-3.5 rounded-xl text-white text-sm font-bold shadow-xl active:scale-95 transition min-h-[48px] cursor-pointer ${
                  isSeries && loadingStreams
                    ? "bg-neutral-800 text-neutral-400 cursor-not-allowed opacity-75"
                    : "bg-gradient-to-r from-[#e50914] to-red-700 hover:from-red-600 hover:to-red-700 shadow-red-950/50"
                }`}
                title={
                  isSeries
                    ? activeEpisode
                      ? `Watch S${seasonNumberLabel(activeSeasonNumber)}:E${episodeNumberLabel(activeEpisode.episodeNumber)} in the built-in player`
                      : "Select an episode below to stream"
                    : "Watch right here in the built-in player (MKV, MP4, HEVC/H.265, 4K & 8K)"
                }
              >
                {isSeries && loadingStreams ? (
                  <>
                    <Loader2 className="w-5 h-5 animate-spin text-white shrink-0" />
                    <span className="font-bold tracking-wide">Loading Episodes...</span>
                  </>
                ) : (
                  <>
                    <Play className="w-5 h-5 fill-white shrink-0" />
                    <span className="font-bold tracking-wide">
                      {isSeries
                        ? activeEpisode
                          ? `Watch E${episodeNumberLabel(activeEpisode.episodeNumber)}`
                          : "Select Episode Below"
                        : "Watch Now"}
                    </span>
                  </>
                )}
              </button>

              {/* Direct Download Video Button */}
              {primaryStreamUrl && (!isSeries || activeEpisode) && (
                <a
                  href={buildLocalDownloadUrl(primaryStreamUrl)}
                  download
                  onClick={(e) => handleDownloadClick(e, primaryTitle)}
                  className="w-full sm:w-auto flex items-center justify-center gap-2 px-5 sm:px-6 py-3.5 rounded-xl bg-neutral-800/90 hover:bg-neutral-700 text-white text-sm font-bold border border-white/10 hover:border-white/20 transition min-h-[48px] active:scale-95 shadow-lg shadow-black/40 cursor-pointer shrink-0"
                  title={
                    isSeries && activeEpisode
                      ? `Download S${seasonNumberLabel(activeSeasonNumber)}:E${episodeNumberLabel(activeEpisode.episodeNumber)} (${activeEpisode.fileSize || "Video"})`
                      : `Download ${movie.title} directly`
                  }
                >
                  <Download className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span className="font-bold tracking-wide">
                    {isSeries && activeEpisode ? `Download E${episodeNumberLabel(activeEpisode.episodeNumber)}` : "Download"}
                  </span>
                </a>
              )}
                </>
              )}

              {/* Secondary Actions Bar (Horizontally scrollable on mobile & drag-to-scroll on desktop) */}
              <div className="w-full sm:w-auto min-w-0 max-w-full">
                <div
                  ref={actionsBarRef}
                  onMouseDown={handleActionsMouseDown}
                  onMouseMove={handleActionsMouseMove}
                  onMouseUp={handleActionsMouseUpOrLeave}
                  onMouseLeave={handleActionsMouseUpOrLeave}
                  onClickCapture={handleActionsClickCapture}
                  className="flex items-center gap-2 overflow-x-auto no-scrollbar py-1 -my-1 w-full sm:w-auto"
                  style={{
                    WebkitOverflowScrolling: "touch",
                  }}
                >
                  {/* Watchlist Toggle Button */}
                  <button
                    onClick={handleToggleWatchlist}
                    className={`shrink-0 flex items-center justify-center gap-2 px-4 py-3 sm:py-3.5 rounded-xl border text-xs sm:text-sm font-semibold transition active:scale-95 min-h-[46px] whitespace-nowrap cursor-pointer ${
                      isSavedInWatchlist
                        ? "bg-red-600/20 text-[#e50914] border-red-500/40"
                        : "bg-white/10 hover:bg-white/15 text-neutral-200 border-white/10"
                    }`}
                    title={isSavedInWatchlist ? "Remove from Watchlist" : "Add to Watchlist"}
                  >
                    {isSavedInWatchlist ? (
                      <>
                        <BookmarkCheck className="w-4 h-4 text-[#e50914] shrink-0" />
                        <span>In Watchlist</span>
                      </>
                    ) : (
                      <>
                        <Bookmark className="w-4 h-4 text-neutral-300 shrink-0" />
                        <span>Watchlist</span>
                      </>
                    )}
                  </button>

                  {/* YouTube Trailer Button */}
                  <button
                    onClick={handleOpenTrailer}
                    disabled={trailerLoading}
                    className="shrink-0 flex items-center justify-center gap-2 px-4 py-3 sm:py-3.5 rounded-xl bg-white/10 hover:bg-red-950/40 hover:border-red-500/40 border border-white/10 text-neutral-200 hover:text-red-400 transition min-h-[46px] active:scale-95 cursor-pointer text-xs sm:text-sm font-semibold whitespace-nowrap"
                    title="Watch Official YouTube Trailer in Web Player"
                  >
                    {trailerLoading ? (
                      <Loader2 className="w-4 h-4 animate-spin text-red-500 shrink-0" />
                    ) : (
                      <YoutubeIcon className="w-4 h-4 text-red-500 shrink-0" />
                    )}
                    <span>Trailer</span>
                  </button>

                  {/* Movie-only: Copy Link (desktop app only) */}
                  {canStream && !isSeries && primaryStreamUrl && (
                    <button
                      onClick={() => handleCopy(unwrapStreamUrl(primaryStreamUrl))}
                      className="shrink-0 flex items-center justify-center gap-2 px-4 py-3 sm:py-3.5 rounded-xl bg-white/10 hover:bg-white/15 text-neutral-300 hover:text-white border border-white/10 transition min-h-[46px] text-xs sm:text-sm font-semibold whitespace-nowrap active:scale-95 cursor-pointer"
                      title="Copy direct stream link"
                    >
                      {copiedUrl === unwrapStreamUrl(primaryStreamUrl) || copiedUrl === primaryStreamUrl ? (
                        <>
                          <Check className="w-4 h-4 text-emerald-400 shrink-0" />
                          <span className="text-emerald-400">Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-4 h-4 shrink-0" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  )}

                  {/* Trailing space for smooth end-of-scroll on mobile */}
                  <div className="w-4 shrink-0 sm:hidden pointer-events-none" aria-hidden="true" />
                </div>
              </div>
            </div>

            {/* Catalog-only notice on remote builds (Vercel) */}
            {!canStream && (
              <div className="flex items-start sm:items-center gap-2.5 px-4 py-3 rounded-xl bg-white/5 border border-white/10 text-xs text-neutral-300 text-left">
                <Film className="w-4 h-4 text-[#e50914] shrink-0 mt-0.5 sm:mt-0" />
                <span>
                  Catalog preview only. Streaming and downloads are available in the
                  DhakaFLIX desktop app.
                </span>
              </div>
            )}

            {/* Storyline / Synopsis */}
            {movie.overview && (
              <div className="space-y-1.5 pt-3 border-t border-white/10 text-left">
                <h2 className="text-xs font-bold text-neutral-400 uppercase tracking-wider">
                  Storyline Synopsis
                </h2>
                <p className="text-xs sm:text-sm md:text-base text-neutral-300 leading-relaxed max-w-3xl font-normal">
                  {movie.overview}
                </p>
              </div>
            )}
          </div>
        </div>

        {/* ============================================================ */}
        {/* EPISODE COLLECTION SECTION (for TV & Web Series)             */}
        {/* ============================================================ */}
        {isSeries && (
          <section
            id="episodes-section"
            className="space-y-4 pt-8 mt-8 border-t border-white/10 scroll-mt-20"
          >
            {/* Episodes Header + Season Tabs */}
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="p-2 rounded-xl bg-[#e50914]/15 border border-[#e50914]/30 text-[#e50914]">
                  <Tv className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-base sm:text-lg font-bold text-white tracking-wide">
                      Episodes Collection
                    </h2>
                    <span className="text-xs font-bold text-neutral-400 bg-white/5 border border-white/10 px-2.5 py-0.5 rounded-full">
                      {currentEpisodes.length} Episodes
                    </span>
                  </div>
                </div>
              </div>

              {/* Season Selector Tabs */}
              {seasons.length > 1 && (
                <div
                  ref={seasonTabsRef}
                  onMouseDown={handleSeasonsMouseDown}
                  onMouseMove={handleSeasonsMouseMove}
                  onMouseUp={handleSeasonsMouseUpOrLeave}
                  onMouseLeave={handleSeasonsMouseUpOrLeave}
                  onClickCapture={handleSeasonsClickCapture}
                  className="flex items-center gap-2 overflow-x-auto pb-1 md:pb-0 no-scrollbar min-w-0 max-w-full"
                >
                  {seasons.map((s) => {
                    const isSelected = s.seasonNumber === activeSeasonNumber;
                    return (
                      <button
                        key={s.seasonNumber ?? s.seasonName}
                        onClick={() => {
                          setEpisodeSelection({
                            seasonNumber: s.seasonNumber,
                            episode: s.episodes[0] || null,
                          });
                        }}
                        className={`shrink-0 px-4 py-2 rounded-xl text-xs sm:text-sm font-semibold transition active:scale-95 whitespace-nowrap cursor-pointer ${
                          isSelected
                            ? "bg-[#e50914] text-white shadow-lg shadow-red-950/40"
                            : "bg-[#18181b] text-neutral-400 hover:text-white hover:bg-white/10 border border-white/5"
                        }`}
                      >
                        {s.seasonName} ({s.episodes.length})
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Scanning Loader */}
            {loadingStreams && (
              <div className="p-12 text-center text-sm text-neutral-400 space-y-3 bg-[#141416] rounded-2xl border border-white/5">
                <Loader2 className="w-6 h-6 animate-spin mx-auto text-[#e50914]" />
                <p>Scanning DhakaFlix storage servers for seasons and episodes...</p>
              </div>
            )}

            {/* Empty State */}
            {!loadingStreams && currentEpisodes.length === 0 && (
              <div className="p-10 text-center text-sm text-neutral-400 space-y-2 bg-[#141416] rounded-2xl border border-white/5">
                <Film className="w-8 h-8 text-neutral-500 mx-auto" />
                <p className="font-semibold text-neutral-300">No playable episodes discovered in this season.</p>
                <p className="text-xs text-neutral-500">Please try another season tab above or explore other titles.</p>
              </div>
            )}

            {/* Episode Cards Grid: 2 cols mobile, 3 cols tablet, 4 cols desktop */}
            {!loadingStreams && currentEpisodes.length > 0 && (
              <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4">
                {currentEpisodes.map((ep) => {
                  const isPlaying = canStream && activeEpisode?.id === ep.id;
                  const epThumb = ep.still || movie.backdrop || movie.poster;

                  const episodeTitle = `${movie.title} S${seasonNumberLabel(activeSeasonNumber)}E${episodeNumberLabel(ep.episodeNumber)} - ${ep.title}`;

                  const playCurrentEpisode = () => {
                    setEpisodeSelection((current) => ({ ...current, episode: ep }));
                    openBuiltInPlayer(ep.streamUrl, episodeTitle, ep);
                  };

                  const playVariant = (variant: DhakaEpisodeVariant) => {
                    const variantEpisode: DhakaEpisode = {
                      ...ep,
                      fileName: variant.fileName,
                      streamUrl: variant.streamUrl,
                      fileSize: variant.fileSize,
                      date: variant.date,
                      quality: variant.quality,
                    };
                    setEpisodeSelection((current) => ({ ...current, episode: ep }));
                    openBuiltInPlayer(
                      variant.streamUrl,
                      `${episodeTitle} (${variant.quality})`,
                      variantEpisode
                    );
                  };

                  return (
                    <div
                      key={ep.id}
                      onClick={canStream ? playCurrentEpisode : undefined}
                      onKeyDown={
                        canStream
                          ? (e) => {
                              if (e.target !== e.currentTarget) return;
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                playCurrentEpisode();
                              }
                            }
                          : undefined
                      }
                      role={canStream ? "button" : undefined}
                      tabIndex={canStream ? 0 : undefined}
                      aria-label={canStream ? `Play ${episodeTitle}` : undefined}
                      className={`group relative rounded-2xl border overflow-hidden flex flex-col transition ${
                        canStream ? "cursor-pointer select-none" : ""
                      } ${
                        isPlaying
                          ? "bg-[#1f1416] border-[#e50914]/70 shadow-xl shadow-red-950/30 ring-1 ring-[#e50914]/40"
                          : "bg-[#151518] hover:bg-[#1c1c20] border-white/5 hover:border-white/20"
                      }`}
                    >
                      {/* 16:9 Thumbnail Header */}
                      <div className="relative aspect-video w-full overflow-hidden bg-black/60 shrink-0">
                        {epThumb ? (
                          <img
                            src={epThumb}
                            alt={ep.title}
                            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                            loading="lazy"
                            decoding="async"
                            draggable={false}
                          />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center bg-white/5">
                            <Film className="w-6 h-6 text-neutral-600" />
                          </div>
                        )}

                        <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/25 to-transparent pointer-events-none" />

                        {/* Episode Number Pill */}
                        <div className="absolute top-2 left-2 bg-black/85 backdrop-blur-sm px-2 py-0.5 rounded text-[11px] font-black text-amber-400 font-mono tracking-tight shadow border border-white/10">
                          EP {episodeNumberLabel(ep.episodeNumber)}
                        </div>

                        {/* File Size Badge */}
                        {ep.fileSize && (
                          <div className="absolute top-2 right-2 bg-black/85 backdrop-blur-sm px-1.5 py-0.5 rounded text-[10px] font-mono text-neutral-300 shadow border border-white/10">
                            {ep.fileSize}
                          </div>
                        )}

                        {/* Playing Indicator */}
                        {isPlaying && (
                          <div className="absolute bottom-2 left-2 bg-[#e50914]/95 text-white text-[10px] font-bold px-2 py-0.5 rounded shadow flex items-center gap-1.5">
                            <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                            <span>Playing</span>
                          </div>
                        )}

                        {/* Hover Play Button (desktop app only) */}
                        {canStream && (
                          <div className="absolute inset-0 bg-black/35 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                            <div className="w-10 h-10 rounded-full bg-[#e50914] text-white flex items-center justify-center shadow-xl transform group-hover:scale-110 transition-transform">
                              <Play className="w-5 h-5 fill-white ml-0.5" />
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Episode Content */}
                      <div className="p-3 flex-1 flex flex-col justify-between space-y-2">
                        <div className="space-y-1 min-w-0">
                          <h3
                            className="text-xs sm:text-sm font-bold text-white group-hover:text-amber-400 transition truncate leading-snug"
                            title={`${episodeNumberLabel(ep.episodeNumber)}. ${ep.title}`}
                          >
                            {episodeNumberLabel(ep.episodeNumber)}. {ep.title}
                          </h3>

                          {ep.overview ? (
                            <p
                              className="text-[11px] text-neutral-400 line-clamp-2 leading-relaxed"
                              title={ep.overview}
                            >
                              {ep.overview}
                            </p>
                          ) : (
                            <p className="text-[11px] text-neutral-500 font-medium">
                              {canStream ? "BDIX Fast Stream" : "No overview available."}
                            </p>
                          )}
                        </div>

                        {canStream && ep.variants && ep.variants.length > 1 && (
                          <div className="flex flex-wrap gap-1" aria-label={`Qualities for episode ${episodeNumberLabel(ep.episodeNumber)}`}>
                            {ep.variants.map((variant) => (
                              <button
                                key={variant.id}
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  playVariant(variant);
                                }}
                                className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold transition ${
                                  variant.id === ep.variants?.[0]?.id
                                    ? "border-amber-400/50 bg-amber-400/10 text-amber-300"
                                    : "border-white/10 bg-white/5 text-neutral-400 hover:text-white"
                                }`}
                                title={`Play ${variant.fileName}`}
                              >
                                {variant.quality}
                              </button>
                            ))}
                          </div>
                        )}

                        {/* Episode Actions Footer (desktop app only) */}
                        {canStream && (
                          <div className="flex items-center gap-1.5 pt-2 border-t border-white/5 mt-auto">
                            {/* Play in Built-in Player */}
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                playCurrentEpisode();
                              }}
                              className="flex-1 flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-lg bg-[#e50914] hover:bg-red-600 text-white text-[11px] font-bold shadow-sm transition active:scale-95 cursor-pointer"
                              title={`Watch Episode ${episodeNumberLabel(ep.episodeNumber)} in the built-in player`}
                            >
                              <Play className="w-3 h-3 fill-white" />
                              <span>Play</span>
                            </button>

                            {/* Direct Video Download */}
                            <a
                              href={buildLocalDownloadUrl(ep.streamUrl)}
                              download
                              onClick={(e) => {
                                e.stopPropagation();
                                showToast({
                                  text: `Starting download for Episode ${episodeNumberLabel(ep.episodeNumber)}...`,
                                  type: "success",
                                });
                              }}
                              className="p-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-400 border border-emerald-500/30 transition flex items-center justify-center min-w-[30px] min-h-[30px] cursor-pointer"
                              title={`Download Episode ${episodeNumberLabel(ep.episodeNumber)} (${ep.fileSize || "Video"})`}
                            >
                              <Download className="w-3.5 h-3.5" />
                            </a>

                            {/* Copy Link */}
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleCopy(unwrapStreamUrl(ep.streamUrl));
                              }}
                              className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-neutral-400 hover:text-white transition flex items-center justify-center min-w-[30px] min-h-[30px] cursor-pointer"
                              title="Copy direct stream link"
                            >
                              {copiedUrl === unwrapStreamUrl(ep.streamUrl) || copiedUrl === ep.streamUrl ? (
                                <Check className="w-3.5 h-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* ============================================================ */}
        {/* MULTIPLE EDITIONS SECTION (for Standalone Movies)             */}
        {/* ============================================================ */}
        {canStream && !isSeries && streams.length > 1 && (
          <section className="space-y-3 pt-8 mt-8 border-t border-white/10">
            <h2 className="text-sm font-bold uppercase tracking-wider text-neutral-400 flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-[#e50914]" />
              <span>Other Available Editions & Qualities ({streams.length})</span>
            </h2>

            <div className="space-y-2">
              {streams.slice(1).map((stream, idx) => (
                <div
                  key={idx}
                  className="p-3 sm:p-4 rounded-xl bg-[#151518] hover:bg-[#1c1c20] border border-white/5 flex items-center justify-between gap-3 transition"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="bg-[#e50914]/20 text-red-400 text-[10px] font-bold px-2 py-0.5 rounded uppercase">
                        {stream.quality}
                      </span>
                      {(stream.fileSizeFormatted || stream.fileSize) && (
                        <span className="text-xs text-neutral-400 font-mono">
                          {stream.fileSizeFormatted || stream.fileSize}
                        </span>
                      )}
                    </div>
                    <p className="text-xs sm:text-sm text-neutral-200 truncate" title={stream.fileName}>
                      {stream.fileName}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={() => openBuiltInPlayer(stream.streamUrl, movie.title)}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#e50914] hover:bg-red-600 text-white text-xs font-bold transition active:scale-95 cursor-pointer"
                      title="Watch in the built-in player"
                    >
                      <Play className="w-3.5 h-3.5 fill-white" />
                      <span>Play</span>
                    </button>

                    <button
                      onClick={() => handleCopy(stream.streamUrl)}
                      className="p-2 rounded-lg bg-white/5 hover:bg-white/10 text-neutral-400 hover:text-white transition cursor-pointer"
                      title="Copy stream URL"
                    >
                      {copiedUrl === stream.streamUrl ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>

      {/* 6. YouTube Official Trailer Modal Overlay */}
      {trailerOpen && trailerData && (
        <div
          className="fixed inset-0 z-60 flex items-center justify-center p-3 sm:p-6 bg-black/90 backdrop-blur-md animate-fade-in"
          onClick={() => setTrailerOpen(false)}
        >
          <div
            className="relative w-full max-w-4xl rounded-2xl bg-[#111114] border border-white/15 shadow-2xl overflow-hidden flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Top Bar */}
            <div className="flex items-center justify-between px-4 py-3 bg-[#17171a] border-b border-white/10">
              <div className="flex items-center gap-2 text-xs sm:text-sm font-bold text-white truncate pr-2">
                <YoutubeIcon className="w-5 h-5 text-red-500 shrink-0" />
                <span className="truncate">{trailerData.trailerTitle}</span>
              </div>

              <button
                onClick={() => setTrailerOpen(false)}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-neutral-300 hover:text-white transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Embedded 16:9 Iframe */}
            <div className="relative aspect-video w-full bg-black">
              <iframe
                src={`${trailerData.embedUrl}?autoplay=1&rel=0&modestbranding=1`}
                title={trailerData.trailerTitle}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                allowFullScreen
                className="w-full h-full border-0"
              />
            </div>
          </div>
        </div>
      )}
      {/* 7. Built-in Browser Video Player Overlay */}
      <VideoPlayerModal
        key={playerSource?.src ?? "closed"}
        source={playerSource}
        onClose={() => setPlayerSource(null)}
      />
    </div>
  );
}
