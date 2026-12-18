import { NextResponse } from "next/server";
import { getMetadataList } from "@/lib/tmdb";

export async function GET() {
  try {
    const { results, source } = await getMetadataList("/movie/upcoming?page=1", "movie");
    return NextResponse.json(
      {
        results,
        source,
        isLive: source === "tmdb-live",
        notice: source === "local-snapshot"
          ? "Local metadata snapshot only; this is not a live TMDb upcoming list."
          : undefined,
      },
      { headers: { "Cache-Control": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400" } }
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Metadata request failed";
    return NextResponse.json({ error: message, results: [], source: "unavailable" }, { status: 500 });
  }
}
