// Today's server-side folders, counts and paging (server/views.ts) and the UX rules in the renderers.
import { describe, expect, it } from "vitest";
import { counts, inFolder, type Item } from "../server/views.js";
// @ts-expect-error plain JS module without types
import { changeText, itemRowHtml, kpiTilesHtml, offTarget, readerHtml, sendConfirmHtml } from "../src/app/views/render.js";

const item = (o: Partial<Item> & Record<string, unknown>): Item => ({ id: "t~P:1", tool: "t", kind: "collection", team: "finance", title: "t", priority: "normal", score: 0, due: "", open: true, owner: "", customer: null, ...o } as Item);
const asOf = "2026-10-31";

describe("folders", () => {
  it("urgent holds urgent only (high stays out), due holds today, tomorrow and late", () => {
    expect(inFolder(item({ priority: "urgent" }), "urgent", asOf)).toBe(true);
    expect(inFolder(item({ priority: "high" }), "urgent", asOf)).toBe(false);
    expect(inFolder(item({ due: "2026-11-01" }), "due", asOf)).toBe(true);
    expect(inFolder(item({ due: "2026-10-02 09:00" }), "due", asOf)).toBe(true);
    expect(inFolder(item({ due: "2026-11-05" }), "due", asOf)).toBe(false);
  });
  it("decided items only in Decided; kinds by kind", () => {
    expect(inFolder(item({ open: false }), "open", asOf)).toBe(false);
    expect(inFolder(item({ open: false }), "done", asOf)).toBe(true);
    expect(inFolder(item({ kind: "ticket" }), "kind:ticket", asOf)).toBe(true);
    expect(inFolder(item({ kind: "ticket" }), "kind:collection", asOf)).toBe(false);
  });
});

describe("counts over everything in scope", () => {
  it("counts urgent, due, per process and money to collect from invoices only", () => {
    const c = counts([
      item({ process: "FIN-1", priority: "urgent", amount: 800, due: "2026-10-01" }),
      item({ process: "FIN-1", amount: 200 }),
      item({ process: "CS-2", kind: "renewal", amount: 50000 }),
      item({ process: "FIN-1", open: false, amount: 999 }),
    ], asOf);
    expect(c).toMatchObject({ open: 3, done: 1, urgent: 1, due: 1, toCollect: 1000, byProcess: { "FIN-1": 2, "CS-2": 1 }, urgentByProcess: { "FIN-1": 1 } });
  });
  it("counts what was decided today (in real time, not the data's day) for the progress bar", () => {
    const today = new Date().toISOString();
    const c = counts([
      item({ open: false, decision: { status: "approved", at: today } } as any),
      item({ open: false, decision: { status: "approved", at: "2020-01-01T10:00:00Z" } } as any),
      item({}),
    ], asOf);
    expect(c).toMatchObject({ open: 1, done: 2, doneToday: 1 });
  });
});

describe("KPI stat cards", () => {
  it("says the change in points, dollars or a count", () => {
    expect(changeText({ value: 0.807, prev: 0.82, format: "percent" })).toBe("↓ 1.3 pts");
    expect(changeText({ value: 2_150_000, prev: 2_100_000, format: "currency" })).toBe("↑ $50k");
    expect(changeText({ value: 54, prev: 54, format: "number" })).toBe("no change");
    expect(changeText({ value: 0.9312, prev: 0.9311, format: "percent" })).toBe("no change");
    expect(changeText({ value: 1, format: "number" })).toBe("");
  });
  it("colours only tiles off target", () => {
    expect(offTarget({ value: 0.807, target: 0.84, better: "higher" })).toBe(true);
    expect(offTarget({ value: 0.9, target: 0.84, better: "higher" })).toBe(false);
    expect(offTarget({ value: 30, target: 45, better: "lower" })).toBe(false);
    const html = kpiTilesHtml([{ label: "CSAT", value: 0.807, prev: 0.82, target: 0.84, better: "higher", format: "percent" }, { label: "ARR", value: 2e6, prev: 1.9e6, format: "currency" }]);
    expect(html.match(/kpi-stat off/g)).toHaveLength(1);
    expect(html).toContain("target 84.0%");
    expect(html).toContain("Below target");
  });
});

describe("Today rows and the reader", () => {
  const base = {
    id: "finance~FIN-1:INV-1", tool: "finance", process: "FIN-1", kind: "collection", title: "Northgate Creative owes $799.00", summary: "", team: "finance",
    customer: null, priority: "normal", score: 1, due: "", amount: 799, lane: "send", owner: "Priya Nair", tags: [], reasons: [], facts: [], quote: "",
    draft: { to: "ap@northgate.com", subject: "Invoice INV-1", body: "Hello,\nInvoice INV-1 for $799.00 is past due.\nThanks", by: "rules" },
    ai: [], actions: [{ id: "approve", label: "Approve and send", status: "approved", variant: "primary", needsNote: false, sendsDraft: true, roles: [], hint: "" }], decision: null, open: true,
  };
  it("shows the owner when the list is not Mine", () => {
    expect(itemRowHtml(base, { showOwner: true })).toContain("Priya Nair");
    expect(itemRowHtml(base, {})).not.toContain("owner-name");
  });
  it("puts to, subject, amount and the first lines above Approve and send", () => {
    const html = readerHtml(base, { kinds: [] });
    expect(html.indexOf("data-send-confirm")).toBeLessThan(html.indexOf('data-action="approve"'));
    expect(sendConfirmHtml(base, base.draft)).toContain("ap@northgate.com");
    expect(sendConfirmHtml(base, base.draft)).toContain("$799");
    expect(sendConfirmHtml(base, base.draft)).toContain("Hello, Invoice INV-1 for $799.00 is past due.");
  });
  it("offers Reassign to leads only", () => {
    expect(readerHtml(base, { kinds: [], canAssign: true })).toContain("data-reassign");
    expect(readerHtml(base, { kinds: [] })).not.toContain("data-reassign");
  });
  it("folds the collected questions of a content gap, not a ticket's message", () => {
    const gap = { ...base, kind: "content-idea", quote: "How do I export?\nCan I export to Excel?", draft: null, actions: [] };
    expect(readerHtml(gap, { kinds: [{ kind: "content-idea", knowledge: true }] })).toContain("<details class=\"quotes\">");
    expect(readerHtml({ ...gap, kind: "ticket" }, { kinds: [{ kind: "ticket" }] })).not.toContain("<details class=\"quotes\">");
  });
});
