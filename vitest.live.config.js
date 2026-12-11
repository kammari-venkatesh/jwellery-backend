import { defineConfig } from 'vitest/config';

/** Live MongoDB integration tests. Opt-in: `MONGODB_TEST_URI=... npm run test:db -w server`. */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/tests/live/**/*.live.test.js'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 20_000,
    restoreMocks: true,
  },
});
