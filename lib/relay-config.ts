// DhakaFLIX stream URL helpers.
// Downloads link straight to the DhakaFLIX servers (172.16.50.x).
// Playback in the desktop app goes through the local Next.js routes on the
// same PC, which forward the file from DhakaFLIX with Range support.

const DHAKA_URL_PATTERN = /^https?:\/\/172\.16\.50\./i;

/**
 * Extracts the original DhakaFLIX URL from a URL that was wrapped by a proxy
 * (`...?url=http%3A%2F%2F172.16.50.x...`).
 * The query value is decoded only once, so %20 and other escapes in the
 * original file path stay intact.
 */
export function unwrapStreamUrl(url: string): string {
  if (!url || typeof url !== "string") return "";
  const trimmed = url.trim();

  if (trimmed.includes("url=")) {
    try {
      const inner = new URL(trimmed).searchParams.get("url");
      if (inner && DHAKA_URL_PATTERN.test(inner)) return inner;
    } catch {
      const match = trimmed.match(/[?&]url=([^&]+)/);
      if (match?.[1]) {
        try {
          const decoded = decodeURIComponent(match[1]);
          if (DHAKA_URL_PATTERN.test(decoded)) return decoded;
        } catch {
          // Keep the raw URL when the escape sequence is malformed.
        }
      }
    }
  }

  return trimmed;
}

/**
 * Same-origin folder listing URL for the desktop app (and localhost dev).
 */
export function buildLocalListUrl(folderUrl: string): string {
  return `/api/local/list?url=${encodeURIComponent(unwrapStreamUrl(folderUrl))}`;
}

function streamFileName(streamUrl: string): string {
  try {
    const pathname = new URL(streamUrl).pathname;
    const last = pathname.split("/").filter(Boolean).pop() || "";
    const decoded = decodeURIComponent(last);
    if (decoded && /\.[a-z0-9]{2,5}$/i.test(decoded)) return decoded;
    if (decoded) return `${decoded}.mkv`;
  } catch {}
  return "video.mkv";
}

/**
 * Same-origin video URL for the built-in player in the desktop app.
 * The local server (on the same PC) requests the file from DhakaFLIX and
 * forwards Range requests, so the player can seek without CORS errors.
 */
export function buildLocalStreamUrl(streamUrl: string): string {
  const direct = unwrapStreamUrl(streamUrl);
  const name = encodeURIComponent(streamFileName(direct));
  return `/api/local/stream/${name}?url=${encodeURIComponent(direct)}`;
}

/**
 * Same-origin download URL. Adds `download=1` so the local route sends a
 * Content-Disposition header and the webview saves the file.
 */
export function buildLocalDownloadUrl(streamUrl: string): string {
  return `${buildLocalStreamUrl(streamUrl)}&download=1`;
}
