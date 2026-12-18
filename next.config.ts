import type { NextConfig } from "next";

// The desktop app ships a static Next.js export. Rust serves those files and
// handles the local API and stream proxy, so no Node.js server is bundled.
// Vercel and normal builds keep the default server output.
const isTauriBuild = process.env.BUILD_TARGET === "tauri";

const nextConfig: NextConfig = {
  ...(isTauriBuild ? { output: "export" as const } : {}),
  poweredByHeader: false,
  images: {
    ...(isTauriBuild ? { unoptimized: true } : {}),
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
    "*.e2b.app",
  ],
  ...(isTauriBuild
    ? {}
    : {
        outputFileTracingIncludes: {
          // Routes that read catalog JSON from disk need the catalog bundle.
          "/api/dhakaflix/catalog": ["./public/catalog/**/*"],
          "/api/search": ["./public/catalog/**/*"],
          "/api/media/*": [
            "./public/catalog/**/*",
            "./public/metadata/**/*",
            "./data/metadata/**/*",
          ],
        },
        // Old shared links used /movie/<id>. The static desktop app uses
        // /movie?id=<id>, so keep the old web links working.
        async redirects() {
          return [{ source: "/movie/:id", destination: "/movie?id=:id", permanent: false }];
        },
        // Long-lived caching for static assets that rarely change.
        async headers() {
          return [
            {
              source: "/movi.wasm",
              // movi.wasm is not content-hashed; revalidate it regularly so
              // player updates are not hidden by a year-long immutable cache.
              headers: [{ key: "Cache-Control", value: "public, max-age=3600, must-revalidate" }],
            },
            {
              source: "/catalog/:path*",
              headers: [
                { key: "Cache-Control", value: "public, max-age=3600, stale-while-revalidate=86400" },
              ],
            },
          ];
        },
      }),
  experimental: {
    agentUpgrade: "security",
  },
};

export default nextConfig;
