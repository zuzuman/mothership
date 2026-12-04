// The three fixes from the 4 Dec review of FIN-1:
//   1. disputes and legal/regulator/chargeback tickets count whatever the ticket's status,
//   2. account managers are told before any reminder goes out, and have until the cut-off,
//   3. ticket text stays away from AI unless AI_TICKETS=on (legal has approved a data processing agreement).
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { collectionsQueue } from "../finance/fin1-collections.js";
import { approveBatch, batch, headsUps, releaseDue, releaseSlot } from "../finance/daily-run.js";
import { listOutbox } from "../lib/outbox.js";
import { decide } from "../lib/store.js";
import { aiJson, ticketTextToAi, withoutTicketText } from "../lib/llm.js";

const user = { sub: "test" };
// Its own outbox: other test files write the same reminder files.
beforeAll(() => { process.env.OUTBOX_DIR = mkdtempSync(path.join(tmpdir(), "fin1-fixes-")); });
const today = () => new Date().toISOString().slice(0, 10);
const reminders = () => listOutbox(today()).filter((f: any) => /^INV-/.test(f.file));
const headsUpFiles = () => listOutbox(today()).filter((f: any) => f.file.startsWith("heads-up-"));
// DATA_TIMEZONE defaults to America/Chicago: 4 Dec 2026 is CST, UTC-6.
const chicago = (day: string, hm: string) => new Date(`${day}T${hm}:00-06:00`);

afterEach(() => { delete process.env.AI_TICKETS; vi.unstubAllGlobals(); });

describe("FIN-1: every ticket counts, not only open ones", () => {
  it("holds the seven wrong chases the review found in the batch", async () => {
    const q = await collectionsQueue();
    const lane = (id: string) => q.find((r) => r.invoice_id === id)?.lane;
    // Disputes on tickets marked solved while the invoice is unpaid.
    for (const id of ["INV-25757", "INV-25764", "INV-25750", "INV-25834"]) expect(lane(id), id).toBe("hold");
    // A closed chargeback; a closed regulator complaint with a card chargeback; a refund promised and not received.
    for (const id of ["INV-25769", "INV-25973", "INV-25854"]) expect(lane(id), id).toBe("hold");
    const r = q.find((x) => x.invoice_id === "INV-25757")!;
    expect(r.reasons[0]).toMatch(/marked solved, invoice still unpaid/);
    expect(q.find((x) => x.invoice_id === "INV-25973")!.reasons[0]).toMatch(/regulator or a chargeback/);
  });

  it("holds every unpaid invoice a ticket quotes, open or solved", async () => {
    const q = await collectionsQueue();
    for (const id of ["INV-25539", "INV-25662", "INV-25711", "INV-25712", "INV-25718", "INV-25730", "INV-25765", "INV-25787", "INV-25811", "INV-25822"])
      expect(q.find((r) => r.invoice_id === id)?.lane, id).toBe("hold");
  });

  it("does not hold for closed auditor questions or a feature cancellation", async () => {
    const q = await collectionsQueue();
    // Closed tickets that only mention auditors (T880172, T880194): not a reason to stop chasing.
    for (const id of ["INV-25793", "INV-25898"]) expect(q.find((r) => r.invoice_id === id)?.lane, id).not.toBe("hold");
    expect(q.filter((r) => r.lane === "batch").length).toBeGreaterThan(30);
  });
});

