import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    // The Groww report upload sends up to three spreadsheets through a Server Action.
    serverActions: { bodySizeLimit: "16mb" },
  },
};

export default nextConfig;
