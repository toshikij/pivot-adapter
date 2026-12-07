/**
 * The package as an app installs it: `npm pack`, install the tarball into an
 * empty project, then run plain Node (no Vitest, no TypeScript, no aliases)
 * that imports both entry points and takes a payment and a refund through
 * FakePivot end to end.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const run = (cmd: string, args: string[], cwd: string) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

let work = "";
let tarball = "";

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "pivot-adapter-consumer-"));
  // dist/ is already built by `npm run test:functional`; skip prepare.
  const packed = JSON.parse(run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", work], root)) as { filename: string; files: { path: string }[] }[];
  tarball = join(work, packed[0]!.filename);
  writeFileSync(join(work, "files.json"), JSON.stringify(packed[0]!.files.map((f) => f.path)));
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", "--prefer-offline", tarball], work);
}, 180_000);

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

describe("the published package", () => {
  it("ships only dist/, the README and package.json, with type declarations", () => {
    const files = JSON.parse(readFileSync(join(work, "files.json"), "utf8")) as string[];
    expect(files.every((f) => f.startsWith("dist/") || f === "README.md" || f === "package.json")).toBe(true);
    expect(files).toEqual(expect.arrayContaining(["dist/index.js", "dist/index.d.ts", "dist/testing/index.js", "dist/testing/index.d.ts"]));
    expect(files.some((f) => f.includes("test") && !f.startsWith("dist/testing/"))).toBe(false);
    expect(existsSync(join(work, "node_modules", "zod"))).toBe(true);
  });

  it("works from plain Node: imports, a paid checkout, a refund and a verified callback", () => {
    const script = `
      import assert from "node:assert/strict";
      import { PivotClient, paymentState, PivotValidationError, toMinorUnits } from "pivot-adapter";
      import { FakePivot } from "pivot-adapter/testing";
      import pkg from "pivot-adapter/package.json" with { type: "json" };

      assert.equal(typeof pkg.version, "string");
      assert.equal(toMinorUnits("490.50", "USD"), 49050n);

      const fake = new FakePivot();
      const pivot = new PivotClient({ ...fake.clientOptions(), retry: { baseDelayMs: 0, maxDelayMs: 0 } });
      const input = {
        clientReferenceId: "consumer-order-1",
        amount: 49000,
        redirectUrl: { successReturnUrl: "https://c.example/ok", failureReturnUrl: "https://c.example/f", expirationReturnUrl: "https://c.example/e" },
        orderInformation: { productDetails: [{ type: "DIGITAL", name: "Item", quantity: 1, price: 49000 }] },
      };
      await assert.rejects(pivot.createPayment({ ...input, amount: -1 }), PivotValidationError);
      const { session } = await pivot.createPayment(input);
      fake.pay(session.id);
      const event = await pivot.handleCallback(fake.callback("PAYMENT.PAID", session.id));
      assert.equal(event.kind, "payment");
      assert.equal(event.state.outcome, "paid");
      assert.equal(paymentState(await pivot.getPayment(session.id)).outcome, "paid");
      const { plan } = await pivot.syncPayment({ clientReferenceId: input.clientReferenceId, current: "pending", amount: 49000 });
      assert.equal(plan.shouldFulfil, true);
      const { refund } = await pivot.createRefund({ clientReferenceId: "consumer-refund-1", paymentSessionId: session.id, reason: "OTHERS" });
      assert.equal(refund.status, "PENDING");
      console.log("consumer ok");
    `;
    writeFileSync(join(work, "consumer.mjs"), script);
    expect(run(process.execPath, ["consumer.mjs"], work).trim()).toBe("consumer ok");
  });

  it("refuses CommonJS require with a clear error (the package is ESM only)", () => {
    writeFileSync(join(work, "cjs.cjs"), `try { require("pivot-adapter"); console.log("loaded"); } catch (e) { console.log(e.code); }`);
    // Node >= 22.12 can require() ESM; older Node reports ERR_REQUIRE_ESM or ERR_PACKAGE_PATH_NOT_EXPORTED.
    expect(["loaded", "ERR_REQUIRE_ESM", "ERR_PACKAGE_PATH_NOT_EXPORTED"]).toContain(run(process.execPath, ["cjs.cjs"], work).trim());
  });
});
