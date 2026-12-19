import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { NextApiRequest, NextApiResponse } from "next";
import localStream from "../pages/api/local/stream/[...path]";

const TARGET = "http://172.16.50.14/Movies/binary.mkv";
const ROUTE = `/api/local/stream/binary.mkv?url=${encodeURIComponent(TARGET)}`;

type FetchImplementation = typeof globalThis.fetch;
type RawResponse = {
  status: number | undefined;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
};

async function withRoute(
  fetchImplementation: FetchImplementation,
  run: (port: number) => Promise<void>
): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImplementation;
  const server = http.createServer((req, res) => {
    void localStream(
      req as NextApiRequest,
      res as NextApiResponse
    ).catch(() => res.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  try {
    await run(port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    globalThis.fetch = originalFetch;
  }
}

function request(
  port: number,
  options: { method?: string; headers?: Record<string, string> } = {}
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: ROUTE,
      method: options.method || "GET",
      headers: options.headers,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
      res.on("aborted", () => reject(new Error("Response aborted")));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

function responsePort(port: number): Promise<{
  req: http.ClientRequest;
  res: http.IncomingMessage;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: ROUTE,
      headers: { Range: "bytes=0-" },
    }, (res) => resolve({ req, res }));
    req.on("error", reject);
    req.end();
  });
}

async function within<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for stream event")), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("raw Node streaming preserves binary bodies and partial framing", { timeout: 10000 }, async () => {
  const payload = Buffer.from([0, 255, 1, 128, 2, 254, 3, 127]);
  await withRoute(async (_input, init) => {
    assert.equal(new Headers(init?.headers).get("range"), "bytes=2-5");
    return new Response(payload.subarray(2, 6), {
      status: 206,
      headers: {
        "Content-Length": "4",
        "Content-Range": "bytes 2-5/8",
        "Accept-Ranges": "bytes",
        "Content-Type": "application/octet-stream",
      },
    });
  }, async (port) => {
    const response = await request(port, { headers: { Range: "bytes=2-5" } });
    assert.equal(response.status, 206);
    assert.equal(response.headers["content-length"], "4");
    assert.equal(response.headers["content-range"], "bytes 2-5/8");
    assert.deepEqual(response.body, payload.subarray(2, 6));
  });
});

test("HEAD preserves the represented length and cancels the upstream body", { timeout: 10000 }, async () => {
  let cancellations = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Buffer.alloc(1024, 7));
    },
    cancel() {
      cancellations += 1;
    },
  });
  await withRoute(async () => new Response(body, {
    headers: { "Content-Length": "1024", "Accept-Ranges": "bytes" },
  }), async (port) => {
    const response = await request(port, { method: "HEAD" });
    assert.equal(response.status, 200);
    assert.equal(response.headers["content-length"], "1024");
    assert.equal(response.body.length, 0);
    assert.equal(cancellations, 1);
  });
});

for (const scenario of [
  { name: "underlong", declared: 12, actual: 8 },
  { name: "overlong", declared: 4, actual: 8 },
]) {
  test(`raw Node streaming rejects an ${scenario.name} upstream body`, { timeout: 10000 }, async () => {
    await withRoute(async () => new Response(Buffer.alloc(scenario.actual, 9), {
      headers: { "Content-Length": String(scenario.declared) },
    }), async (port) => {
      await assert.rejects(request(port), (error: NodeJS.ErrnoException) => {
        assert.match(`${error.code || ""} ${error.message}`, /ECONNRESET|aborted|socket hang up|premature/i);
        return true;
      });
    });
  });
}

test("malformed partial framing fails before proxying the response", { timeout: 10000 }, async () => {
  await withRoute(async () => new Response(Buffer.alloc(5), {
    status: 206,
    headers: {
      "Content-Length": "5",
      "Content-Range": "bytes 0-3/10",
    },
  }), async (port) => {
    const response = await request(port, { headers: { Range: "bytes=0-3" } });
    assert.equal(response.status, 502);
    assert.match(response.body.toString(), /invalid.*framing/i);
  });
});

test("raw Node pipeline applies backpressure to a paused client", { timeout: 20000 }, async () => {
  const chunk = Buffer.alloc(64 * 1024, 5);
  const chunkCount = 256;
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls === chunkCount) {
        controller.close();
        return;
      }
      pulls += 1;
      controller.enqueue(chunk);
    },
  });
  await withRoute(async () => new Response(body, {
    headers: { "Content-Length": String(chunk.length * chunkCount) },
  }), async (port) => {
    const { res } = await responsePort(port);
    res.pause();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(pulls < chunkCount, `upstream was fully consumed while paused (${pulls} chunks)`);

    let received = 0;
    res.on("data", (data: Buffer) => { received += data.length; });
    const ended = new Promise<void>((resolve, reject) => {
      res.on("end", resolve);
      res.on("error", reject);
    });
    res.resume();
    await ended;
    assert.equal(received, chunk.length * chunkCount);
    assert.equal(pulls, chunkCount);
  });
});

test("client disconnect cancels the upstream web stream", { timeout: 10000 }, async () => {
  let notifyCancelled: (() => void) | undefined;
  const cancelled = new Promise<void>((resolve) => { notifyCancelled = resolve; });
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Buffer.alloc(64 * 1024, 3));
    },
    cancel() {
      notifyCancelled?.();
    },
  });
  await withRoute(async () => new Response(body), async (port) => {
    const { req, res } = await responsePort(port);
    res.once("data", () => res.destroy());
    await within(cancelled, 3000);
    req.destroy();
  });
});
