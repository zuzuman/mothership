// The daily run (7:00 US Central by default): apply the cash the matcher is sure of, read open
// tickets, and prepare today's batch of routine reminders. With fin1_batch_mode = "auto" the batch
// goes out by itself; otherwise one person approves the whole batch with one click.
// Emails go through lib/actions (Gmail or SendGrid; the outbox until one is set up); sure cash is posted to
// QuickBooks when QBO_WRITE=on, else listed in quickbooks-apply-payments.csv for import.
import { data } from "../lib/data/hub.js";
import { appendCsv, writeText } from "../lib/outbox.js";
import { companyDomain, logAction, mailProvider, qboWrite, sendMail, writesOn } from "../lib/actions/index.js";
import { person } from "../lib/people.js";
import { cfg } from "../lib/platform.js";
import { decide, decisions } from "../lib/store.js";
import { money, sum } from "../lib/tool.js";
import { classifyTickets, collectionsQueue, type QueueRow } from "./fin1-collections.js";
import { cashQueue } from "./fin2-cash.js";

const TOOL = "finance";
const today = () => new Date().toISOString().slice(0, 10);
/** Where mail goes now: "gmail", "sendgrid" or "dry run: files only". */
export const outboxMode = () => (mailProvider() === "outbox" ? "dry run: files only" : mailProvider());
const billingFrom = () => process.env.FIN1_FROM || `Ledgerline Billing <billing@${companyDomain()}>`;

/** Routine reminders not yet sent: the batch. */
export async function batch() {
  const saved = await decisions(TOOL, "FIN-1");
  return (await collectionsQueue()).filter((r) => r.lane === "batch" && !(saved.get(r.key)?.status && saved.get(r.key)!.status !== "pending"));
}

/** One heads-up per account manager: the policy says to tell them before finance contacts their accounts. */
function amDigests(rows: QueueRow[]) {
  const by = new Map<string, QueueRow[]>();
  for (const r of rows) if (r.owner) (by.get(r.owner) ?? by.set(r.owner, []).get(r.owner)!).push(r);
  return [...by].map(([am, rs]) => ({
    am, subject: `Heads-up: ${rs.length} reminder${rs.length === 1 ? "" : "s"} to your accounts today`,
    body: `Hi ${am.split(" ")[0]},\n\nFinance is sending these payment reminders today. If any of them should wait (a complaint, a renewal conversation, anything we can't see), reply before noon and we'll hold it.\n\n${rs.map((r) => `- ${r.customer_name}: ${r.invoice_id}, $${(r.amount ?? 0).toLocaleString("en-US")}, ${r.stage.toLowerCase()}${r.days_past_due > 0 ? ` (${r.days_past_due} days late)` : ""}`).join("\n")}\n\nThanks,\n${String(cfg("fin1_sender") ?? "Priya Nair")}`,
  }));
}

/** Send (to the outbox) and record every reminder in the batch. */
export async function approveBatch(user: { sub: string }, rows?: QueueRow[]) {
  const list = rows ?? (await batch());
  const day = today();
  const hub = await data();
  for (const r of list) {
    const sent = await sendMail({ to: r.billing_contact, subject: r.draft_subject, body: r.draft_body, from: billingFrom() }, { process: "FIN-1", ref: r.invoice_id, by: user.sub, mode: rows ? "auto" : "approved", file: `${r.invoice_id}-${r.stage_id}` });
    if (sent.status === "failed") continue; // stays in the batch; the reason is in the action log
    const file = sent.file ?? sent.id ?? "";
    await decide({ tool: TOOL, process: "FIN-1", item_key: r.key, status: "approved", note: `Sent in the daily batch (${outboxMode()})`, payload: { draft: { to: r.billing_contact, subject: r.draft_subject, body: r.draft_body }, batch: day, file }, decided_by: user.sub });
  }
  const digests = amDigests(list);
  for (const d of digests) {
    const email = (await person(d.am))?.email || hub.employees.find((e) => e.name === d.am)?.email || `${d.am.toLowerCase().replace(/[^a-z]+/g, ".")}@${companyDomain()}`;
    await sendMail({ to: `${d.am} <${email}>`, subject: d.subject, body: d.body, from: `Ledgerline Finance <billing@${companyDomain()}>` }, { process: "FIN-1", ref: `heads-up-${d.am}`, by: user.sub, mode: "auto", file: `heads-up-${d.am}` });
  }
  return { sent: list.length, amount: money(sum(list, (r) => r.amount)), heads_ups: digests.length, outbox: day, mode: outboxMode() };
}

