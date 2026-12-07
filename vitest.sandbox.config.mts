import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Functional tests against the real Pivot sandbox (https://api-stg.pivot-payment.com),
// through the BUILT package. Needs PIVOT_SANDBOX_MERCHANT_ID and
// PIVOT_SANDBOX_MERCHANT_SECRET; skipped otherwise. `npm run test:sandbox` builds first.
const dist = (path: string) => fileURLToPath(new URL(`./dist/${path}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^pivot-adapter\/testing$/, replacement: dist("testing/index.js") },
      { find: /^pivot-adapter$/, replacement: dist("index.js") },
    ],
  },
  test: {
    include: ["test/sandbox/**/*.test.ts"],
    environment: "node",
    testTimeout: 120_000,
    fileParallelism: false,
  },
});
