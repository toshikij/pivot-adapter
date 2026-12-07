import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/sandbox/**", "test/functional/**"],
    environment: "node",
    restoreMocks: true,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/index.ts"],
      reporter: ["text", "json-summary", "html"],
      thresholds: { lines: 99, statements: 99, functions: 99, branches: 99 },
    },
  },
});
