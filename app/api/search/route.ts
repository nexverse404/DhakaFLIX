import { NextRequest, NextResponse } from "next/server";
import { searchModularCatalog } from "@/lib/catalog-store";

const CACHE_HEADERS = {
  "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
};

// Searches only the static catalog snapshots in public/catalog.
// It never contacts the DhakaFLIX servers.
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const q = searchParams.get("q") || "";
  const limit = Math.min(Math.max(parseInt(searchParams.get("limit") || "24", 10) || 24, 1), 50);

  if (!q.trim()) {
    return NextResponse.json({ results: [], total: 0 });
  }

  try {
    const items = await searchModularCatalog(q, limit);
    return NextResponse.json(
      {
        query: q,
        total: items.length,
        results: items,
      },
      { headers: CACHE_HEADERS }
    );
  } catch {
    return NextResponse.json(
      {
        query: q,
        total: 0,
        results: [],
      },
      { headers: CACHE_HEADERS }
    );
  }
}
