import { NextRequest, NextResponse } from "next/server";
import { DHAKA_SECTIONS } from "@/lib/dhakaflix";
import { getHomeCatalog, getCategoryCatalog } from "@/lib/catalog-store";

export interface CatalogMovie {
  id: string;
  title: string;
  rawName: string;
  year: number;
  quality: string;
  serverUrl: string;
  sourceServer: string;
  category: string;
  poster: string;
  backdrop?: string;
  overview?: string;
  rating?: number;
  modifiedDate: string;
  videoUrl?: string;
  videoFileName?: string;
  videoFileSize?: string;
}

const CACHE_HEADERS = {
  "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
};

// Catalog data comes only from the static JSON snapshots in public/catalog.
// This route never contacts the DhakaFLIX servers. Stream and episode
// discovery runs in the client browser (see lib/dhakaflix-client.ts).
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const categoryKey = searchParams.get("category") || "movies1080p";
  const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
  const limit = Math.min(Math.max(parseInt(searchParams.get("limit") || "24", 10) || 24, 1), 100);
  const startIndex = (page - 1) * limit;

  // Dedicated Curated Home Payload: 1-Request Instant Multi-Section Catalog
  if (categoryKey === "home") {
    const homeData = await getHomeCatalog();
    if (homeData) {
      return NextResponse.json(homeData, { headers: CACHE_HEADERS });
    }
  }

  const sec = DHAKA_SECTIONS[categoryKey] || DHAKA_SECTIONS.movies1080p;
  const fallback = await getCategoryCatalog(categoryKey);
  const allItems: any[] = fallback?.items || [];
  const total = allItems.length;
  const paginated = allItems.slice(startIndex, startIndex + limit);
  const hasMore = startIndex + limit < total;

  return NextResponse.json(
    {
      category: fallback?.category || sec.label,
      server: fallback?.server || sec.server,
      page,
      limit,
      total,
      hasMore,
      items: paginated,
    },
    { headers: CACHE_HEADERS }
  );
}
