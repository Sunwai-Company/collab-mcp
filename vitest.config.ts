import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The first test of a file also loads the code; on a busy computer that alone takes over 5 s.
  test: { include: ['tests/**/*.test.ts'], environment: 'node', testTimeout: 30_000 },
});
