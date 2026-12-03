// SAL-1 notifications, after-hours replies and HubSpot write-back; SAL-2 prospects, sequences and follow-ups;
// SAL-5 hygiene, Monday nudges and the forecast commit. Dry run: everything lands in the outbox and the action log.
import { describe, expect, it } from "vitest";
import { getRecord, putRecord } from "../lib/store.js";

const { app } = await import("../sales/server.js");
const { fit } = await import("../sales/sal2-prospecting.js");
const { nextStep } = await import("../sales/sal5-hygiene.js");
const get = async (p: string) => (await app.request(p)).json() as Promise<any>;
const post = async (p: string, body: unknown = {}) => { const r = await app.request(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };

describe("SAL-1 automation", () => {
  it("plans what happens to each new lead and tells the right person once", async () => {
    const plan = (await get("/sal1/new")) as any[];
    expect(plan.length).toBeGreaterThan(5);
    const customer = plan.find((l) => l.class === "existing customer");
    expect(customer.action).toMatch(/account manager; no sales email/);
    const first = await post("/sal1/process-new");
    expect(first.body.notified).toBeGreaterThan(0);
    expect(first.body.written).toBe(plan.length);
    const again = await post("/sal1/process-new");
    expect(again.body.notified).toBe(0); // once per lead
    const log = (await get("/actions/log?process=SAL-1")) as any[];
    expect(log.some((l) => l.channel === "hubspot" && l.status === "dry-run")).toBe(true);
  });
  it("drafts the SDR's own template with the AE's booking link", async () => {
    const lead = ((await get("/sal1/leads")) as any[]).find((l) => l.class === "prospect" && l.rule_reply);
    expect(lead.rule_reply.body).toMatch(/ledgerline\.io\/book-a-demo|https?:\/\//);
    expect(lead.rule_reply.body).not.toMatch(/\{\{/);
  });
});

describe("SAL-2 prospecting", () => {
  it("scores fit like the ICP and the won deals", () => {
    expect(fit({ industry: "Law Practice", employees: 40, title: "Managing Partner", country: "United States" }).icp).toBeGreaterThanOrEqual(90);
    expect(fit({ industry: "Retail", employees: 900, title: "Buyer", country: "Germany" }).icp).toBeLessThan(40);
  });
  it("imports a list, skips firms we know, and runs a 3-email sequence after one approval", async () => {
    const hub = (await import("../lib/data/hub.js"));
    const customer = (await hub.data()).customers[0];
    const csv = `Company,Website,Name,Title,Email,Industry,Employees,Country\nNorthwind Advisory,northwind-adv.example,Lena Fox,Finance Director,lena@northwind-adv.example,Management Consulting,35,Canada\n${customer.name},${customer.domain},X Y,COO,x@${customer.domain},Law,30,United States\n`;
    const imp = await post("/sal2/prospects/import", { csv });
    expect(imp.body.added).toBe(1);
    expect(imp.body.skipped_known_or_empty).toBe(1);
    const p = ((await get("/sal2/prospects?status=new")) as any[]).find((x) => x.company === "Northwind Advisory");
    const seq = await post(`/sal2/prospects/${encodeURIComponent(p.id)}/sequence`);
    expect(seq.body.sequence).toHaveLength(3);
    expect(seq.body.sequence.map((s: any) => s.day)).toEqual([0, 3, 8]);
    for (const s of seq.body.sequence) expect(s.body).not.toMatch(/\$\d/); // no prices (playbook)
    const item = ((await get("/work/items?kind=prospect")) as any[]).find((i) => i.key === p.id);
    const ok = await post(`/work/items/${encodeURIComponent(item.id)}/decide`, { action: "approve" });
    expect(ok.status).toBe(200);
    const rec = await getRecord<any>("sales", "prospect", p.id);
    expect(rec.status).toBe("sequenced");
    expect(rec.sequence[0].status).toBe("dry-run");
    // Make email 2 due today: the follow-up job sends it.
    rec.sequence[1].send_on = new Date().toISOString().slice(0, 10);
    await putRecord("sales", "prospect", p.id, rec);
    expect((await post("/sal2/follow-ups/run")).body.sent).toBe(1);
    // A reply stops the rest.
    await post(`/sal2/prospects/${encodeURIComponent(p.id)}/replied`);
    const done = await getRecord<any>("sales", "prospect", p.id);
    expect(done.status).toBe("replied");
    expect(done.sequence[2].status).toBe("skipped");
  });
});

describe("SAL-5 hygiene and commit", () => {
  it("finds the next step in call notes and flags deals with nothing logged", async () => {
    expect(nextStep([{ note_id: "1", opportunity_id: "x", date: "2026-09-06", type: "call", author: "a", text: "Demo went well. Next: sandbox access, proposal in 2 wks." }])?.text).toMatch(/^sandbox access/);
    const s = await get("/sal5/summary");
    expect(s.needs_update).toBeGreaterThan(0);
    const d = (await get("/sal5/deals?flagged=1")) as any[];
    expect(d.some((x) => x.flags.some((f: string) => /no notes or calls logged/.test(f)))).toBe(true);
  });
  it("records the committed forecast next to the weighted one, and refuses bad periods", async () => {
    expect((await post("/sal5/commit", { period: "November", amount: 1 })).status).toBe(400);
    const r = await post("/sal5/commit", { period: "2026-Q4", amount: 250000 });
    expect(r.status).toBe(201);
    expect(r.body.weighted_then).toBeGreaterThan(0);
    expect(((await get("/sal5/commits")) as any[])[0].period).toBe("2026-Q4");
  });
  it("tells each rep about their deals once a week, with a HubSpot task per deal", async () => {
    const r = await post("/sal5/nudge");
    expect(r.body.people).toBeGreaterThan(0);
    expect(r.body.tasks).toBeGreaterThan(0);
    expect((await post("/sal5/nudge")).body.people).toBe(0);
  });
});
