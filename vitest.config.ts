import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.{ts,mjs}'],
    // Run filesystem-heavy tests separately to avoid contention on Windows.
    fileParallelism: false,
    testTimeout: 15000,
    hookTimeout: 15000,
  },
});
