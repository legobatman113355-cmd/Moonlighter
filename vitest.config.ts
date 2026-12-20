import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["packages/*/src/**/*.ts", "packages/phone/public/**/*.js", "packages/web/public/**/*.js"],
      exclude: ["**/*.test.ts", "**/testing/**"],
    },
  },
});
