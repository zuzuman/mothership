// Pure helpers: business hours, text similarity, fact checks, JSON extraction.
import { describe, expect, it } from "vitest";
import { addBusinessHours, businessHoursBetween, isAfterHours } from "../lib/clock.js";
import { extractJson } from "../lib/llm.js";
import { cluster, nameSimilarity } from "../lib/text.js";
import { checkFacts } from "../lib/views/factcheck.js";
import { plural, signedPct, usd } from "../lib/views/format.js";
import { Insight, Panel, Visual } from "../lib/views/contract.js";
import { addDays, daysBetween, healthWaterfall, num, passed, setNow, visuals, when } from "../lib/views/visual.js";

describe("business hours (US Central wall clock, 8-17 Mon-Fri)", () => {
  it("counts only working hours", () => {
    expect(businessHoursBetween("2026-10-30 16:00:00", "2026-11-02 09:00:00")).toBe(2); // Fri 16-17 + Mon 8-9
    expect(businessHoursBetween("2026-10-31 10:00:00", "2026-11-01 10:00:00")).toBe(0); // weekend
  });
  it("adds business hours across a weekend", () => {
    expect(addBusinessHours("2026-10-30 16:30:00", 1)).toBe("2026-11-02 08:30");
  });
  it("knows out-of-hours", () => {
    expect(isAfterHours("2026-10-30 21:55:26")).toBe(true);
    expect(isAfterHours("2026-10-30 10:00:00")).toBe(false);
  });
});

describe("text", () => {
  it("treats firm-name variants as the same customer", () => {
    expect(nameSimilarity("Diaz & Moss Legal", "Diaz and Moss Legal LLP")).toBeGreaterThan(0.8);
    expect(nameSimilarity("Diaz & Moss Legal", "Tanaka CPAs")).toBeLessThan(0.3);
  });
  it("clusters near-duplicate reports", () => {
    const g = cluster(["Invoice total is wrong after update", "invoice total wrong since update", "How do I add a user?", "Invoice total is wrong"], 0.3);
    expect(g.some((x) => x.length === 3)).toBe(true);
  });
});

describe("fact checks on drafts", () => {
  const wanted = [{ label: "Invoice", value: "INV-12341" }, { label: "Amount", value: "1234.5" }, { label: "Due", value: "2026-09-27" }];
  it("accepts the ways people write amounts and dates", () => {
    const r = checkFacts("Invoice INV-12341 for $1,234.50 was due on September 27, 2026.", wanted);
    expect(r.every((x) => x.ok)).toBe(true);
  });
  it("flags a missing or changed fact", () => {
    const r = checkFacts("Invoice INV-12341 for $1,200 is overdue.", wanted);
    expect(r.find((x) => x.label === "Amount")!.ok).toBe(false);
    expect(r.find((x) => x.label === "Due")!.ok).toBe(false);
  });
  it("ignores facts with no value", () => {
    expect(checkFacts("anything", [{ label: "Empty", value: "" }])).toEqual([]);
  });
});

describe("extractJson", () => {
  it("reads plain, fenced and embedded JSON", () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('Here:\n```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(extractJson('Sure! {"a":{"b":"}"}} trailing')).toEqual({ a: { b: "}" } });
  });
  it("throws when there is no JSON", () => {
    expect(() => extractJson("no json here")).toThrow();
  });
});

describe("format", () => {
  it("formats money, percentages and plurals", () => {
    expect(usd(1234.5, true)).toBe("$1,234.50");
    expect(usd(null)).toBe("n/a");
    expect(signedPct(0.123)).toBe("+12.3%");
    expect(plural(1, "day")).toBe("1 day");
    expect(plural(3, "day")).toBe("3 days");
  });
});

describe("visual helpers", () => {
  it("keeps numbers drawable and drops empty blocks", () => {
    expect(num(NaN)).toBe(0); expect(num(Infinity, 5)).toBe(5); expect(num("12.5")).toBe(12.5); expect(num(null)).toBe(0);
    expect(visuals(null, false, "", undefined, { type: "checks", items: [{ label: "ok", state: "ok" }] } as any)).toHaveLength(1);
  });
  it("writes dates the way the screens read them", () => {
    expect(when("2026-10-31 08:23")).toBe("Sat 31 Oct · 08:23");
    expect(when("2026-11-02")).toBe("Mon 2 Nov");
    expect(when("")).toBe("");
    expect(addDays("2026-10-31", 45)).toBe("2026-12-15");
    expect(daysBetween("2026-11-03", "2026-10-31")).toBe(3);
  });
  it("marks a deadline passed against the data's clock, not the computer's", () => {
    setNow("2026-11-02 10:00");
    expect(passed("2026-11-02 08:59")).toBe(true);
    expect(passed("2026-11-02 11:00")).toBe(false);
    expect(passed("2026-11-01")).toBe(true);
    expect(passed("")).toBe(false);
    setNow("");
    expect(passed("2020-01-01")).toBe(false);
  });
  it("builds a health waterfall from 75 that ends at the score", () => {
    const v = healthWaterfall(75, [{ factor: "usage", points: -35, detail: "4/15 seats" }, { factor: "nps", points: 0 }, { factor: "low CSAT", points: -8 }])!;
    expect(v.type).toBe("waterfall");
    const w = Visual.parse(v) as any;
    expect(w.start.value + w.steps.reduce((t: number, s: any) => t + s.value, 0)).toBe(32);
    expect(w.steps.map((s: any) => s.label)).toEqual(["Usage", "Low CSAT"]);
    expect(healthWaterfall(75, [])).toBeNull();
  });
  it("validates a visual insight or panel, so a broken picture fails where it is built", () => {
    const ok = { id: "x", title: "X", topic: "Cash & revenue", team: "finance", kind: "visual", data: { type: "parts", segments: [{ label: "A", value: 1 }] } };
    expect((Insight.parse(ok) as any).data.format).toBe("number");
    expect(() => Insight.parse({ ...ok, data: { type: "parts", segments: [] } })).toThrow();
    expect(() => Panel.parse({ id: "p", title: "P", team: "t", kind: "visual", data: { type: "meter", value: 1, max: 0 } })).toThrow();
    expect(Panel.parse({ id: "p", title: "P", team: "t", kind: "list", data: ["a"] })).toBeTruthy();
  });
});
