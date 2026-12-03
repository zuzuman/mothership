// Coverage measured from what ran (lib/coverage.ts), the automatic CS alerts (customer-success/alerts.ts) and the
// automatic first drafts (marketing/mkt1-writer.ts).
import { afterEach, describe, expect, it } from "vitest";
import { expansionAlerts, redAlerts } from "../customer-success/alerts.js";
import { measure } from "../lib/coverage.js";
import { aiProviders } from "../lib/llm.js";
import { setConfig } from "../lib/platform.js";
import { CATALOG } from "../lib/views/catalog.js";
import { autoDrafts } from "../marketing/mkt1-writer.js";

afterEach(() => setConfig({ cs3_red_alerts: "", cs5_expansion_alerts: "", mkt1_auto_drafts: "" }));

describe("coverage measured from what ran", () => {
  it("reports every catalog step with what was built and what happened", async () => {
    const c = await measure("FIN-1", { tool: "finance", itemsNow: 12 });
    expect(c.steps).toHaveLength(CATALOG["FIN-1"].steps!.length);
    expect(Object.values(c.counts).reduce((a, b) => a + b, 0)).toBe(c.steps.length);
    // Placeholder files are not a live feed, and the logic found work today.
    expect(c.steps.filter((s) => s.kind === "data").every((s) => s.measured === "gap" && /placeholder/.test(s.evidence))).toBe(true);
    expect(c.steps.some((s) => s.kind === "engine" && s.measured === "auto" && /12 items found now/.test(s.evidence))).toBe(true);
  });
  it("a process whose logic found nothing and ran nothing shows gaps, not the design", async () => {
    const c = await measure("FIN-1", { tool: "finance", itemsNow: 0, days: 1 });
    expect(c.steps.filter((s) => s.kind === "engine").every((s) => s.measured === "gap")).toBe(true);
  });
});

describe("automatic alerts", () => {
  it("can be switched off", async () => {
    setConfig({ cs3_red_alerts: "off", cs5_expansion_alerts: "off" });
    expect(await redAlerts()).toMatchObject({ sent: 0, note: expect.stringMatching(/switched off/) });
    expect(await expansionAlerts(async () => [{ customer_id: "C1", customer_name: "X", owner: "Nobody", signals: [] }])).toMatchObject({ sent: 0 });
  });
  it("sends each expansion alert once per renewal term", async () => {
    const acct = [{ customer_id: "C-TEST-1", customer_name: "Test Firm", owner: "Nadia Sinclair", renewal_date: "2027-01-01", signals: ["at 100% of seats"], estimated_expansion_arr: 1200 }];
    const first = await expansionAlerts(async () => acct);
    const second = await expansionAlerts(async () => acct);
    expect(first.sent).toBe(1);
    expect(second.sent).toBe(0);
    // A new renewal term is a new alert.
    expect((await expansionAlerts(async () => [{ ...acct[0], renewal_date: "2028-01-01" }])).sent).toBe(1);
  });
});

describe("automatic first drafts", () => {
  it("waits for an AI model, and can be switched off", async () => {
    setConfig({ mkt1_auto_drafts: "off" });
    expect(await autoDrafts(async () => [])).toMatchObject({ written: 0, note: expect.stringMatching(/switched off/) });
    setConfig({ mkt1_auto_drafts: "on" });
    if (!aiProviders().length) expect(await autoDrafts(async () => [{ topic_id: "T-1", topic: "Exports", gap: true }])).toMatchObject({ written: 0, note: expect.stringMatching(/no AI model/) });
  });
});
