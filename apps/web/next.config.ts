import { fileURLToPath } from 'node:url';

import type { NextConfig } from 'next';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

const config: NextConfig = {
  output: 'standalone',
  // Monorepo: trace @mpdash/queries and hoisted node_modules from the repository root.
  outputFileTracingRoot: repoRoot,
  turbopack: { root: repoRoot },
  // @mpdash/queries ships TypeScript sources (imports with .ts extensions).
  transpilePackages: ['@mpdash/queries'],
  serverExternalPackages: ['postgres'],
  poweredByHeader: false,
  // No source maps for the browser.
  productionBrowserSourceMaps: false,
  reactStrictMode: true,
  images: { unoptimized: true },
  experimental: {
    // Server actions accept only small forms (login, cost, keys).
    serverActions: { bodySizeLimit: '64kb' },
  },
};

export default config;
