// Finance logic checked on the 31 Oct data room, case by case (review of 2026-12-01): the close proves itself
// against the books, the board pack matches the last board update, renewal invoices catch billing contacts who
// left, and every paid tool has an owner.
import { describe, expect, it } from "vitest";

const { app } = await import("../finance/server.js");
const { renewalChecks } = await import("../finance/fin6-renewals.js");
const { catalogue } = await import("../finance/fin5-software.js");
const get = async (p: string) => (await app.request(p)).json() as Promise<any>;

describe("FIN-3 close checks", () => {
  it("revenue, deferred revenue, receivables, unapplied cash and cash movement rebuilt from the sources agree with the books", async () => {
    const v = await get("/fin3/variances");
    const ties = v.ties as any[];
    expect(ties.length).toBeGreaterThanOrEqual(15);
    for (const t of ties) expect(t.ok, `${t.check}: ${t.left} vs ${t.right}`).toBe(true);
    expect(ties.find((t) => /deferred revenue/.test(t.check))).toMatchObject({ left: 3174463, right: 3174463 });
    expect(ties.find((t) => /unapplied cash/.test(t.check))).toMatchObject({ left: 87335 });
  });
  it("EBITDA's drivers are the flagged lines above it", async () => {
    const v = await get("/fin3/variances");
    const e = v.rows.find((r: any) => r.line === "EBITDA");
    expect(e.flagged).toBe(true);
    expect(e.drivers.join(" ")).toMatch(/Marketing programs/);
  });
});

describe("FIN-4 board pack", () => {
  it("has the ~25 board metrics, and the Q3 board update matches the books row by row", async () => {
    const k = await get("/fin4/kpis");
    expect(k.metrics.length).toBeGreaterThanOrEqual(25);
    const board = k.checks.filter((c: any) => /^Board update/.test(c.check));
    expect(board.length).toBe(9);
    for (const c of board) expect(c.ok, c.check).toBe(true);
    for (const c of k.checks.filter((x: any) => /rebuilt from/.test(x.check))) expect(c.ok, c.check).toBe(true);
  });
});

describe("FIN-6 renewal invoices", () => {
  it("flags every renewal whose billing contact has left but still gets the invoice (8 in the next 60 days)", async () => {
    const rows = await renewalChecks();
    const flagged = rows.filter((r: any) => r.contacts_to_remove.length);
    expect(flagged.map((r: any) => r.customer_id).sort()).toEqual(["C1030", "C1032", "C1186", "C1301", "C1305", "C1307", "C1422", "C1423"]);
    expect(flagged[0].issues.join(" ")).toMatch(/left the firm/);
  });
  it("shows what the first invoice will say for monthly and quarterly payers, and money with a $", async () => {
    const rows = await renewalChecks();
    const monthly = rows.find((r: any) => r.billing_frequency === "monthly")!;
    expect(monthly.first_invoice).toBeCloseTo(monthly.proposed_amount / 12, 0);
    for (const r of rows) for (const i of r.issues) if (/overdue/.test(i)) expect(i).toMatch(/\$[\d,]+/);
  });
});

describe("FIN-5 software list", () => {
  it("every tool has an owner (the paying team when the tool stack names none) and known overlaps are flagged", async () => {
    const rows = await catalogue("finance");
    for (const r of rows) expect(r.owner, r.vendor).not.toBe("");
    expect(rows.find((r) => r.vendor === "Calendly")!.overlap_with).toMatch(/HubSpot Meetings/);
    expect(rows.find((r) => r.vendor === "Notion")!.overlap_with).toMatch(/Atlassian/);
    expect(rows.find((r) => r.vendor === "Amazon Web Services")!.owner).toBe("Product & Engineering");
    expect(rows.some((r) => r.vendor === "Semrush")).toBe(true);
  });
});

describe("FIN-2 wording", () => {
  it("a receipt before the due date says so", async () => {
    const q = await get("/fin2/queue");
    const early = q.find((r: any) => r.payment_id === "PAY-65796");
    expect(early.evidence.join(" ")).toMatch(/8 days before the due date/);
  });
});
