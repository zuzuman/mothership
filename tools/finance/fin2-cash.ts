// FIN-2 Cash application. Suggests which open invoice each unmatched receipt
// pays, with a confidence and the evidence. Rules do the matching; the LLM
// only reads references the rules could not parse. A person posts the match.
import { z } from "zod";
import { daysBetween } from "../lib/clock.js";
import { data, type Hub } from "../lib/data/hub.js";
import type { Invoice, Payment } from "../lib/data/schema.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { cfg } from "../lib/platform.js";
import { resolver } from "../lib/resolver.js";
import { nameSimilarity } from "../lib/text.js";
import { decisionActions, decisionColumn, money, type ProcessDef } from "../lib/tool.js";

export interface MatchSuggestion { invoice_ids: string[]; customer_id: string; customer_name: string; confidence: number; evidence: string[] }

const INV_RE = /\b(?:INV[-\s]?|Inv(?:oice)?\s*#?\s*)(\d{4,})\b/gi;
export const invoiceRefs = (ref: string) => [...String(ref).matchAll(INV_RE)].map((m) => `INV-${m[1]}`);

/** Score candidate invoices for one payment. Pure rules. */
export async function suggest(hub: Hub, p: Payment, openInvoices: Invoice[], opts: { asOf?: string } = {}): Promise<MatchSuggestion | null> {
  const r = await resolver();
  const refs = new Set(invoiceRefs(p.reference));
  const who = r.resolve({ name: p.payer_name });
  const byId = new Map(openInvoices.map((i) => [i.invoice_id, i]));
  const scored: MatchSuggestion[] = [];
  // 1. Explicit invoice numbers in the reference
  const named = [...refs].map((id) => byId.get(id)).filter(Boolean) as Invoice[];
  if (named.length) {
    const total = named.reduce((s, i) => s + (i.amount ?? 0), 0);
    const amountOk = Math.abs(total - (p.amount ?? 0)) < 0.01;
    scored.push({ invoice_ids: named.map((i) => i.invoice_id), customer_id: named[0].customer_id, customer_name: hub.customer(named[0].customer_id)?.name ?? "", confidence: amountOk ? 0.99 : 0.7, evidence: [`reference names ${named.map((i) => i.invoice_id).join(" + ")}`, amountOk ? "amount matches exactly" : `amount differs by ${money(total - (p.amount ?? 0))}`] });
  }
  // 2. Same customer (by payer name) and same amount
  const pool = who.customer_id ? openInvoices.filter((i) => i.customer_id === who.customer_id) : openInvoices;
  for (const inv of pool) {
    if (Math.abs((inv.amount ?? 0) - (p.amount ?? 0)) >= 0.01) continue;
    const sim = who.customer_id === inv.customer_id ? who.confidence : nameSimilarity(p.payer_name, hub.customer(inv.customer_id)?.name ?? "");
    const gap = daysBetween(inv.due_date, p.received_date);
    const timing = gap >= -40 && gap <= 150 ? 0.05 : -0.1;
    const conf = Math.max(0, Math.min(0.95, 0.35 + 0.5 * sim + timing));
    scored.push({ invoice_ids: [inv.invoice_id], customer_id: inv.customer_id, customer_name: hub.customer(inv.customer_id)?.name ?? "", confidence: Number(conf.toFixed(2)), evidence: ["amount matches exactly", `payer "${p.payer_name}" ≈ customer (${Math.round(sim * 100)}%)`, `received ${gap >= 0 ? `${gap} days after` : `${-gap} days before`} the due date`] });
  }
  // 3. One payment covering two invoices of the same customer
  if (who.customer_id && !scored.length) {
    const inv = pool.slice(0, 12);
    for (let a = 0; a < inv.length; a++) for (let b = a + 1; b < inv.length; b++) {
      if (Math.abs((inv[a].amount ?? 0) + (inv[b].amount ?? 0) - (p.amount ?? 0)) < 0.01) scored.push({ invoice_ids: [inv[a].invoice_id, inv[b].invoice_id], customer_id: who.customer_id, customer_name: who.name, confidence: Number((0.5 + 0.3 * who.confidence).toFixed(2)), evidence: ["sum of two open invoices equals the payment", `payer resolved to ${who.name} by ${who.method}`] });
    }
  }
  scored.sort((x, y) => y.confidence - x.confidence);
  // Two equally good candidates = ambiguous: lower confidence so a person looks
  if (scored.length > 1 && scored[0].confidence - scored[1].confidence < 0.05) { scored[0].confidence = Math.min(scored[0].confidence, 0.6); scored[0].evidence.push(`${scored.length} invoices fit equally well`); }
  return scored[0] ?? null;
}

export const openLedgerInvoices = (hub: Hub) => hub.invoices.filter((i) => /open|overdue|payment_failed/i.test(i.status));

/** Unmatched receipts with their best suggestion (cached per data load). */
let cache: { at: string; rows: any[] } | null = null;
export async function cashQueue() {
  const hub = await data();
  if (cache?.at === hub.loadedAt) return cache.rows;
  const open = openLedgerInvoices(hub);
  const byId = new Map(hub.invoices.map((i) => [i.invoice_id, i]));
  const rows = [];
  for (const p of hub.payments.filter((x) => !x.invoice_id && !/fail/i.test(x.status))) {
    const s = await suggest(hub, p, open);
    // The suggested invoice(s) as the ledger has them, so the screen can set receipt and invoice side by side.
    const inv = (s?.invoice_ids ?? []).map((id) => byId.get(id)).filter((x): x is NonNullable<typeof x> => Boolean(x));
    rows.push({ ...p, suggested_invoices: s?.invoice_ids.join(", ") ?? "", customer_id: s?.customer_id ?? "", customer_name: s?.customer_name ?? "", confidence: s?.confidence ?? 0, evidence: s?.evidence ?? [], days_unmatched: daysBetween(p.received_date, hub.asOf),
      suggested_amount: inv.length ? inv.reduce((t, i) => t + Number(i.amount || 0), 0) : null, suggested_due: inv[0]?.due_date ?? "" });
  }
  cache = { at: hub.loadedAt, rows };
  return rows;
}

/** Hold-out test: hide the invoice id of matched payments and see if the rules find it again. */
async function evaluate(limit: number) {
  const hub = await data();
  const matched = hub.payments.filter((p) => p.invoice_id && !/fail/i.test(p.status)).slice(-limit);
  const invById = new Map(hub.invoices.map((i) => [i.invoice_id, i]));
  let correct = 0, wrong = 0, none = 0, confident = 0, confidentCorrect = 0;
  const threshold = Number(cfg("fin2_auto_threshold") ?? 0.85);
  const misses: any[] = [];
  for (const p of matched) {
    const target = invById.get(p.invoice_id);
    if (!target) continue;
    // candidate pool = that month's unpaid-looking invoices of all customers (target included)
    const pool = hub.invoices.filter((i) => i.issue_date <= p.received_date && (i.paid_date === "" || i.paid_date >= p.received_date) && Math.abs(daysBetween(i.due_date, p.received_date)) < 200);
    const s = await suggest(hub, { ...p, invoice_id: "" }, pool.includes(target) ? pool : [...pool, target]);
    const ok = s?.invoice_ids.includes(p.invoice_id) ?? false;
    if (!s) none++; else if (ok) correct++; else wrong++;
    if (s && s.confidence >= threshold) { confident++; if (ok) confidentCorrect++; }
    if (!ok && misses.length < 15) misses.push({ payment_id: p.payment_id, reference: p.reference, payer_name: p.payer_name, amount: p.amount, true_invoice: p.invoice_id, suggested: s?.invoice_ids.join(", ") ?? "none", confidence: s?.confidence ?? 0 });
  }
  const n = correct + wrong + none;
  return {
    tested: n, top1_accuracy: n ? correct / n : 0, no_suggestion: none,
    auto_threshold: threshold, auto_share: n ? confident / n : 0, auto_precision: confident ? confidentCorrect / confident : 0,
    misses,
  };
}

const ParsedRef = z.object({ invoice_numbers: z.array(z.string()).default([]), company: z.string().default(""), note: z.string().default("") });

export const fin2: ProcessDef = {
  id: "FIN-2", title: "Cash matching",
  description: "Receipts in the bank or Stripe that the ledger has not matched yet. Each gets a suggested invoice with its evidence; a person posts the match. Matching runs on rules; AI only reads references the rules can't parse.",
  config: [{ key: "fin2_auto_threshold", label: "FIN-2: confidence to mark a match ready to post", type: "number", min: 0.5, max: 1, step: 0.01, default: 0.85 }],
  exports: [],
  sections: [
    { type: "kpis", source: "/fin2/summary", items: [{ key: "unmatched", label: "Unmatched receipts" }, { key: "unmatched_amount", label: "Cash not applied", format: "currency", tone: "coral" }, { key: "ready", label: "Ready to post", tone: "green" }, { key: "review", label: "Needs a look" }, { key: "no_match", label: "No suggestion", tone: "red" }] },
    {
      type: "table", title: "Unmatched receipts", source: "/fin2/queue", rowKey: "payment_id",
      filters: [{ param: "band", label: "Confidence", options: [{ value: "ready", label: "Ready to post" }, { value: "review", label: "Needs a look" }, { value: "none", label: "No suggestion" }] }],
      columns: [{ key: "received_date", label: "Received", format: "date" }, { key: "amount", label: "Amount", format: "currency" }, { key: "payer_name", label: "Payer", truncate: true }, { key: "reference", label: "Reference", truncate: true }, { key: "suggested_invoices", label: "Suggested invoice", format: "code" }, { key: "customer_name", label: "Customer", truncate: true }, { key: "confidence", label: "Confidence", format: "percent" }, decisionColumn],
      detail: { title: "Receipt {payment_id}", blocks: [{ path: "", fields: ["received_date", "amount", "source", "payer_name", "reference", "suggested_invoices", "customer_name", "confidence", "days_unmatched", "decision", "decision_note", "decided_by"] }, { title: "Evidence", path: "evidence" }] },
      rowActions: [{ label: "Read reference with AI", method: "POST", path: "/fin2/parse/{payment_id}", result: "text", resultTitle: "What the reference says" }, ...decisionActions("FIN-2", "payment_id", { approve: "Post match", reject: "Wrong match" })],
    },
    { type: "action", title: "Test the matcher on history", label: "Run test", description: "Hides the invoice id of the last N matched receipts and checks whether the rules find it again. This is the evidence for how far auto-posting can go.", method: "GET", path: "/fin2/eval", fieldsIn: "query", fields: [{ key: "limit", label: "Receipts to test", type: "number", default: 400, min: 50, max: 3000 }] },
  ],
  register(app, ctx) {
    const band = (c: number) => (c >= Number(cfg("fin2_auto_threshold") ?? 0.85) ? "ready" : c >= 0.5 ? "review" : "none");
    app.get("/fin2/queue", async (c) => {
      const rows = await ctx.withDecisions("FIN-2", await cashQueue(), (r: any) => r.payment_id);
      const b = c.req.query("band");
      return c.json(rows.filter((r: any) => !b || band(r.confidence) === b).sort((a: any, z: any) => z.amount - a.amount));
    });
    app.get("/fin2/summary", async (c) => {
      const rows = await cashQueue();
      return c.json({ unmatched: rows.length, unmatched_amount: money(rows.reduce((s, r) => s + (r.amount ?? 0), 0)), ready: rows.filter((r) => band(r.confidence) === "ready").length, review: rows.filter((r) => band(r.confidence) === "review").length, no_match: rows.filter((r) => band(r.confidence) === "none").length });
    });
    app.get("/fin2/eval", async (c) => c.json(await evaluate(Math.min(Number(c.req.query("limit") ?? 400), 3000))));
    app.post("/fin2/parse/:id", async (c) => {
      const hub = await data();
      const p = hub.payments.find((x) => x.payment_id === c.req.param("id"));
      if (!p) return c.json({ error: "not found" }, 404);
      const r = await resolver();
      const res = await aiJson({
        process: "FIN-2", user: c.get("user"), schema: ParsedRef,
        system: "You read bank payment references. Extract invoice numbers (format INV-12345) and the paying company name. Never guess numbers that are not in the text.",
        input: { reference: p.reference, payer_name: p.payer_name, amount: p.amount },
        fallback: () => ({ invoice_numbers: invoiceRefs(p.reference), company: r.resolve({ name: p.payer_name }).name, note: "Parsed by rules" }),
      });
      const cands = r.candidates(res.data.company || p.payer_name, 3);
      return c.json({ reading: res.data, likely_customers: cands, source: writtenBy(res) });
    });
  },
};
