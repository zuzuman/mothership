// Assistant: customer list, briefing and question endpoints (rules mode).
import { describe, expect, it } from "vitest";

const { app } = await import("../assistant/server.js");
const post = async (path: string, body: unknown) => { const r = await app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

describe("assistant", () => {
  it("lists every customer with health and money flags", async () => {
    const rows = await (await app.request("/customers/index")).json();
    expect(rows.length).toBeGreaterThan(300);
    const active = rows.filter((r: any) => r.status === "active");
    expect(active.every((r: any) => typeof r.health === "number")).toBe(true);
    expect(rows.some((r: any) => r.overdue > 0)).toBe(true);
  });
  it("briefing only returns ids it was given", async () => {
    const items = [{ id: "finance~FIN-1:INV-1", title: "A", priority: "urgent", reasons: ["late"] }, { id: "support~SUP-1:T-1", title: "B", priority: "low" }];
    const r = await post("/assist/briefing", { items });
    expect(r.status).toBe(200);
    expect(r.body.first.every((f: any) => items.some((i) => i.id === f.id))).toBe(true);
    expect(r.body.written_by).toMatch(/^rules/);
  });
  it("refuses an empty question about the data", async () => {
    expect((await post("/assist/ask-data", { question: "" })).status).toBe(400);
  });
  it("answers about a customer from its record", async () => {
    // Any active customer in the data room.
    const { data } = await import("../lib/data/hub.js");
    const c = (await data()).customers.find((x) => x.status === "active")!;
    const r = await post(`/assist/customer/${c.customer_id}`, { question: "Anything I should know?" });
    expect(r.status).toBe(200);
    expect(r.body.answer).toContain(c.name.split(/[ &,]/)[0]);
  });
  it("explains the health score in the customer header", async () => {
    const h = await (await app.request("/customers/C1372/header")).json();
    expect(h.health).toBe(h.health_detail.score);
    expect(h.health_detail.reasons.length).toBeGreaterThan(3);
    expect(h.health_detail.history.length).toBe(7);
    expect(h.health_detail.next_steps.length).toBeGreaterThan(3);
  });
  it("gives the customer answer the health score and says what was not sent", async () => {
    const r = await post("/assist/customer/C1372", { question: "Why is health low?" });
    expect(r.body.answer).toMatch(/Health \d+\/100 \(red\)/);
    expect(r.body.not_sent).toContain("raw system rows");
  });
  it("404s an unknown customer", async () => {
    expect((await post("/assist/customer/NOPE", { question: "?" })).status).toBe(404);
  });
});
