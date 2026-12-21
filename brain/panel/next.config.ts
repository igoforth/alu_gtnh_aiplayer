import path from 'node:path'
import type { NextConfig } from 'next'

// A static export: `next build` writes plain files to out/, and the brain's own HTTP server serves them
// (src/panel/server.ts). There is no Next server process, so nothing here may need one (no rewrites,
// headers, middleware or image optimisation). The CSP is the brain's: it hashes each page's inline scripts.
const config: NextConfig = {
  output: 'export',
  // While the hand-written panel is still served at /, this one lives under /next.
  basePath: '/next',
  reactStrictMode: true,
  poweredByHeader: false,
  devIndicators: false,
  images: { unoptimized: true },
  // The brain is the workspace root; the panel imports the 3D viewer from it (src/render/viewer3d.js).
  turbopack: { root: path.join(import.meta.dirname, '..') },
}

export default config
