import type { NextConfig } from "next";

// Tauri builds a standalone Next.js server that runs on the user's PC.
// Vercel and normal builds keep the default server output.
const isTauriBuild = process.env.BUILD_TARGET === "tauri";

const nextConfig: NextConfig = {
  ...(isTauriBuild ? { output: "standalone" as const } : {}),
  poweredByHeader: false,
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "image.tmdb.org" },
      { protocol: "http", hostname: "172.16.50.7" },
      { protocol: "http", hostname: "172.16.50.8" },
      { protocol: "http", hostname: "172.16.50.10" },
      { protocol: "http", hostname: "172.16.50.12" },
      { protocol: "http", hostname: "172.16.50.14" },
    ],
  },
  allowedDevOrigins: [
    "192.168.10.112",
    "localhost",
    "127.0.0.1",
    "*.trycloudflare.com",
    "*.freebuff.site",
    "*.agent37.app",
  ],
  outputFileTracingIncludes: {
    // Routes that read catalog JSON from disk need the catalog bundle.
    "/api/dhakaflix/catalog": ["./public/catalog/**/*"],
    "/api/search": ["./public/catalog/**/*"],
    "/api/media/*": ["./public/catalog/**/*"],
    "/movie/[id]": ["./public/catalog/**/*"],
  },
  // Long-lived caching for static assets that rarely change.
  async headers() {
    return [
      {
        source: "/movi.wasm",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
      {
        source: "/catalog/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=3600, stale-while-revalidate=86400" },
        ],
      },
    ];
  },
  experimental: {
    agentUpgrade: "security",
  },
};

export default nextConfig;
