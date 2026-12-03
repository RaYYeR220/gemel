import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const require = createRequire(import.meta.url);

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('.', import.meta.url)),
      // Next resolves `server-only` to an empty module on the server; tests run server code only.
      'server-only': require.resolve('next/dist/compiled/server-only/empty.js'),
    },
  },
  test: { include: ['test/unit/**/*.test.ts'] },
});
