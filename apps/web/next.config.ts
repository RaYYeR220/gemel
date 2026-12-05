import type { NextConfig } from 'next';

// Every route whose function may count the scoreboard resumes it from the committed snapshot.
const SCOREBOARD_ROUTES = ['/api/state', '/api/order/[chain]/[id]', '/api/batches', '/api/moves', '/api/demo/[action]', '/api/demo'];

const nextConfig: NextConfig = {
  // The SDK ships TypeScript source; Next compiles it from the workspace.
  transpilePackages: ['@gemel/sdk'],
  // Data files are read from disk at request time; make sure they ship with the routes that read them.
  outputFileTracingIncludes: {
    '/api/results/[name]': ['./data/results/**'],
    ...Object.fromEntries(SCOREBOARD_ROUTES.map((r) => [r, ['./data/scoreboard.json']])),
  },
};

export default nextConfig;
