import type { NextRequest } from "next/server";
import {
  fetchDhakaWithValidatedRedirects,
  isLocalRequestHost,
  parseDhakaUrl,
  readLimitedListing,
} from "@/lib/local-proxy";

export const dynamic = "force-dynamic";

/**
 * Local folder listing for the desktop app.
 * Runs on the user's PC and fetches the DhakaFLIX h5ai page for the browser,
 * so the page can read folders without CORS or mixed-content errors.
 */
export async function GET(request: NextRequest) {
  if (!isLocalRequestHost(request.headers.get("host"))) {
    return new Response("Local access only", { status: 403 });
  }

  const target = parseDhakaUrl(request.nextUrl.searchParams.get("url"));
  if (!target) {
    return new Response("Invalid DhakaFLIX URL", { status: 400 });
  }

  try {
    const response = await fetchDhakaWithValidatedRedirects(target, {
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
      headers: { Accept: "text/html,application/xhtml+xml,*/*" },
    });

    if (!response.ok) {
      return new Response("DhakaFLIX folder request failed", { status: response.status });
    }

    return new Response(await readLimitedListing(response), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return new Response("DhakaFLIX folder not reachable", { status: 502 });
  }
}
