// What every AI prompt says Ledgerline is: the company overview's own words, never "billing and time tracking"
// (the ICP rules out firms that need time tracking as the main product).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { data } from "../lib/data/hub.js";
import { productLine } from "../lib/company.js";

const root = path.resolve(import.meta.dirname, "..");
const sources = ["sales", "marketing", "support", "customer-success", "finance", "operations", "assistant", "lib"]
  .flatMap((d) => readdirSync(path.join(root, d)).filter((f) => f.endsWith(".ts")).map((f) => path.join(root, d, f)));

describe("AI prompts", () => {
  it("describe the product from docs/company_overview.md", async () => {
    const line = productLine(await data());
    expect(line).toContain("billing and subscription software for professional services firms");
    expect(line).toContain("not a time-tracking or practice-management product");
  });
  it("never call Ledgerline a time-tracking product", () => {
    const bad = sources.flatMap((f) => readFileSync(f, "utf8").split("\n").map((l, i) => ({ f: path.relative(root, f), i: i + 1, l })))
      .filter(({ l }) => /system:/.test(l) && /Ledgerline \([^)]*time tracking/i.test(l));
    expect(bad.map(({ f, i }) => `${f}:${i}`)).toEqual([]);
  });
});
