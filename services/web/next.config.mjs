/**
 * Static export (SDD 12): the API service serves the built pages from
 * services/web/out on the same origin, so session cookies, the CSRF header
 * and the WebSocket origin check all work without a proxy. The Pages Router
 * is used because its pages carry no inline scripts, which allows a strict
 * script-src 'self' policy.
 *
 * Next 12 has no `output: 'export'` setting; `next build` followed by
 * `next export -o out` (npm run web:build at the root) writes the same files.
 */
/** @type {import('next').NextConfig} */
const config = {
  trailingSlash: true,
  reactStrictMode: true,
  images: { unoptimized: true },
  // Offline site network: no telemetry calls out.
  productionBrowserSourceMaps: false,
  // lib files shared with the Node test run import each other as './x.js';
  // let webpack find the .ts source for those.
  webpack: (cfg) => {
    cfg.resolve.extensionAlias = { ...cfg.resolve.extensionAlias, '.js': ['.ts', '.tsx', '.js'] };
    return cfg;
  },
};
export default config;
