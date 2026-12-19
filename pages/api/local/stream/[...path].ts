import type { NextApiRequest, NextApiResponse } from "next";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import {
  createLocalStreamHeaders,
  fetchDhakaWithValidatedRedirects,
  isLocalRequestHost,
  parseDhakaUrl,
} from "@/lib/local-proxy";

// App Route Handler responses have Content-Length removed by Next 16.5's
// security framing filter, even when this proxy computed the correct length.
// The Pages API exposes Node's raw response, so Range clients and Movi can see
// the size while this stream still uses backpressure and never buffers a movie.
export const config = {
  api: {
    bodyParser: false,
    responseLimit: false,
  },
};

function text(res: NextApiResponse, status: number, message: string) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(message);
}

function hasUnsupportedContentEncoding(response: Response): boolean {
  const encoding = response.headers.get("content-encoding");
  return Boolean(encoding && encoding.trim().toLowerCase() !== "identity");
}

function declaredContentLength(response: Response): number | null {
  const value = response.headers.get("content-length");
  if (value === null) return null;
  if (!/^(?:0|[1-9]\d*)$/.test(value)) {
    throw new Error("Invalid upstream Content-Length");
  }
  const length = Number(value);
  if (!Number.isSafeInteger(length)) {
    throw new Error("Upstream Content-Length is too large");
  }
  return length;
}

/** Validate framing and return the exact GET body size when it is known. */
function expectedStreamBytes(response: Response): number | null {
  const contentLength = declaredContentLength(response);
  if (response.status === 206) {
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(
      response.headers.get("content-range") || ""
    );
    if (!match) throw new Error("Invalid upstream partial Content-Range");
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = match[3] === "*" ? null : Number(match[3]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start ||
      (total !== null && (!Number.isSafeInteger(total) || end >= total))) {
      throw new Error("Invalid upstream partial Content-Range");
    }
    const rangeLength = end - start + 1;
    if (contentLength !== null && contentLength !== rangeLength) {
      throw new Error("Upstream partial Content-Length does not match Content-Range");
    }
    return rangeLength;
  }
  if (response.status === 416 &&
    !/^bytes \*\/\d+$/i.test(response.headers.get("content-range") || "")) {
    throw new Error("Invalid upstream unsatisfiable Content-Range");
  }
  return contentLength;
}

function streamIntegrityGuard(expectedBytes: number | null): Transform {
  let received = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (expectedBytes !== null && received > expectedBytes) {
        callback(new Error("Upstream body exceeded its declared length"));
        return;
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (expectedBytes !== null && received !== expectedBytes) {
        callback(new Error("Upstream body ended before its declared length"));
        return;
      }
      callback();
    },
  });
}

export default async function localStream(
  req: NextApiRequest,
  res: NextApiResponse
) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    text(res, 405, "Method not allowed");
    return;
  }
  if (!isLocalRequestHost(req.headers.host ?? null)) {
    text(res, 403, "Local access only");
    return;
  }

  const requestUrl = new URL(req.url || "/", "http://localhost");
  const target = parseDhakaUrl(requestUrl.searchParams.get("url"));
  if (!target) {
    text(res, 400, "Invalid DhakaFLIX URL");
    return;
  }

  const range = req.headers.range || null;
  const rawIfRange = req.headers["if-range"];
  if (Array.isArray(rawIfRange)) {
    text(res, 400, "Invalid If-Range header");
    return;
  }
  const ifRange = rawIfRange || null;
  const upstreamHeaders = new Headers({ Accept: "*/*", "Accept-Encoding": "identity" });
  if (range) upstreamHeaders.set("Range", range);
  if (ifRange) upstreamHeaders.set("If-Range", ifRange);

  const headerController = new AbortController();
  const clientController = new AbortController();
  const headerTimer = setTimeout(() => headerController.abort(), 30000);
  const abortClient = () => clientController.abort();
  const handleResponseClose = () => {
    if (!res.writableFinished) abortClient();
  };
  req.once("aborted", abortClient);
  res.once("close", handleResponseClose);

  let upstream: Response | null = null;
  let streaming = false;
  try {
    try {
      upstream = await fetchDhakaWithValidatedRedirects(target, {
        method: req.method,
        headers: upstreamHeaders,
        cache: "no-store",
        signal: AbortSignal.any([headerController.signal, clientController.signal]),
      });
    } catch {
      if (!res.headersSent && !res.destroyed) {
        text(res, 502, "DhakaFLIX stream not reachable");
      }
      return;
    } finally {
      clearTimeout(headerTimer);
    }

    // undici transparently decodes fetched bodies. Returning their original
    // encoded length/range would misframe the decoded bytes, so reject the rare
    // upstream that ignores our explicit identity request instead.
    if (hasUnsupportedContentEncoding(upstream)) {
      await upstream.body?.cancel().catch(() => undefined);
      if (!res.headersSent && !res.destroyed) {
        text(res, 502, "DhakaFLIX stream returned an unsupported content encoding");
      }
      return;
    }

    let expectedBytes: number | null;
    try {
      expectedBytes = expectedStreamBytes(upstream);
    } catch {
      await upstream.body?.cancel().catch(() => undefined);
      if (!res.destroyed) text(res, 502, "Invalid DhakaFLIX stream framing");
      return;
    }

    if (req.method === "HEAD") {
      // HEAD has no downstream body, but its upstream response can still hold
      // a connection and buffers open until that body is cancelled.
      await upstream.body?.cancel().catch(() => undefined);
      res.statusCode = upstream.status;
      createLocalStreamHeaders(
        upstream,
        target,
        range,
        requestUrl.searchParams.get("download") === "1"
      ).forEach((value, name) => res.setHeader(name, value));
      res.end();
      return;
    }
    if (!upstream.body) {
      if (expectedBytes !== null && expectedBytes !== 0) {
        text(res, 502, "DhakaFLIX stream body is missing");
        return;
      }
      res.statusCode = upstream.status;
      createLocalStreamHeaders(
        upstream,
        target,
        range,
        requestUrl.searchParams.get("download") === "1"
      ).forEach((value, name) => res.setHeader(name, value));
      res.end();
      return;
    }

    const headers = createLocalStreamHeaders(
      upstream,
      target,
      range,
      requestUrl.searchParams.get("download") === "1"
    );
    res.statusCode = upstream.status;
    headers.forEach((value, name) => res.setHeader(name, value));

    const body = Readable.fromWeb(upstream.body as ReadableStream);
    streaming = true;
    await pipeline(body, streamIntegrityGuard(expectedBytes), res, {
      signal: clientController.signal,
    });
  } catch {
    if (upstream?.body && !streaming) {
      await upstream.body.cancel().catch(() => undefined);
    }
    // Headers may already be on the wire. Never turn a mid-stream failure into
    // a second HTTP response; destroy the socket so the client sees truncation.
    if (!res.writableFinished) res.destroy();
  } finally {
    clearTimeout(headerTimer);
    req.off("aborted", abortClient);
    res.off("close", handleResponseClose);
  }
}
