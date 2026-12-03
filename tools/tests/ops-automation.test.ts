// OPS-1: the Monday digest (by itself, or approved on Today); OPS-2: confirmed fixes written back by the rules of record.
// Dry run: everything lands in the outbox and the action log.
import { describe, expect, it } from "vitest";
import { putRecord } from "../lib/store.js";

const { app } = await import("../operations/server.js");
const ops = await import("../operations/ops-automation.js");
const get = async (p: string) => (await app.request(p)).json() as Promise<any>;
const post = async (p: string, body: unknown = {}) => { const r = await app.request(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };

describe("OPS-1 Monday digest", () => {
  it("goes to the head of each team and the CEO, with the week's numbers and a link", async () => {
    const m = await get("/ops1/message");
    expect(m.subject).toMatch(/^Monday digest, week to 2026-10-31/);
    expect(m.body).toMatch(/The week in numbers \(2026-10-2\d to 2026-10-31\)/);
    expect(m.body).toMatch(/\/production\/insights\.html/);
    expect(m.body).toMatch(/\$[\d,]{5,}/); // money as money
    expect(m.to.length).toBeGreaterThanOrEqual(5);
    expect(m.to.every((p: any) => /@ledgerline\.com$/.test(p.email))).toBe(true);
  });
  it("sends itself once a week", async () => {
    const deps = { digest: async () => (await get("/ops1/digest")), write: async () => ({ headline: "Quiet week", what_happened: ["a"], why: ["b"], watch: ["c"] }) };
    const first = await ops.mondayDigest(deps);
    expect((first as any).sent[0].status).toBe("dry-run");
    expect((await ops.mondayDigest(deps)).note).toBe("already done this week");
    const log = (await get("/actions/log?process=OPS-1")) as any[];
    expect(log.filter((l) => l.channel === "email" && l.mode === "auto")).toHaveLength(1);
  });
  it("waits on Today when it needs a look first", async () => {
    await putRecord("operations", "digest-pending", "2026-11-07", { week: "2026-11-07", at: new Date().toISOString() });
    const item = ((await get("/work/items?kind=digest")) as any[])[0];
    expect(item.draft.subject).toMatch(/Monday digest/);
    expect((await post(`/work/items/${encodeURIComponent(item.id)}/decide`, { action: "approve", draft: { body: `${item.draft.body}\n\nP.S. edited` } })).status).toBe(200);
    const log = (await get("/actions/log?process=OPS-1")) as any[];
    expect(log.some((l) => l.channel === "email" && l.mode === "approved")).toBe(true);
    expect(await get("/ops1/pending")).toEqual([]);
  });
});

describe("OPS-2 fixes written back", () => {
  it("plans each fix by the rules of record", async () => {
    const issues = (await get("/ops2/issues")) as any[];
    const bank = issues.find((i) => i.kind === "name variants" && i.items.some((v: string) => /\(Bank\)$/.test(v)));
    expect(bank.plan.writes.some((w: any) => w.system === "app" && w.action === "save alias")).toBe(true);
    const left = issues.find((i) => i.kind === "billing contact left" && i.plan.writes.length);
    expect(left.plan.writes.map((w: any) => w.system)).toEqual(expect.arrayContaining(["quickbooks", "stripe", "hubspot"]));
    expect(left.plan.rule).toMatch(/HubSpot's billing contact is right/);
  });
  it("writes a confirmed fix to QuickBooks, Stripe and HubSpot, and keeps bank names as aliases", async () => {
    const issues = (await get("/ops2/issues")) as any[];
    const left = issues.find((i) => i.kind === "billing contact left" && i.plan.writes.length);
    const item = ((await get("/work/items?kind=record-fix")) as any[]).find((i) => i.key === left.key);
    expect(item.actions.map((a: any) => a.id)).toContain("fix");
    expect((await post(`/work/items/${encodeURIComponent(item.id)}/decide`, { action: "fix" })).status).toBe(200);
    const log = (await get("/actions/log?process=OPS-2")) as any[];
    for (const ch of ["quickbooks", "stripe", "hubspot"]) expect(log.some((l) => l.channel === ch && l.status === "dry-run" && l.ref === left.key)).toBe(true);
    const bank = issues.find((i) => i.kind === "name variants" && i.items.some((v: string) => /\(Bank\)$/.test(v)));
    expect((await post(`/ops2/fix/${encodeURIComponent(bank.key)}`)).status).toBe(200);
    const aliases = (await get("/ops2/aliases")) as any[];
    expect(aliases.some((a) => a.customer_id === bank.customer_id)).toBe(true);
  });
});
