// Marketing logic on the data room: channel wins counted the way the web funnel counts them, nurture sequences
// that exist, revive only firms that came back and got no reply, battlecards fed by what changed.
import { describe, expect, it } from "vitest";
import { data } from "../lib/data/hub.js";

const { app } = await import("../marketing/server.js");
const get = async (p: string) => (await app.request(p)).json() as Promise<any>;

describe("MKT-2 channels", () => {
  it("wins and ARR by close date match the web funnel over the same 12 months; no spend means no cost, not $0", async () => {
    const hub = await data();
    const rows = await get("/mkt2/channels");
    const funnel = hub.web_funnel.filter((w) => w.month > "2025-10" && w.month <= "2026-10");
    for (const r of rows) {
      const f = funnel.filter((w) => w.channel === r.channel);
      if (!f.length) continue;
      expect(r.won, r.channel).toBe(f.reduce((s, w) => s + (w.customers_won ?? 0), 0));
    }
    const paidSocial = rows.find((r: any) => r.channel === "Paid social");
    expect(paidSocial).toMatchObject({ won: 1, won_arr: 7896, cost_per_win: 123093 });
    expect(rows.find((r: any) => r.channel === "Direct").cost_per_win).toBeNull();
  });
});

describe("MKT-4 nurture", () => {
  it("uses the three sequences that exist (General, Law firms, Agencies)", async () => {
    const s = await get("/mkt4/summary");
    expect(s.general).toBeGreaterThan(0);
    expect(s.law).toBeGreaterThan(0);
    expect(s.agencies).toBeGreaterThan(0);
  });
  it("revives firms whose new demo request was closed as a duplicate in the last year", async () => {
    const rows = (await get("/mkt4/leads?revive=1")) as any[];
    expect(rows.length).toBeGreaterThan(10);
    for (const r of rows) expect(r.revive_signal).toMatch(/closed as a duplicate|newer sign-up/);
  });
});

describe("MKT-5 battlecards", () => {
  it("lists reviews that say a competitor changed since the card was written", async () => {
    const rows = (await get("/mkt5/competitors")) as any[];
    const tally = rows.find((r) => r.product === "Tallyfirm");
    expect(tally.changed_since_card.join(" ")).toMatch(/free tier/);
    expect(tally.praised_for).not.toMatch(/^[a-z]+, [a-z]+/); // review headlines, not keyword soup
  });
});
