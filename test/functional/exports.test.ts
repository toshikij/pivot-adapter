/**
 * Guard: every runtime export of both entry points, every public PivotClient
 * method and every public FakePivot member must be exercised by a functional
 * test. Adding an export without a functional test fails this file.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as main from "pivot-adapter";
import * as testing from "pivot-adapter/testing";

const here = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(here)
  .filter((f) => f.endsWith(".ts") && f !== "exports.test.ts")
  .map((f) => readFileSync(join(here, f), "utf8"))
  .join("\n");

const used = (name: string, pattern = new RegExp(`\\b${name}\\b`)) => pattern.test(sources);

/** Public members of a class, read from its published type declarations (TypeScript `private` members exist at runtime too). */
function declaredPublicMembers(dts: string, className: string): string[] {
  const text = readFileSync(fileURLToPath(new URL(`../../dist/${dts}`, import.meta.url)), "utf8");
  const start = text.indexOf(`export declare class ${className} {`);
  if (start < 0) throw new Error(`${className} not found in ${dts}`);
  const body = text.slice(start, text.indexOf("\n}", start));
  const names = [...body.matchAll(/^ {4}(?:readonly |static |get |set )*([A-Za-z]\w*)\s*[<(:;?]/gm)].map((m) => m[1]!);
  return [...new Set(names)].filter((n) => n !== "constructor");
}

describe("functional coverage of the public API", () => {
  it("covers every runtime export of pivot-adapter", () => {
    const missing = Object.keys(main).filter((name) => !used(name));
    expect(missing).toEqual([]);
  });

  it("covers every runtime export of pivot-adapter/testing", () => {
    expect(Object.keys(testing).filter((name) => !used(name))).toEqual([]);
  });

  it("covers every public PivotClient method", () => {
    const members = declaredPublicMembers("client.d.ts", "PivotClient");
    expect(members.length).toBeGreaterThan(20);
    const missing = members.filter((m) => !used(m, new RegExp(`\\.${m}\\b`)));
    expect(missing).toEqual([]);
  });

  it("covers every public FakePivot member", () => {
    const members = declaredPublicMembers("testing/fake-pivot.d.ts", "FakePivot");
    expect(members).toContain("inject");
    // Credentials are read through clientOptions().
    const missing = members.filter((m) => !["merchantId", "merchantSecret", "callbackApiKey"].includes(m)).filter((m) => !used(m, new RegExp(`\\.${m}\\b`)));
    expect(missing).toEqual([]);
  });
});
