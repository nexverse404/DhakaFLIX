import type { NextRequest } from "next/server";
import {
  guessVideoContentType,
  isLocalRequestHost,
  parseDhakaUrl,
} from "@/lib/local-proxy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const FORWARDED_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "last-modified",
  "etag",
];

function fileNameFromPath(pathname: string): string {
  const last = pathname.split("/").pop() || "";
  try {
    return decodeURIComponent(last) || "video";
  } catch {
    return last || "video";
  }
}

/**
 * Local video stream for the desktop app.
 * Runs on the user's PC and forwards the file (with Range support) from the
 * DhakaFLIX server to the built-in player on the same origin.
 */
async function handleStream(request: NextRequest) {
  if (!isLocalRequestHost(request.headers.get("host"))) {
    return new Response("Local access only", { status: 403 });
  }

  const target = parseDhakaUrl(request.nextUrl.searchParams.get("url"));
  if (!target) {
    return new Response("Invalid DhakaFLIX URL", { status: 400 });
  }

  const upstreamHeaders = new Headers();
  const range = request.headers.get("range");
  if (range) upstreamHeaders.set("Range", range);
  const ifRange = request.headers.get("if-range");
  if (ifRange) upstreamHeaders.set("If-Range", ifRange);
  upstreamHeaders.set("Accept", "*/*");

  let upstream: Response;
  try {
    upstream = await fetch(target.href, {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers: upstreamHeaders,
      cache: "no-store",
      redirect: "follow",
      // Stop the upstream download as soon as the player closes the stream.
      signal: request.signal,
    });
  } catch {
    return new Response("DhakaFLIX stream not reachable", { status: 502 });
  }

  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  const fileName = fileNameFromPath(request.nextUrl.pathname);
  if (!headers.has("content-type")) {
    const guessed = guessVideoContentType(fileName);
    if (guessed) headers.set("Content-Type", guessed);
  }
  if (!headers.has("accept-ranges")) headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");

  if (request.nextUrl.searchParams.get("download") === "1") {
    const safeName = fileName.replace(/["\r\n]/g, "");
    headers.set(
      "Content-Disposition",
      `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
    );
  }

  if (request.method === "HEAD" || !upstream.body) {
    return new Response(null, { status: upstream.status, headers });
  }

  return new Response(upstream.body, { status: upstream.status, headers });
}

export { handleStream as GET, handleStream as HEAD };
