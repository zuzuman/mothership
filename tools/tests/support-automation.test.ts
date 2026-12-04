// SUP-1 triage v2 and AI triage, SLA watch, out-of-hours acknowledgements; SUP-2 policy for automatic answers;
// SUP-5 replies to the customer only. All on the real data room; AI through a fake Anthropic.
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAiCache } from "../lib/llm.js";

const { app } = await import("../support/server.js");
const { ruleCategoryV2, routeGroup } = await import("../support/triage.js");
const { blockers } = await import("../support/automation.js");
const get = async (p: string) => (await app.request(p)).json() as Promise<any>;
const post = async (p: string, body: unknown = {}) => { const r = await app.request(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
afterEach(() => { vi.unstubAllGlobals(); process.env.ANTHROPIC_API_KEY = ""; process.env.AI_PROVIDER = "none"; clearAiCache(); });

describe("SUP-1 triage v2", () => {
  it("reads defects the way agents do: far more bugs reach the technical specialist than with rules v1", async () => {
    const a = await get("/sup1/accuracy");
    expect(a.rules_v2.same_person).toBeGreaterThan(0.68);
    expect(a.rules_v2.same_person).toBeGreaterThan(a.rules_v1.same_person + 0.05);
    expect(a.rules_v2.category_agrees).toBeGreaterThan(a.rules_v1.category_agrees + 0.1);
    const [v2] = String(a.rules_v2.bugs_to_technical).split(" of ").map(Number);
    const [v1] = String(a.rules_v1.bugs_to_technical).split(" of ").map(Number);
    expect(v2).toBeGreaterThan(70);
    expect(v1).toBeLessThan(20);
  });
  it("classifies the wording customers use", () => {
    expect(ruleCategoryV2({ subject: "Help", description: "When I edit someone's hourly rate it says saved, but reopening the profile shows the old rate." }).category).toBe("bug");
    expect(ruleCategoryV2({ subject: "?", description: "How do I exclude a whole client group from reminders?" }).category).toBe("how_to");
    expect(ruleCategoryV2({ subject: "x", description: "We were charged twice for the same seats, please refund the duplicate charge." }).category).toBe("billing");
    expect(ruleCategoryV2({ subject: "x", description: "Please update the company name on our account to Northbeam Advisory." }).category).toBe("account");
    expect(routeGroup("outage")).toBe("technical");
  });
  it("routes by the AI category once AI has read the ticket", async () => {
    process.env.AI_TICKETS = "on"; // legal has approved the data processing agreement
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    delete process.env.AI_PROVIDER;
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: any) => {
      const items = JSON.parse(JSON.parse(init.body).messages[0].content);
      const results = items.map((t: any) => ({ id: t.id, category: "bug", priority: "high", sensitive: false, confidence: 0.92, reason: "defect" }));
      return new Response(JSON.stringify({ model: "claude-haiku-5-5", content: [{ type: "text", text: JSON.stringify({ results }) }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
    }));
    const r = await post("/sup1/ai-triage?limit=5");
    expect(r.body.classified).toBe(5);
    const q = (await get("/sup1/queue")) as any[];
    const ai = q.filter((t) => t.category_source === "AI");
    expect(ai.length).toBe(5);
    expect(ai.every((t) => t.category === "bug" && /technical|Dev|Malhotra/i.test(t.route_to) || t.sensitive)).toBe(true);
    delete process.env.AI_TICKETS;
  });
});

describe("SUP-1 automation", () => {
  it("warns before first-response deadlines (dry run: notifications in the outbox)", async () => {
    const r = await post("/sup1/sla-check");
    expect(r.status).toBe(200);
    expect(r.body.checked).toBeGreaterThanOrEqual(0);
    const again = await post("/sup1/sla-check");
    expect(again.body.warned + again.body.breached).toBe(0); // once per ticket
  });
  it("drafts an out-of-hours acknowledgement with the answer time", async () => {
    const list = (await get("/sup1/after-hours")) as any[];
    for (const t of list) {
      expect(t.after_hours).toBe(true);
      expect(t.ack.body).toMatch(/8am to 6pm Central/);
      expect(t.ack.body).toContain(t.respond_by.slice(0, 16));
    }
  });
});

describe("SUP-2 automatic answers", () => {
  it("only lets policy-allowed tickets go without an agent", () => {
    const base: any = { category: "how_to", plan: "Growth", sensitive: false, needs_review: false, subject: "Reports", description: "How do I schedule a report?", actual_response_h: null };
    expect(blockers(base)).toEqual([]);
    expect(blockers({ ...base, plan: "Enterprise" }).join()).toMatch(/Enterprise/);
    expect(blockers({ ...base, needs_review: true }).join()).toMatch(/money or data loss/);
    expect(blockers({ ...base, category: "bug" }).join()).toMatch(/not a how-to/);
  });
  it("estimates how many answers a month the policy allows, and is off until switched on", async () => {
    const p = await get("/sup2/auto/preview");
    expect(p.per_month).toBeGreaterThan(10);
    expect(p.mode).toBe("approve");
    expect((await post("/sup2/auto/run")).body.sent).toBe(0);
  });
});

describe("replies leave through the right channel", () => {
  it("an approved ticket reply is emailed to the requester (dry run), and logged", async () => {
    const items = (await get("/work/items?kind=ticket")) as any[];
    const i = items.find((x) => x.actions.some((a: any) => a.id === "approve"))!;
    const r = await post(`/work/items/${encodeURIComponent(i.id)}/decide`, { action: "approve", draft: { to: i.draft?.to || "someone@client.example", subject: "Re: your question", body: "Hi,\n\nHere is how to do it.\n\nLedgerline Support" } });
    expect(r.status).toBe(200);
    const log = (await get("/actions/log?process=SUP-1")) as any[];
    expect(log.some((l) => l.channel === "email" && l.status === "dry-run" && l.mode === "approved")).toBe(true);
  });
  it("a low-score follow-up goes to the customer without the note meant for the account manager", async () => {
    const items = (await get("/work/items?kind=unhappy")) as any[];
    const i = items[0];
    const ai = await post(`/work/items/${encodeURIComponent(i.id)}/ai/followup`);
    expect(ai.body.draft.body).not.toMatch(/Note for the account manager/);
    expect(ai.body.draft.to).toMatch(/@/);
  });
});

describe("tickets the help centre already answers, and the explanation", () => {
  it("files a request for something the product has as a how-to, and leaves an answered ticket with whoever answered", async () => {
    const q = ((await get("/sup1/queue")) as any[]).find((r) => r.ticket_id === "T880819"); // "Feature request: dark mode"
    expect(q).toMatchObject({ category: "how_to", category_source: "help centre", route_to: "Ethan Finch", answered: true, status: "pending" });
    expect(q.covered_by).toMatchObject({ article_id: "A7115", title: "Dark mode" });
    const item = ((await get("/work/items?kind=ticket")) as any[]).find((i) => i.key === "T880819");
    expect(item).toMatchObject({ priority: "low", due: "", lane: "other" }); // answered: not late, nothing due
    expect(item.reasons[0]).toMatch(/Ethan Finch replied on 2026-10-02 12:42 .*waiting for the customer/);
  });
  it("explains from the evidence: today, what was already done, the help articles; corrections first", async () => {
    process.env.AI_TICKETS = "on"; // legal has approved the data processing agreement
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    delete process.env.AI_PROVIDER;
    let input: any = null;
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: any) => {
      input = JSON.parse(JSON.parse(init.body).messages[0].content);
      const out = { correction: "Dark mode exists (A7115): this is a how-to question, not a feature request.", what: "A customer asks for dark mode, which Ledgerline already has.", why_now: "Nothing is due: Ethan replied on 2 October; no answer from the customer for 29 days.", next_steps: ["Answered in Zendesk: solve it if Ethan's reply gave the steps from A7115"], watch_out: [] };
      return new Response(JSON.stringify({ model: "claude-haiku-5-5", content: [{ type: "text", text: JSON.stringify(out) }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
    }));
    const item = ((await get("/work/items?kind=ticket")) as any[]).find((i) => i.key === "T880819");
    const r = await post(`/work/items/${encodeURIComponent(item.id)}/ai/explain`);
    expect(input.today).toBe("2026-10-31");
    expect(input.evidence.help_articles[0]).toMatchObject({ id: "A7115", title: "Dark mode" });
    expect(input.evidence.ticket).toMatchObject({ waiting_for_customer: true, first_reply_at: "2026-10-02 12:42", days_since_first_reply: 29 });
    expect(r.body.blocks[0]).toEqual({ title: "Correction", text: expect.stringMatching(/how-to/) });
    expect(r.body.ai).toBe(true);
    delete process.env.AI_TICKETS;
  });
  it("uses rules only when ticket text may not go to AI, and still corrects the category", async () => {
    process.env.AI_TICKETS = "off";
    const item = ((await get("/work/items?kind=ticket")) as any[]).find((i) => i.key === "T880819");
    const r = await post(`/work/items/${encodeURIComponent(item.id)}/ai/explain`);
    delete process.env.AI_TICKETS;
    expect(r.body.by).toMatch(/rules/);
    expect(r.body.blocks.map((b: any) => b.title)).toEqual(["Correction", "What this is", "Why now", "Next steps"]);
    expect(r.body.blocks[2].text).toMatch(/^Nothing is due/);
    expect(r.body.blocks[3].lines[0]).toMatch(/A7115 "Dark mode"/);
  });
});
