import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The host has 512 MB for everything. Rendered pages are still cached on disk; keeping a second copy
  // in memory let a steady crawl fill the server up (docs/INCIDENTS.md, 2026-12-28).
  cacheMaxMemorySize: 0,
};

export default nextConfig;
