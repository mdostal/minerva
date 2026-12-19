import { defineConfig } from "vitest/config";

// vitest runs only the shared pantheon-v2 conformance suites (tests/contract/*.vitest.ts); every
// other Minerva test runs under `tsx --test` (npm test).
export default defineConfig({
  test: {
    include: ["tests/contract/**/*.vitest.ts"],
    pool: "forks",
    maxWorkers: 2,
    minWorkers: 1,
  },
});
