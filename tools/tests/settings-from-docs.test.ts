// Company rules come from HR and the policy documents, settings override them, and nothing is typed into code:
// lib/policy.ts, lib/owners.ts, the urgency rule (lib/views/work.ts) and the board pack's comparisons.
import { afterEach, describe, expect, it } from "vitest";
import { kpis } from "../finance/fin4-kpis.js";
import { readDoc } from "../lib/data/files.js";
import { data } from "../lib/data/hub.js";
import { actorFor, holders, ownerText } from "../lib/owners.js";
import { setConfig } from "../lib/platform.js";
import { csatFloor, discountRule, icpSize, segmentCut, segmentOf, segmentReps, slaPolicy, usePolicyDocs } from "../lib/policy.js";
import { urgencyByRule } from "../lib/views/work.js";

afterEach(() => {
  setConfig({ rule_segment_cut: "", process_owners: "", urgent_amount_usd: "", urgent_sla_minutes: "" });
  usePolicyDocs(readDoc);
});

describe("rules read from the policy documents", () => {
  it("reads the playbook, ICP, pricing and SLA documents in the data room", () => {
    expect(segmentCut()).toBe(200);
    expect(segmentOf(150)).toBe("Under 200 staff");
    expect(segmentOf(200)).toBe("200+ staff");
    const reps = segmentReps();
    expect(reps.small.join(" ")).toMatch(/Nick/);
    expect(reps.large.join(" ")).toMatch(/Owen/);
    expect(icpSize().min).toBe(10);
    expect(discountRule()).toMatchObject({ aeMaxPct: 10, approver: expect.stringMatching(/Head of Sales/) });
    expect(slaPolicy()).toMatchObject({ standardHours: 4, enterpriseHours: 1 });
    expect(csatFloor()).toBeCloseTo(0.84);
  });
  it("follows the document when it changes, and a setting wins over the document", () => {
    usePolicyDocs((name) => (name === "sales_playbook.md" ? "Firms under 300 staff go to Nick or Leila; 300 and over to Owen or Grace." : readDoc(name)));
    expect(segmentCut()).toBe(300);
    setConfig({ rule_segment_cut: 150 });
    expect(segmentCut()).toBe(150);
  });
});

describe("owners from HR", () => {
  it("fills roles with the people who hold them today", async () => {
    const hub = await data();
    expect(holders(hub, "AR Specialist").map((h) => h.name)).toContain("Priya Nair");
    expect(ownerText(hub, "{AR Specialist} (escalations: {VP Finance})").text).toBe("Priya Nair, AR Specialist (escalations: Dana Ruiz, VP Finance)");
  });
  it("gives each item one person, the same every time, and the setting overrides it", async () => {
    const hub = await data();
    expect(actorFor(hub, "FIN-1", "{AR Specialist}", "INV-1")).toBe("Priya Nair");
    expect(actorFor(hub, "FIN-1", undefined, "INV-1")).toBeUndefined();
    setConfig({ process_owners: "FIN-1: Dana Ruiz" });
    expect(actorFor(hub, "FIN-1", "{AR Specialist}", "INV-1")).toBe("Dana Ruiz");
  });
});

describe("urgent only by rule", () => {
  const now = "2026-10-31 10:00";
  const it0 = { priority: "normal" as const, due: "", amount: null as number | null, lane: "", tags: [] as string[] };
  it("an SLA due within the hour, a sensitive ticket, or a large amount at risk due within a week", () => {
    expect(urgencyByRule({ ...it0, due: "2026-10-31 10:45" }, now)).toBe("urgent");
    expect(urgencyByRule({ ...it0, due: "2026-10-31 12:00" }, now)).toBe("normal");
    expect(urgencyByRule({ ...it0, lane: "sensitive" }, now)).toBe("urgent");
    expect(urgencyByRule({ ...it0, amount: 30000, due: "2026-11-04" }, now, true)).toBe("urgent");
    expect(urgencyByRule({ ...it0, amount: 30000, due: "2026-09-04" }, now, true)).toBe("urgent");
    expect(urgencyByRule({ ...it0, amount: 30000, due: "2026-12-15" }, now, true)).toBe("normal");
  });
  it("an amount that is not at risk, or has no date, is never urgent by itself", () => {
    expect(urgencyByRule({ ...it0, amount: 700000, due: "2026-10-31" }, now)).toBe("normal");
    expect(urgencyByRule({ ...it0, amount: 700000, due: "" }, now, true)).toBe("normal");
  });
  it("a process's own 'urgent' becomes high; thresholds are settings", () => {
    expect(urgencyByRule({ ...it0, priority: "urgent" }, now)).toBe("high");
    setConfig({ urgent_amount_usd: 1000 });
    expect(urgencyByRule({ ...it0, amount: 1500, due: "2026-11-02" }, now, true)).toBe("urgent");
  });
});

describe("board pack: change against last month and targets", () => {
  it("gives last month's value and the CSAT floor from the SLA policy", async () => {
    const k = await kpis();
    const by = (m: string) => k.metrics.find((x: any) => x.metric === m) as any;
    expect(typeof by("ARR").prev).toBe("number");
    expect(by("CSAT (3 months)").target).toBeCloseTo(0.84);
    expect(by("DSO (days)").better).toBe("lower");
    expect(by("ARR").better).toBe("higher");
  });
});
