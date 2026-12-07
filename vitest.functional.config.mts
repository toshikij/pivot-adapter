import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Functional tests run against the BUILT package (dist/), imported by its
// public name, the way an app uses it. `npm run test:functional` builds first.
const dist = (path: string) => fileURLToPath(new URL(`./dist/${path}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^pivot-adapter\/testing$/, replacement: dist("testing/index.js") },
      { find: /^pivot-adapter$/, replacement: dist("index.js") },
    ],
  },
  test: {
    include: ["test/functional/**/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
  },
});
