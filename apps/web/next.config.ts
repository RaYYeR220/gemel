import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // The SDK ships TypeScript source; Next compiles it from the workspace.
  transpilePackages: ['@gemel/sdk'],
  // Result files are read from disk at request time; make sure they ship with the route.
  outputFileTracingIncludes: { '/api/results/[name]': ['./data/results/**'] },
};

export default nextConfig;
