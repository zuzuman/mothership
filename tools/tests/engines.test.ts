// The rules engines behind the views, measured on the data room. These are
// the numbers the Quality-of-the-tools insights show; if a change makes them
// worse, the test fails.
import { describe, expect, it } from "vitest";
import { data } from "../lib/data/hub.js";
import { resolver } from "../lib/resolver.js";
import { checkFacts } from "../lib/views/factcheck.js";

// Importing an engine module registers nothing and starts no server.
const { collectionsQueue } = await import("../finance/fin1-collections.js");
const { cashQueue } = await import("../finance/fin2-cash.js");

describe("resolver", () => {
  it("links by email, by domain and by name variant", async () => {
    const hub = await data();
    const r = await resolver();
    const ct = hub.contacts.find((c) => c.email && c.customer_id)!;
    expect(r.resolve({ email: ct.email }).customer_id).toBe(ct.customer_id);
    const c = hub.customers[0];
    expect(r.resolve({ name: c.name }).customer_id).toBe(c.customer_id);
    expect(r.resolve({ email: "someone@gmail.com" }).customer_id).toBe("");
  });
});

describe("FIN-1 collections (real cases from the 31 Oct data room)", () => {
  it("lists every failed card payment; the oldest is flagged before its automatic write-off", async () => {
    const rows = await collectionsQueue();
    expect(rows.filter((r) => r.stage_id === "card")).toHaveLength(16);
    const oldest = rows.find((r) => r.invoice_id === "INV-25433")!;
    expect(oldest.lane).toBe("person");
    expect(oldest.reasons.join(" ")).toMatch(/written off automatically in 1 day/);
  });
  it("holds the three invoices customers are disputing, and never chases a hold", async () => {
    const rows = await collectionsQueue();
    for (const id of ["INV-25730", "INV-25811", "INV-25822"]) expect(rows.find((r) => r.invoice_id === id)!.lane).toBe("hold");
    expect(rows.find((r) => r.invoice_id === "INV-25730")!.reasons[0]).toMatch(/T880739/);
  });
  it("holds both Kingsway $5,100 invoices while the $5,100 receipt is unapplied", async () => {
    const rows = await collectionsQueue();
    for (const id of ["INV-25469", "INV-25852"]) expect(rows.find((r) => r.invoice_id === id)!.lane).toBe("cash");
  });
  it("follows the policy calendar: courtesy before due, then 7, 21, 45; escalate at 90", async () => {
    for (const r of await collectionsQueue()) {
      if (r.stage_id === "card") continue;
      const d = r.days_past_due;
      const want = d < 0 ? "courtesy" : d >= 90 ? "escalate" : d >= 45 ? "final" : d >= 21 ? "second" : d >= 7 ? "first" : "wait";
      expect(r.stage_id, `${r.invoice_id} at ${d} days`).toBe(want);
    }
    expect((await collectionsQueue()).filter((r) => r.stage_id === "courtesy").length).toBe(16);
  });
  it("never drafts a threat, a placeholder or the template's internal note", async () => {
    for (const r of await collectionsQueue()) {
      expect(`${r.draft_subject} ${r.draft_body}`).not.toMatch(/suspen|collections agency|\{\{|Greg, Aug|\*\*Subject/i);
      if (r.draft_body) expect(checkFacts(`${r.draft_subject}\n${r.draft_body}`, [{ label: "Invoice", value: r.invoice_id }, { label: "Amount", value: String(r.amount) }]).every((c) => c.ok)).toBe(true);
    }
  });
  it("sends a person anything for the 50 largest accounts, final reminders and escalations; the rest is the daily batch", async () => {
    const rows = await collectionsQueue();
    for (const r of rows.filter((x) => x.lane === "batch")) {
      expect(r.top_account).toBe(false);
      expect(["final", "escalate"]).not.toContain(r.stage_id);
      expect(r.billing_contact).not.toBe("");
    }
    expect(rows.filter((r) => r.lane === "batch").length).toBeGreaterThan(20);
  });
});

describe("FIN-2 cash matching", () => {
  it("suggests an invoice for most unmatched receipts", async () => {
    const rows = await cashQueue();
    const suggested = rows.filter((r) => r.suggested_invoices).length;
    expect(suggested / rows.length).toBeGreaterThan(0.8);
  });
});
