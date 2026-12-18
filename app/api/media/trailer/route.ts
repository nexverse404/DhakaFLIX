import { NextRequest, NextResponse } from "next/server";
import { getTrailer } from "@/lib/tmdb";

const CACHE_HEADERS = {
  "Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400",
};

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const title = searchParams.get("title")?.trim();
  const yearValue = searchParams.get("year");
  const parsedYear = yearValue ? Number.parseInt(yearValue, 10) : undefined;
  const year = parsedYear && Number.isFinite(parsedYear) ? parsedYear : undefined;
  const rawType = searchParams.get("type");
  const type = rawType === "tv" || rawType === "movie" ? rawType : undefined;

  if (!title) {
    return NextResponse.json({ error: "Missing title parameter" }, { status: 400 });
  }

  // With no explicitly configured key this returns a YouTube search fallback
  // without making a TMDb request. Local catalog browsing remains available.
  const payload = await getTrailer(title, year, type);
  return NextResponse.json(payload, { headers: CACHE_HEADERS });
}
