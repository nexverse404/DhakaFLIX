import { NextRequest, NextResponse } from "next/server";
import { DHAKA_SECTIONS } from "@/lib/dhakaflix";
import { getHomeCatalog, getCategoryCatalog } from "@/lib/catalog-store";
import type { CatalogMovie } from "@/lib/catalog-types";

export type { CatalogMovie };

const CACHE_HEADERS = {
  "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
};

function positiveInteger(value: string | null, fallback: number, maximum: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, maximum);
}

// Catalog data comes only from static JSON snapshots. This route never
// contacts DhakaFLIX servers or substitutes a different category on a miss.
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const rawCategory = searchParams.get("category") || "movies1080p";
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(rawCategory)) {
    return NextResponse.json({ error: "Invalid category", items: [] }, { status: 400 });
  }
  const categoryKey = rawCategory;
  const page = positiveInteger(searchParams.get("page"), 1, 1_000_000);
  const limit = positiveInteger(searchParams.get("limit"), 24, 100);
  const startIndex = (page - 1) * limit;
  const safeStart = Number.isSafeInteger(startIndex) ? startIndex : Number.MAX_SAFE_INTEGER;

  if (categoryKey === "home") {
    const homeData = await getHomeCatalog();
    if (!homeData) {
      return NextResponse.json(
        { error: "Catalog category not found", items: [] },
        { status: 404 }
      );
    }
    return NextResponse.json(homeData, { headers: CACHE_HEADERS });
  }

  const fallback = await getCategoryCatalog(categoryKey);
  if (!fallback) {
    return NextResponse.json(
      { error: "Catalog category not found", items: [] },
      { status: 404 }
    );
  }
  const section = DHAKA_SECTIONS[categoryKey];
  const allItems: CatalogMovie[] = Array.isArray(fallback.items) ? fallback.items : [];
  const total = allItems.length;
  const paginated = safeStart === Number.MAX_SAFE_INTEGER
    ? []
    : allItems.slice(safeStart, safeStart + limit);
  const hasMore = safeStart !== Number.MAX_SAFE_INTEGER && safeStart + limit < total;

  return NextResponse.json(
    {
      category: fallback.category || section?.label || "Unknown",
      server: fallback.server || section?.server || "Unknown",
      page,
      limit,
      total,
      hasMore,
      items: paginated,
    },
    { headers: CACHE_HEADERS }
  );
}
