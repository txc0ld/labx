import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  distDir: process.env.LABX_NEXT_DIST_DIR ?? ".next",
  reactStrictMode: true,
  poweredByHeader: false,
  // The project has its own instructions for agents. Without these two the dev server writes more of them into web/.
  agentRules: false,
  experimental: { agentUpgrade: false },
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
