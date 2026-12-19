import { NextRequest, NextResponse } from "next/server";
import { getTrailer } from "@/lib/tmdb";

const CACHE_HEADERS = {
  "Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400",
};

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const title = searchParams.get("title")?.trim();
  const yearValue = searchParams.get("year");
  const year = yearValue ? Number(yearValue) : undefined;
  const rawType = searchParams.get("type");

  if (!title) {
    return NextResponse.json({ error: "Missing title parameter" }, { status: 400 });
  }
  if (year !== undefined && (!Number.isInteger(year) || year < 1000 || year > 9999)) {
    return NextResponse.json({ error: "Invalid year parameter" }, { status: 400 });
  }
  if (rawType !== null && rawType !== "tv" && rawType !== "movie") {
    return NextResponse.json({ error: "Invalid type parameter" }, { status: 400 });
  }
  const type = rawType === "tv" || rawType === "movie" ? rawType : undefined;

  // With no explicitly configured key this returns a YouTube search fallback
  // without making a TMDb request. Local catalog browsing remains available.
  const payload = await getTrailer(title, year, type);
  return NextResponse.json(payload, { headers: CACHE_HEADERS });
}
