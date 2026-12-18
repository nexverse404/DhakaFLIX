// Helpers for the local-only playback routes used by the Tauri app and by
// http://localhost:3000 development on the user's own PC.

const DHAKAFLIX_FIRST_OCTETS = "172.16.50";
export const MAX_LISTING_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;

/**
 * The local routes only accept requests sent to localhost / 127.0.0.1 / ::1.
 * Requests that arrive through Vercel or any public host are rejected.
 */
export function isLocalRequestHost(hostHeader: string | null): boolean {
  if (!hostHeader) return false;
  let host = hostHeader.trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end === -1 ? host : host.slice(1, end);
  } else {
    host = host.replace(/:\d+$/, "");
  }
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/**
 * Accepts only plain http URLs on the DhakaFLIX BDIX subnet (172.16.50.1-254).
 */
export function parseDhakaUrl(input: string | null): URL | null {
  if (!input) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    const octets = url.hostname.split(".");
    if (octets.length !== 4) return null;
    const last = octets[3];
    if (!/^\d{1,3}$/.test(last)) return null;
    if (octets.slice(0, 3).join(".") !== DHAKAFLIX_FIRST_OCTETS) return null;
    const lastOctet = Number(last);
    if (lastOctet < 1 || lastOctet > 254) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Fetch a DhakaFLIX URL without automatically following redirects. Every
 * destination is validated again, preventing an allowed BDIX URL from
 * redirecting the local proxy to an arbitrary host.
 */
export async function fetchDhakaWithValidatedRedirects(
  target: URL,
  init: RequestInit = {}
): Promise<Response> {
  let current = target;
  for (let redirectCount = 0; ; redirectCount += 1) {
    const response = await fetch(current, { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    if (redirectCount >= MAX_REDIRECTS) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Too many DhakaFLIX redirects");
    }
    let destination: URL | null = null;
    try {
      destination = parseDhakaUrl(new URL(location, current).href);
    } catch {
      destination = null;
    }
    if (!destination) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("DhakaFLIX redirect left the allowed subnet");
    }
    await response.body?.cancel().catch(() => undefined);
    current = destination;
  }
}

/** Read a directory response with both declared and actual byte limits. */
export async function readLimitedListing(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > MAX_LISTING_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("DhakaFLIX folder listing is too large");
  }
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_LISTING_BYTES) {
      throw new Error("DhakaFLIX folder listing is too large");
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_LISTING_BYTES) {
        await reader.cancel();
        throw new Error("DhakaFLIX folder listing is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

const CONTENT_TYPES: Record<string, string> = {
  mkv: "video/x-matroska",
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  webm: "video/webm",
  avi: "video/x-msvideo",
  mov: "video/quicktime",
  wmv: "video/x-ms-wmv",
  ts: "video/mp2t",
};

/** Returns a video Content-Type from a file name when DhakaFLIX sends none. */
export function guessVideoContentType(fileName: string): string | null {
  const match = /\.([a-z0-9]{2,5})$/i.exec(fileName.trim());
  if (!match) return null;
  return CONTENT_TYPES[match[1].toLowerCase()] ?? null;
}
