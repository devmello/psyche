import { defineConfig } from "vitest/config";

// The soak harness (test/soak). Not part of `vitest run`: see test/soak/gateway.soak.ts.
export default defineConfig({
  test: {
    include: ["test/soak/**/*.soak.ts"],
    pool: "forks",
    execArgv: ["--expose-gc"],
    testTimeout: 0,
    hookTimeout: 120_000,
  },
});
