import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["@electric-sql/pglite", "pg", "bcryptjs"],
  outputFileTracingIncludes: {
    "/*": ["./twiggy_genie_v1/*.json"],
  },
  eslint: {
    ignoreDuringBuilds: true,
  },
};

export default nextConfig;
