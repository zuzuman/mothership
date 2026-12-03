// Deciding on work items: notes, fact checks before approval, undo, bulk, and
// hooks that update an engine's own record.
import { describe, expect, it } from "vitest";

const { app } = await import("../finance/server.js");
const req = async (path: string, body?: unknown) => {
  const r = await app.request(path, body === undefined ? undefined : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const items = async () => (await req("/work/items")).body as any[];

describe("decisions", () => {
  it("asks for a reason on hold and reject", async () => {
    const i = (await items()).find((x) => x.actions.some((a: any) => a.id === "hold"))!;
    expect((await req(`/work/items/${encodeURIComponent(i.id)}/decide`, { action: "hold" })).status).toBe(400);
    expect((await req(`/work/items/${encodeURIComponent(i.id)}/decide`, { action: "hold", note: "waiting for the customer" })).status).toBe(200);
    const after = (await req(`/work/items/${encodeURIComponent(i.id)}`)).body;
    expect(after.open).toBe(false);
    expect(after.decision.status).toBe("held");
    await req(`/work/items/${encodeURIComponent(i.id)}/decide`, { action: "undo" });
    expect((await req(`/work/items/${encodeURIComponent(i.id)}`)).body.open).toBe(true);
  });

  it("blocks approving a reminder that lost the invoice number, unless overridden", async () => {
    const i = (await items()).find((x) => x.kind === "collection" && x.lane === "person" && x.draft)!;
    const bad = await req(`/work/items/${encodeURIComponent(i.id)}/decide`, { action: "approve", draft: { subject: "Hello", body: "Please pay us." } });
    expect(bad.status).toBe(409);
    expect(bad.body.checks.some((c: any) => !c.ok)).toBe(true);
    const forced = await req(`/work/items/${encodeURIComponent(i.id)}/decide`, { action: "approve", override: true, draft: { subject: "Hello", body: "Please pay us." } });
    expect(forced.status).toBe(200);
    const after = (await req(`/work/items/${encodeURIComponent(i.id)}`)).body;
    expect(after.draft.body).toBe("Please pay us.");
    expect(after.draft.by).toMatch(/edited by/);
  });

  it("refuses a threat unless a lead signs it off", async () => {
    const i = (await items()).find((x) => x.kind === "collection" && x.lane === "person" && x.draft)!;
    const threat = { subject: i.draft.subject, body: `${i.draft.body}\n\nIf we are not paid we will suspend your account.` };
    const r = await req(`/work/items/${encodeURIComponent(i.id)}/decide`, { action: "approve", draft: threat });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/policy/);
  });

  it("sends the routine reminders as one batch, to the outbox", async () => {
    const b = (await items()).find((x) => x.kind === "collection-batch")!;
    expect(b.facts.find((f: any) => f.label === "Emails").value).toBeGreaterThan(20);
    const r = await req(`/work/items/${encodeURIComponent(b.id)}/decide`, { action: "approve" });
    expect(r.status).toBe(200);
    expect((await items()).some((x) => x.kind === "collection-batch")).toBe(false);
    const files = (await (await app.request(`/fin1/outbox`)).json()) as any[];
    expect(files.some((f) => f.file.startsWith("heads-up-"))).toBe(true);
  });

  it("refuses unknown actions", async () => {
    const i = (await items())[0];
    expect((await req(`/work/items/${encodeURIComponent(i.id)}/decide`, { action: "launch-rockets" })).status).toBe(400);
  });

  it("decides many items at once and reports failures", async () => {
    const list = (await items()).filter((x) => x.open && x.kind === "cash-match").slice(0, 3);
    const r = await req("/work/bulk", { ids: [...list.map((x) => x.id), "FIN-2:does-not-exist"], action: "hold", note: "month end" });
    expect(r.body.done).toBe(3);
    expect(r.body.failed).toHaveLength(1);
  });

  it("explains any item (rules when no AI)", async () => {
    const i = (await items())[0];
    const r = await req(`/work/items/${encodeURIComponent(i.id)}/ai/explain`, {});
    expect(r.status).toBe(200);
    expect(r.body.blocks.map((b: any) => b.title)).toContain("Next steps");
  });
});
