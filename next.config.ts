import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["@electric-sql/pglite", "pg", "bcryptjs"],
  eslint: {
    ignoreDuringBuilds: true,
  },
};

export default nextConfig;
