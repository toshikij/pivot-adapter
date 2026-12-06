import { defineConfig } from "vitest/config";

// Runs against the real Pivot sandbox (https://api-stg.pivot-payment.com).
// Needs PIVOT_SANDBOX_MERCHANT_ID and PIVOT_SANDBOX_MERCHANT_SECRET; skipped otherwise.
export default defineConfig({
  test: {
    include: ["test/sandbox/**/*.test.ts"],
    environment: "node",
    testTimeout: 120_000,
    fileParallelism: false,
  },
});
