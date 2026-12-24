import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  distDir: process.env.LABX_NEXT_DIST_DIR ?? ".next",
  reactStrictMode: true,
  poweredByHeader: false,
  // ESLint runs in CI (npm run lint), not inside next build, so a lint finding never fails a deploy.
  eslint: { ignoreDuringBuilds: true },
  images: {
    formats: ["image/avif", "image/webp"]
  },
  async headers() {
    // Nothing frames LABx, so no other site can lay something over its buttons.
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" }
        ]
      }
    ];
  },
  async redirects() {
    const moved: Record<string, string> = {
      "/terms": "/rules",
      "/legal": "/rules",
      "/guide": "/how-it-works",
      "/fairness": "/how-it-works",
      "/membership": "/how-it-works",
      "/eligibility": "/how-it-works",
      "/seller/:rest*": "/sell",
      "/profile/:rest*": "/my",
      "/piece/:rest*": "/",
      "/notifications": "/",
      "/review/:rest*": "/"
    };
    return Object.entries(moved).map(([source, destination]) => ({ source, destination, permanent: true }));
  }
};

export default nextConfig;