describe("FIN-1: account managers hear first", () => {
  it("a heads-up before the cut-off: nothing is sent until the cut-off, then the batch goes", async () => {
    const b = await batch();
    expect(b.length).toBeGreaterThan(20);
    const morning = chicago("2026-12-04", "07:00");
    expect(releaseSlot(morning)).toBe("2026-12-04 12:00");

    const told = await headsUps(user, b, morning);
    expect(told.told).toBeGreaterThan(0);
    expect(headsUpFiles().length).toBe(told.told);
    expect(reminders()).toHaveLength(0);

    // Approved at 9:00: still nothing to customers.
    const approved = await approveBatch(user, { now: chicago("2026-12-04", "09:00") });
    expect(approved.sent).toBe(0);
    expect(approved.waiting).toBe(b.length);
    expect(approved.release_after).toBe("2026-12-04 12:00");
    expect(reminders()).toHaveLength(0);
    expect(await batch()).toHaveLength(0); // approved, waiting for the cut-off

    // An account manager replied "wait": a person holds that invoice before noon.
    const stopped = b[0];
    await decide({ tool: "finance", process: "FIN-1", item_key: stopped.key, status: "held", note: "AM: renewal call on Friday", payload: {}, decided_by: "priya" });

    const early = await releaseDue(user, chicago("2026-12-04", "11:59"));
    expect(early.sent).toBe(0);
    expect(early.dropped).toBe(1); // the held invoice leaves the queue for good
    const noon = await releaseDue(user, chicago("2026-12-04", "12:00"));
    expect(noon.sent).toBe(b.length - 1);
    expect(reminders().some((f: any) => f.file.startsWith(stopped.invoice_id))).toBe(false);
    // Every reminder's account manager was told before it was written.
    const owners = new Set(b.map((r) => r.owner));
    expect(headsUpFiles().length).toBe(owners.size);
  });
});

describe("ticket text and AI", () => {
  it("is off unless AI_TICKETS=on", () => {
    for (const v of [undefined, "", "off", "no", "pending legal"]) {
      if (v === undefined) delete process.env.AI_TICKETS; else process.env.AI_TICKETS = v;
      expect(ticketTextToAi(), String(v)).toBe(false);
    }
    process.env.AI_TICKETS = "on";
    expect(ticketTextToAi()).toBe(true);
  });

  it("strips ticket fields from anything bound for AI", () => {
    const cx = { customer: { name: "Acme" }, support: { open_tickets: [{ ticket_id: "T1", subject: "card 4111 refund", status: "open" }], recent_tickets: [{ ticket_id: "T2", description: "IBAN GB00", csat: 2 }] } };
    const out = withoutTicketText(cx);
    expect(out.support.open_tickets[0]).toEqual({ ticket_id: "T1", status: "open" });
    expect(out.support.recent_tickets[0]).toEqual({ ticket_id: "T2", csat: 2 });
    expect(out.customer.name).toBe("Acme");
  });

  const fakeAi = () => {
    const calls: string[] = [];
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    delete process.env.AI_PROVIDER;
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: any) => {
      calls.push(JSON.parse(init.body).messages[0].content);
      return new Response(JSON.stringify({ model: "claude-haiku-5-5", content: [{ type: "text", text: JSON.stringify({ ok: true }) }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
    }));
    return calls;
  };
  const restore = () => { process.env.ANTHROPIC_API_KEY = ""; process.env.AI_PROVIDER = "none"; };

  it("never calls the AI for a ticket-text job by default, and does once legal approves", async () => {
    const calls = fakeAi();
    try {
      const ask = (process: string) => aiJson({ process, system: "x", input: { tickets: ["my card is 4111..."] }, schema: z.object({ ok: z.boolean() }), fallback: () => ({ ok: false }), ticketText: true });
      const off = await ask("SUP-3a");
      expect(off.source).toBe("rules");
      expect(calls).toHaveLength(0);
      process.env.AI_TICKETS = "on";
      const on = await ask("SUP-3b");
      expect(on.source).toBe("llm");
      expect(calls).toHaveLength(1);
    } finally { restore(); }
  });

  it("other AI calls still run, without the ticket subjects", async () => {
    const calls = fakeAi();
    try {
      await aiJson({ process: "CS-2", system: "brief", input: { support: { open_tickets: [{ ticket_id: "T9", subject: "SECRET-SUBJECT", days_open: 3 }] } }, schema: z.object({ ok: z.boolean() }), fallback: () => ({ ok: false }) });
      expect(calls).toHaveLength(1);
      expect(calls[0]).not.toMatch(/SECRET-SUBJECT/);
      expect(calls[0]).toMatch(/T9/);
    } finally { restore(); }
  });
});
