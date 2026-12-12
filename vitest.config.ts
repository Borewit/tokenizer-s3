import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.js'],
    testTimeout: 20000,
    coverage: {
      provider: 'v8',
      include: ['lib/**/*.js'],
      reporter: ['lcov', 'text']
    }
  }
});
