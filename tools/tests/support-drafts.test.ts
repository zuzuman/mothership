// SUP-2 for a person: every open ticket can get a reply drafted, a sensitive one included (a short, careful reply the
// Head of Support checks). The automatic path still refuses sensitive tickets. No AI provider: the rules version.
import { afterEach, describe, expect, it } from "vitest";
import { clearAiCache } from "../lib/llm.js";

process.env.AI_PROVIDER = "none";
const { app, draftAnswer } = await import("../support/server.js");
const json = async (p: string, init?: RequestInit) => (await app.request(p, init)).json() as Promise<any>;
const tickets = async () => ((await json("/work/items")) as any[]).filter((i) => i.kind === "ticket");
afterEach(() => clearAiCache());

describe("ticket replies", () => {
  it("every open ticket offers one draft writer, and the reply is already addressed", async () => {
    const items = await tickets();
    expect(items.length).toBeGreaterThan(0);
    for (const i of items) {
      expect(i.ai.filter((a: any) => a.drafts).map((a: any) => a.id), i.id).toEqual(["answer"]);
      expect(i.ai.find((a: any) => a.id === "triage")?.drafts, i.id).toBe(false);
      expect(i.draft?.to, i.id).toContain("@");
      expect(i.draft?.subject, i.id).toMatch(/^Re: /);
      expect(i.draft?.body).toBe("");
    }
  });

  it("writes a reply from the reader, never a refusal in the text", async () => {
    const [first] = await tickets();
    const r = await json(`/work/items/${encodeURIComponent(first.id)}/ai/answer`, { method: "POST" });
    expect(r.draft?.body.length, JSON.stringify(r).slice(0, 300)).toBeGreaterThan(20);
    expect(r.draft?.body).not.toMatch(/\[No draft\]|Sources:/);
    expect(r.draft?.to).toContain("@");
  });

  it("drafts a careful reply to a ticket the triage flagged sensitive, for the Head of Support to check", async () => {
    const [first] = await tickets();
    const r = await json(`/sup2/draft/${encodeURIComponent(first.key)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sensitive: true }) });
    expect(r.can_answer).toBe(false);
    expect(r.reply).toMatch(/Head of Support/);
    expect(r.needs_human_because).toMatch(/Head of Support checks this reply/);
  });

  it("keeps refusing sensitive tickets on the automatic path", async () => {
    const rows = (await json("/sup1/queue?view=all")) as any[];
    const s = rows.find((r) => r.sensitive);
    expect(s).toBeTruthy();
    const auto = await draftAnswer(s.ticket_id);
    expect(auto?.can_answer).toBe(false);
    expect(auto?.reply).toBe("");
    const person = await draftAnswer(s.ticket_id, undefined, { forPerson: true });
    expect(person?.can_answer).toBe(false);
    expect(person?.reply.length).toBeGreaterThan(20);
  });
});
