// FIN-3 journals and close checklist; FIN-5 unlisted software and card statements; FIN-7 bottom-up forecast.
import { describe, expect, it } from "vitest";

const { app } = await import("../finance/server.js");
const get = async (p: string) => (await app.request(p)).json() as Promise<any>;
const post = async (p: string, body: unknown = {}) => { const r = await app.request(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };

describe("FIN-3 close", () => {
  it("proposes the revenue release from the billing schedule, balanced, and only the accruals that are missing", async () => {
    const c = await get("/fin3/close");
    expect(c.month).toBe("2026-10");
    const revrec = c.journals.find((j: any) => j.kind === "Revenue recognition");
    const dr = revrec.lines.reduce((s: number, l: any) => s + (l.debit ?? 0), 0), cr = revrec.lines.reduce((s: number, l: any) => s + (l.credit ?? 0), 0);
    expect(dr).toBeCloseTo(cr, 2);
    const pnl = (await get("/fin3/variances")).rows.find((r: any) => r.line === "Subscription revenue").amount;
    expect(revrec.total).toBeCloseTo(pnl, 0);
    // Every recurring vendor billed in October and commissions are booked at 8%: nothing to accrue.
    expect(c.commission.rate).toBeCloseTo(0.08, 3);
    expect(c.journals.some((j: any) => j.kind === "Commission accrual")).toBe(false);
    expect(c.checklist.length).toBe(8);
  });
  it("posts an approved journal (dry run: the QuickBooks import file) and ticks the checklist", async () => {
    const item = ((await get("/work/items?kind=journal")) as any[])[0];
    const r = await post(`/work/items/${encodeURIComponent(item.id)}/decide`, { action: "approve" });
    expect(r.status).toBe(200);
    const log = (await get("/actions/log?process=FIN-3")) as any[];
    expect(log.some((l) => l.channel === "quickbooks" && l.status === "dry-run" && l.summary === "journal entry")).toBe(true);
    const c = await get("/fin3/close");
    expect(c.checklist.find((s: any) => /Revenue recognised/.test(s.step)).state).toBe("done");
  });
});

describe("FIN-5 software nobody listed", () => {
  it("finds tools paid for but missing from the tool list, and software bought on cards", async () => {
    const u = await get("/fin5/unlisted");
    const vendors = u.rows.filter((r: any) => r.kind === "paid, not on the list").map((r: any) => r.vendor);
    expect(vendors).toEqual(expect.arrayContaining(["Figma", "1Password", "Calendly", "Semrush"]));
    expect(vendors).not.toContain("Slack");
    const csv = "Date,Merchant,Amount,Cardholder\n2026-09-03,MIRO.COM,96.00,Tom Okafor\n2026-10-03,MIRO.COM,96.00,Tom Okafor\n2026-10-12,Delta Air Lines,512.40,Renata Kowalczyk\n";
    expect((await post("/fin5/cards/import", { csv, source: "amex" })).body.added).toBe(3);
    const after = await get("/fin5/unlisted");
    const card = after.rows.filter((r: any) => r.kind === "bought on a card");
    expect(card.map((r: any) => r.vendor)).toEqual(["MIRO.COM"]);
    expect(card[0].annual_cost).toBeCloseTo(1152, 0);
  });
  it("uses the contract renewal date when finance enters one", async () => {
    const r = await app.request("/fin5/software/HubSpot", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ renews_on: "2026-11-20", notice_days: 30, seats: 12 }) });
    expect(r.status).toBe(200);
    const hs = ((await get("/software/catalogue")) as any[]).find((x) => x.vendor === "HubSpot");
    expect(hs.next_renewal).toBe("2026-11-20");
    expect(hs.notice_by).toBe("2026-10-21");
    expect(hs.renewal_in_days).toBe(20);
    expect(hs.monthly_per_seat).toBeGreaterThan(0);
  });
});

describe("FIN-7 bottom-up forecast", () => {
  it("keeps each renewal at its health band's rate and beats the average-rates method on the backtest", async () => {
    const b = await get("/fin7/bottom-up");
    expect(b.rows).toHaveLength(12);
    expect(b.calibration.by_band.red.renewal_rate).toBeLessThan(b.calibration.by_band.green.renewal_rate);
    expect(b.backtest.mape).toBeLessThan(b.backtest.top_down_mape);
    const risk = (await get("/fin7/at-risk")) as any[];
    expect(risk.length).toBeGreaterThan(0);
    expect(risk[0].expected_loss).toBeGreaterThanOrEqual(risk.at(-1).expected_loss);
  }, 60000);
});
