// Helpers for the local-only playback routes used by the Tauri app and by
// http://localhost:3000 development on the user's own PC.

const DHAKAFLIX_FIRST_OCTETS = "172.16.50";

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
