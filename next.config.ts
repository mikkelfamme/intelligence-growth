import type { NextConfig } from "next";
import manifest from "./package.json";

const config: NextConfig = {
  poweredByHeader: false,
  agentRules: false,
  distDir: process.env.APP_DEV_DIST_DIR ?? ".next",
  generateBuildId: () => manifest.version,
  serverExternalPackages: ["pg", "pg-boss", "openid-client", "exceljs"],
  devIndicators: false,
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
        { key: "Cache-Control", value: "no-store" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'" },
      ],
    }];
  },
};
export default config;
