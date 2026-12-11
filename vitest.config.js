import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.js'],
    // Live MongoDB tests are opt-in (`npm run test:db`), never part of the default suite.
    exclude: ['src/tests/live/**', '**/node_modules/**'],
    restoreMocks: true,
  },
});
