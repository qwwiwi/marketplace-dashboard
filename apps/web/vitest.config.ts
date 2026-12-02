import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@\//, replacement: fileURLToPath(new URL('./src/', import.meta.url)) },
      // Next.js resolves `server-only` to an empty module on the server; tests run on the server.
      { find: /^server-only$/, replacement: fileURLToPath(new URL('./test/server-only-stub.ts', import.meta.url)) },
    ],
  },
  test: {
    include: ['test/**/*.test.ts'],
    // Same throwaway Postgres 17 with all migrations and real role grants as the REST API tests.
    globalSetup: ['../api/test/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
