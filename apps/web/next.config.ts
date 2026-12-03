import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // The SDK ships TypeScript source; Next compiles it from the workspace.
  transpilePackages: ['@gemel/sdk'],
};

export default nextConfig;
