"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { useRouter } from "next/navigation";
import { SiteHeader } from "@/components/site-header";
import { MobileNavBar } from "@/components/mobile-nav-bar";
import { HeroSlider } from "@/components/hero-slider";
import { HomeMediaRail, HomeRailSection } from "@/components/home-media-rail";
import { MovieGridCard } from "@/components/movie-grid-card";
import { BackToTop } from "@/components/back-to-top";
import type { CatalogMovie } from "@/lib/catalog-types";
import { ContinueWatchingRail } from "@/components/continue-watching-rail";
import {
  getWatchHistory,
  removeFromWatchHistory,
  clearWatchHistory,
  WatchHistoryItem,
} from "@/lib/user-store";
import {
  Loader2,
  X,
  ArrowLeft,
} from "lucide-react";

async function fetchJsonWithTimeout(
  url: string,
  outerSignal: AbortSignal,
  timeoutMs: number
): Promise<any> {
  if (outerSignal.aborted) throw new DOMException("Aborted", "AbortError");
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const abort = () => controller.abort();
  outerSignal.addEventListener("abort", abort, { once: true });
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timeoutId);
    outerSignal.removeEventListener("abort", abort);
  }
}

export default function Home() {
  const router = useRouter();
  const [activeCategory, setActiveCategory] = useState<string>("home");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const categoryRef = useRef<string>("home");

  // Read URL query params on initial mount
  useEffect(() => {
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const cat = params.get("category");
      const q = params.get("search");
      if (cat && cat !== "home") {
        categoryRef.current = cat;
        setActiveCategory(cat);
      }
      if (q) {
        setSearchQuery(q);
      }
    }
  }, []);

  const handleSelectMovie = (movie: CatalogMovie) => {
    router.push(`/movie?id=${encodeURIComponent(movie.id)}`);
  };

  // Home Specific State
  const [homeSpotlight, setHomeSpotlight] = useState<CatalogMovie[]>([]);
  const [homeSections, setHomeSections] = useState<HomeRailSection[]>([]);
  const [watchHistory, setWatchHistory] = useState<WatchHistoryItem[]>([]);

  // Load watch history on client mount
  useEffect(() => {
    setWatchHistory(getWatchHistory());
  }, []);

  const handleRemoveHistoryItem = (id: string) => {
    const updated = removeFromWatchHistory(id);
    setWatchHistory(updated);
  };

  const handleClearHistory = () => {
    clearWatchHistory();
    setWatchHistory([]);
  };

  // Category Grid State (when browsing a single category)
  const [movies, setMovies] = useState<CatalogMovie[]>([]);
  const [categoryLabel, setCategoryLabel] = useState<string>("Featured Releases");
  const [serverName, setServerName] = useState<string>("Server 14");
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<boolean>(false);
  const [reloadKey, setReloadKey] = useState<number>(0);

  // Pagination & Infinite Scroll State for Category View
  const [page, setPage] = useState<number>(1);
  const [hasMore, setHasMore] = useState<boolean>(true);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [totalCount, setTotalCount] = useState<number>(0);
  const pageRef = useRef<number>(1);
  const loadingMoreRef = useRef<boolean>(false);
  const lastFetchTimeRef = useRef<number>(0);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  // Global Multi-Server Search State
  const [searchResults, setSearchResults] = useState<CatalogMovie[]>([]);
  const [searching, setSearching] = useState<boolean>(false);

  const isSearching = !!searchQuery.trim();
  const isHome = activeCategory === "home" && !isSearching;

  // Switch category cleanly
  const handleSelectCategory = (cat: string) => {
    if (cat === activeCategory && !searchQuery) return;
    setSearchQuery("");
    setSearchResults([]);
    pageRef.current = 1;
    setPage(1);
    setHasMore(true);
    setMovies([]);
    categoryRef.current = cat;
    setActiveCategory(cat);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleSearch = (query: string) => {
    setSearchQuery(query);
    if (query.trim()) {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  };

  // Load Data with AbortController to prevent race conditions on fast category switching
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError(false);
    pageRef.current = 1;
    setPage(1);

    const fetchData = async () => {
      try {
        if (activeCategory === "home") {
          // Load the prebuilt home catalog straight from the static asset.
          // Fall back to the API if the static file is not reachable.
          let data: { spotlight?: CatalogMovie[]; sections?: HomeRailSection[] } | null = null;
          try {
            data = await fetchJsonWithTimeout("/catalog/home.json", controller.signal, 8000);
          } catch (err: unknown) {
            if (controller.signal.aborted) throw err;
          }

          if (!data) {
            data = await fetchJsonWithTimeout(
              "/api/dhakaflix/catalog?category=home",
              controller.signal,
              15000
            );
          }

          const homeData = data ?? { spotlight: [], sections: [] };
          if (!controller.signal.aborted) {
            setHomeSpotlight(homeData.spotlight || []);
            setHomeSections(homeData.sections || []);
            setCategoryLabel("Home");
            setServerName("All Storage Nodes");
            setHasMore(false);
          }
        } else {
          const data = await fetchJsonWithTimeout(
            `/api/dhakaflix/catalog?category=${activeCategory}&page=1&limit=24`,
            controller.signal,
            15000
          );
          if (!controller.signal.aborted) {
            setMovies(data.items || []);
            setCategoryLabel(data.category || "DhakaFlix Media");
            setServerName(data.server || "Server 14");
            setHasMore(Boolean(data.hasMore) && (data.items?.length ?? 0) > 0);
            setTotalCount(data.total || (data.items?.length ?? 0));
          }
        }
      } catch (err: unknown) {
        if (controller.signal.aborted) return;
        console.error("Failed to load catalog data:", err);
        if (!controller.signal.aborted) setLoadError(true);
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    };

    fetchData();

    return () => {
      controller.abort();
    };
  }, [activeCategory, reloadKey]);

  // Load next page for infinite scrolling (Category View only) with cooldown guard
  const loadMore = useCallback(async () => {
    if (loading || loadingMoreRef.current || !hasMore || isSearching || activeCategory === "home") return;

    const now = Date.now();
    if (now - lastFetchTimeRef.current < 500) return;
    lastFetchTimeRef.current = now;

    loadingMoreRef.current = true;
    setLoadingMore(true);
    const categoryAtRequest = activeCategory;

    try {
      const nextPage = pageRef.current + 1;
      const res = await fetch(
        `/api/dhakaflix/catalog?category=${categoryAtRequest}&page=${nextPage}&limit=24`
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      // Ignore a late response if the user switched category while it loaded.
      if (categoryRef.current !== categoryAtRequest) return;
      const newItems: CatalogMovie[] = data.items || [];

      if (newItems.length > 0) {
        setMovies((prev) => {
          const existingIds = new Set(prev.map((m) => m.id));
          const filtered = newItems.filter((m) => !existingIds.has(m.id));
          return [...prev, ...filtered];
        });
        pageRef.current = nextPage;
        setPage(nextPage);
        setTotalCount(data.total || 0);
        setHasMore(Boolean(data.hasMore));
      } else {
        setHasMore(false);
      }
    } catch (err) {
      console.error("Failed to load more movies:", err);
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [loading, hasMore, isSearching, activeCategory]);

  // Set up IntersectionObserver on bottom sentinel (Category View only)
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore || loading || loadingMore || isSearching || activeCategory === "home") return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) {
          loadMore();
        }
      },
      { rootMargin: "150px" }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loading, loadingMore, isSearching, activeCategory, loadMore]);

  // Global multi-server search effect with AbortController guard
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults([]);
      setSearching(false);
      return;
    }

    setSearching(true);
    const controller = new AbortController();

    fetch(`/api/search?q=${encodeURIComponent(q)}&limit=36`, { signal: controller.signal })
      .then((res) => res.json())
      .then((data) => {
        if (!controller.signal.aborted) {
          setSearchResults(data.results || []);
        }
      })
      .catch((err) => {
        if (err.name !== "AbortError") console.error("Search error:", err);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setSearching(false);
        }
      });

    return () => controller.abort();
  }, [searchQuery]);

  return (
    <div className="min-h-screen bg-[#0e0e0f] text-neutral-200 flex flex-col font-sans">
      {/* 1. Top Header with Netflix-Style Navigation & Live Search Suggestions */}
      <SiteHeader
        activeCategory={activeCategory}
        onSelectCategory={handleSelectCategory}
        onSearch={handleSearch}
        onSelectMovie={handleSelectMovie}
        onHomeClick={() => handleSelectCategory("home")}
      />
      {/* Mobile Bottom Navigation */}
      <MobileNavBar
        activeCategory={activeCategory}
        onSelectCategory={handleSelectCategory}
        onOpenSearch={() => {
          // Focus the search input in SiteHeader if it exists
          const searchInput = document.querySelector('input[name="search"]') as HTMLInputElement | null;
          if (searchInput) searchInput.focus();
        }}
      />

      {/* 3. Main Content Container */}
      <div className="max-w-[1480px] w-full mx-auto px-4 sm:px-8 py-6 flex-1">
        <main className="space-y-8">

          {/* ============================================================ */}
          {/* CASE A: LIVE GLOBAL SEARCH RESULTS                           */}
          {/* ============================================================ */}
          {isSearching && (
            <section className="space-y-4">
              <div className="flex items-center justify-between border-b border-white/10 pb-3">
                <div className="flex items-center gap-2.5">
                  <span className="w-1.5 h-4 bg-[#e50914] rounded-sm"></span>
                  <h2 className="text-base font-bold text-white">
                    Search Results for &ldquo;{searchQuery}&rdquo; ({searchResults.length} Titles Found)
                  </h2>
                </div>

                <button
                  onClick={() => setSearchQuery("")}
                  className="inline-flex items-center gap-1.5 text-xs text-neutral-400 hover:text-white bg-white/5 hover:bg-white/10 px-3 py-1.5 rounded-lg transition"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Clear Search</span>
                </button>
              </div>

              {searching ? (
                <div className="p-20 text-center text-xs text-neutral-400 flex flex-col items-center justify-center gap-3 bg-[#131315] rounded-2xl border border-white/5">
                  <Loader2 className="w-8 h-8 animate-spin text-[#e50914]" />
                  <span className="text-sm">
                    Searching across all DhakaFlix storage servers for &ldquo;{searchQuery}&rdquo;...
                  </span>
                </div>
              ) : searchResults.length === 0 ? (
                <div className="p-16 text-center text-sm text-neutral-400 bg-[#131315] rounded-2xl border border-white/5 space-y-3">
                  <p>No titles found matching &ldquo;{searchQuery}&rdquo; across any connected DhakaFlix servers.</p>
                  <button
                    onClick={() => {
                      setSearchQuery("");
                      handleSelectCategory("home");
                    }}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#e50914] text-white text-xs font-bold hover:bg-red-700 transition"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    <span>Back to Home</span>
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3.5 sm:gap-4">
                  {searchResults.map((movie, idx) => (
                    <MovieGridCard
                      key={`search-${movie.id}-${idx}`}
                      movie={movie}
                      onSelectMovie={handleSelectMovie}
                    />
                  ))}
                </div>
              )}
            </section>
          )}

          {/* ============================================================ */}
          {/* CASE B: TRUE AUTHENTIC STREAMING HOME PAGE                   */}
          {/* ============================================================ */}
          {isHome && (
            <div className="space-y-8">
              {/* Dynamic Hero Spotlight Slider */}
              {homeSpotlight.length > 0 && (
                <HeroSlider
                  movies={homeSpotlight}
                  onSelectMovie={handleSelectMovie}
                />
              )}

              {/* Dynamic Continue Watching Rail (Stored in client-side localStorage) */}
              {watchHistory.length > 0 && (
                <ContinueWatchingRail
                  items={watchHistory}
                  onSelectMovie={handleSelectMovie}
                  onRemoveItem={handleRemoveHistoryItem}
                  onClearAll={handleClearHistory}
                />
              )}

              {/* Loading State for Home */}
              {loading ? (
                <div className="p-20 text-center text-xs text-neutral-400 flex flex-col items-center justify-center gap-3 bg-[#131315] rounded-2xl border border-white/5">
                  <Loader2 className="w-8 h-8 animate-spin text-[#e50914]" />
                  <span className="text-sm">Loading authentic catalog from DhakaFlix storage cluster...</span>
                </div>
              ) : loadError && homeSections.length === 0 ? (
                <div className="p-16 text-center text-sm text-neutral-400 bg-[#131315] rounded-2xl border border-white/5 space-y-3">
                  <p>Could not load the catalog from DhakaFLIX. Check your connection and try again.</p>
                  <button
                    onClick={() => setReloadKey((k) => k + 1)}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#e50914] text-white text-xs font-bold hover:bg-red-700 transition"
                  >
                    <span>Try Again</span>
                  </button>
                </div>
              ) : homeSections.length === 0 && homeSpotlight.length === 0 ? (
                <div className="p-16 text-center text-sm text-neutral-400 bg-[#131315] rounded-2xl border border-white/5 space-y-3">
                  <p>No local catalog snapshots are available on this device.</p>
                  <button
                    onClick={() => setReloadKey((k) => k + 1)}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#e50914] text-white text-xs font-bold hover:bg-red-700 transition"
                  >
                    <span>Try Again</span>
                  </button>
                </div>
              ) : (
                /* Curated Horizontal Media Rails for available Categories */
                <div className="space-y-6 sm:space-y-8">
                  {homeSections.map((section) => (
                    <HomeMediaRail
                      key={section.id}
                      section={section}
                      onSelectCategory={handleSelectCategory}
                      onSelectMovie={handleSelectMovie}
                    />
                  ))}
                </div>
              )}
            </div>
          )}

          {/* ============================================================ */}
          {/* CASE C: DEDICATED CATEGORY VIEW (Grid with Infinite Scroll)  */}
          {/* ============================================================ */}
          {!isHome && !isSearching && (
            <section className="space-y-4">
              {/* Grid Loading or Empty or Movies */}
              {loading ? (
                <div className="p-20 text-center text-xs text-neutral-400 flex flex-col items-center justify-center gap-3 bg-[#131315] rounded-2xl border border-white/5">
                  <Loader2 className="w-8 h-8 animate-spin text-[#e50914]" />
                  <span className="text-sm">Loading titles from DhakaFlix {serverName}...</span>
                </div>
              ) : loadError && movies.length === 0 ? (
                <div className="p-16 text-center text-sm text-neutral-400 bg-[#131315] rounded-2xl border border-white/5 space-y-3">
                  <p>Could not load titles from DhakaFLIX {serverName}. Check your connection and try again.</p>
                  <button
                    onClick={() => setReloadKey((k) => k + 1)}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#e50914] text-white text-xs font-bold hover:bg-red-700 transition"
                  >
                    <span>Try Again</span>
                  </button>
                </div>
              ) : movies.length === 0 ? (
                <div className="p-16 text-center text-sm text-neutral-400 bg-[#131315] rounded-2xl border border-white/5 space-y-3">
                  <p>No titles currently available in this section.</p>
                  <button
                    onClick={() => handleSelectCategory("home")}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#e50914] text-white text-xs font-bold hover:bg-red-700 transition"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    <span>Return to Home</span>
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3.5 sm:gap-4">
                  {movies.map((movie, idx) => (
                    <MovieGridCard
                      key={`${activeCategory}-${movie.id}-${idx}`}
                      movie={movie}
                      onSelectMovie={handleSelectMovie}
                    />
                  ))}
                </div>
              )}

              {/* Infinite Scroll Sentinel & Feedback for Category View */}
              {!loading && movies.length > 0 && (
                <div className="pt-6 pb-2 flex flex-col items-center justify-center gap-3 w-full">
                  {hasMore && <div ref={sentinelRef} className="h-6 w-full pointer-events-none" />}

                  {loadingMore ? (
                    <div className="flex items-center gap-2.5 px-5 py-2.5 rounded-full bg-white/5 border border-white/10 text-xs text-neutral-300 shadow-xl backdrop-blur-sm animate-pulse">
                      <Loader2 className="w-4 h-4 animate-spin text-[#e50914]" />
                      <span className="font-medium">Loading more titles from {serverName}...</span>
                    </div>
                  ) : hasMore ? (
                    <button
                      onClick={loadMore}
                      className="inline-flex items-center gap-2 px-6 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 hover:border-white/20 text-xs font-semibold text-neutral-300 hover:text-white transition active:scale-95 shadow-sm"
                    >
                      <span>Load More Titles</span>
                    </button>
                  ) : (
                    <div className="text-center py-4 text-xs text-neutral-500 border-t border-white/5 w-full">
                      <span>
                        ✓ You have reached the end of {categoryLabel} ({movies.length} titles)
                      </span>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

        </main>
      </div>

      {/* Clean Footer */}
      <footer className="bg-[#121213] border-t border-white/10 py-6 pb-28 sm:pb-6 mt-16 text-center text-xs text-neutral-400 space-y-1">
        <p className="font-semibold text-white tracking-wide">
          DHAKA<span className="text-[#e50914]">FLIX</span> • Local High-Speed BDIX Media
        </p>
        <p className="text-[11px] text-neutral-400">
          Connected Storage: Server 7 • Server 14 • Server 12 • Server 10 • Server 8
        </p>
      </footer>

      {/* Floating Back to Top Button with Scroll Progress Indicator */}
      <BackToTop />
    </div>
  );
}