/** Post every receipt the matcher is sure of (dry run: a QuickBooks apply-payment list). */
export async function postSureCash(user: { sub: string }) {
  const threshold = Number(cfg("fin2_auto_threshold") ?? 0.85);
  const saved = await decisions(TOOL, "FIN-2");
  const sure = (await cashQueue()).filter((p) => p.confidence >= threshold && p.suggested_invoices && !(saved.get(p.payment_id)?.status && saved.get(p.payment_id)!.status !== "pending"));
  const day = today();
  for (const p of sure) await postPayment(p, user.sub, "auto");
  for (const p of sure) await decide({ tool: TOOL, process: "FIN-2", item_key: p.payment_id, status: "approved", note: `Posted by the daily run at ${Math.round(p.confidence * 100)}% (${outboxMode()})`, payload: { invoices: p.suggested_invoices }, decided_by: user.sub });
  return { posted: sure.length, amount: money(sum(sure, (p) => p.amount)) };
}

export async function dailyRun(user: { sub: string } = { sub: "daily-run" }) {
  const cash = await postSureCash(user);
  const tickets = await classifyTickets({ sub: user.sub, name: "Daily run", team: "finance", role: "member", allowedTools: [] }).catch((e) => ({ labelled: 0, error: String(e?.message ?? e) }));
  const rows = await collectionsQueue();
  const b = await batch();
  const auto = String(cfg("fin1_batch_mode") ?? "approve") === "auto";
  const sent = auto ? await approveBatch(user, b) : null;
  const lane = (l: string) => rows.filter((r) => r.lane === l);
  const summary = {
    day: today(), as_of: (await data()).asOf, mode: outboxMode(), cash_posted: cash, tickets_read: tickets,
    batch: { reminders: b.length, amount: money(sum(b, (r) => r.amount)), sent: sent?.sent ?? 0, waiting_for_approval: auto ? 0 : b.length },
    needs_person: lane("person").length, on_hold: lane("hold").length, check_cash: lane("cash").length,
  };
  writeText(today(), "summary.json", JSON.stringify(summary, null, 2));
  return summary;
}

/** Run once a day at DAILY_RUN_AT (HH:MM, in DATA_TIMEZONE). Off unless DAILY_RUN_AT is set. */
export function startDailyRun() {
  const at = process.env.DAILY_RUN_AT;
  if (!at || process.env.VITEST) return;
  const tz = process.env.DATA_TIMEZONE || "America/Chicago";
  let last = "";
  setInterval(() => {
    const now = new Date();
    const hm = now.toLocaleTimeString("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit" });
    const day = now.toLocaleDateString("en-CA", { timeZone: tz });
    if (hm === at && last !== day) { last = day; dailyRun().then((s) => console.log("[finance] daily run", JSON.stringify(s))).catch((e) => console.error("[finance] daily run failed", e)); }
  }, 30_000).unref();
}

/** Post one matched receipt: to QuickBooks when QBO_WRITE=on, else to the import list (quickbooks-apply-payments.csv). */
export async function postPayment(p: { payment_id: string; received_date: string; amount: number | null; payer_name: string; suggested_invoices: string; customer_name: string; confidence: number; evidence?: string }, by: string, mode: "auto" | "approved") {
  if (writesOn("quickbooks")) {
    const hub = await data();
    const invoices = String(p.suggested_invoices).split(/[,;\s]+/).filter(Boolean);
    const open = invoices.map((inv) => ({ invoice: inv, amount: invoices.length === 1 ? p.amount ?? 0 : hub.invoices.find((i) => i.invoice_id === inv)?.amount ?? 0 }));
    return [await qboWrite.applyPayment({ lines: open, total: p.amount ?? 0, date: p.received_date.slice(0, 10), reference: p.payment_id, customer: p.customer_name }, { process: "FIN-2", ref: p.payment_id, by, mode })];
  }
  const file = appendCsv(today(), "quickbooks-apply-payments.csv", ["payment_id", "received_date", "amount", "payer", "invoice_ids", "customer", "confidence", "evidence"], [[p.payment_id, p.received_date, p.amount ?? 0, p.payer_name, p.suggested_invoices, p.customer_name, p.confidence, p.evidence ?? ""]]);
  return [await logAction({ process: "FIN-2", channel: "quickbooks", via: "outbox", target: `${p.suggested_invoices} ${p.amount}`, summary: "receive payment (import list)", status: "dry-run", mode, by, ref: p.payment_id, file })];
}
