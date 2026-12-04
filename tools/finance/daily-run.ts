// The daily run (7:00 US Central by default): apply the cash the matcher is sure of, read the tickets
// (AI only with AI_TICKETS=on), prepare today's batch of routine reminders and tell each account manager
// about the ones to their accounts. The approved batch goes out at the cut-off (12:00), not before. With
// fin1_batch_mode = "auto" the batch is approved by itself; otherwise one person approves it with one click.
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

// The policy: tell the account manager BEFORE finance contacts one of their accounts. So the order is
//   1. heads-up to each account manager (at the daily run, or on the approve click if the run didn't tell them),
//   2. their window to answer closes at the cut-off (fin1_heads_up_cutoff, 12:00 in DATA_TIMEZONE by default):
//      the same day when told before it, else the next day's,
//   3. only then are the approved reminders released. A reminder whose invoice a person held in the meantime
//      (the account manager replied "wait"), or that is no longer routine (a dispute, cash arrived), is dropped.
const HEADS_UP = "FIN-1-heads-up", RELEASE = "FIN-1-release";
const tz = () => process.env.DATA_TIMEZONE || "America/Chicago";
export const headsUpCutoff = () => String(cfg("fin1_heads_up_cutoff") || "12:00");
const local = (d: Date) => ({ day: d.toLocaleDateString("en-CA", { timeZone: tz() }), hm: d.toLocaleTimeString("en-GB", { timeZone: tz(), hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) });
const nextDay = (day: string) => new Date(Date.parse(`${day}T12:00:00Z`) + 864e5).toISOString().slice(0, 10);
/** When an account manager told at `toldAt` has had their say: "YYYY-MM-DD HH:MM", local time. */
export function releaseSlot(toldAt: Date) { const { day, hm } = local(toldAt); const c = headsUpCutoff(); return `${hm < c ? day : nextDay(day)} ${c}`; }
const isDue = (slot: string, now: Date) => { const { day, hm } = local(now); return `${day} ${hm}` >= slot; };
const slotText = (slot: string) => `${slot.slice(11)} (${tz().split("/").pop()!.replace(/_/g, " ")} time) on ${slot.slice(0, 10)}`;

/** Routine reminders not yet sent nor approved for release: the batch. */
export async function batch() {
  const saved = await decisions(TOOL, "FIN-1"), queued = await decisions(TOOL, RELEASE);
  return (await collectionsQueue()).filter((r) => r.lane === "batch" && !(saved.get(r.key)?.status && saved.get(r.key)!.status !== "pending") && !queued.has(r.key));
}

/** One heads-up per account manager, sent before any reminder to their accounts. */
function amDigests(rows: QueueRow[], slot: string) {
  const by = new Map<string, QueueRow[]>();
  for (const r of rows) if (r.owner) (by.get(r.owner) ?? by.set(r.owner, []).get(r.owner)!).push(r);
  return [...by].map(([am, rs]) => ({
    am, rows: rs, subject: `Heads-up: ${rs.length} payment reminder${rs.length === 1 ? "" : "s"} to your accounts after ${slot.slice(11)}`,
    body: `Hi ${am.split(" ")[0]},\n\nFinance plans to send these payment reminders after ${slotText(slot)}. Nothing has gone out yet. If any of them should wait (a complaint, a renewal conversation, anything we can't see), reply before then and we'll hold it.\n\n${rs.map((r) => `- ${r.customer_name}: ${r.invoice_id}, $${(r.amount ?? 0).toLocaleString("en-US")}, ${r.stage.toLowerCase()}${r.days_past_due > 0 ? ` (${r.days_past_due} days late)` : ""}`).join("\n")}\n\nThanks,\n${String(cfg("fin1_sender") ?? "Priya Nair")}`,
  }));
}

/** Tell account managers about reminders they haven't heard about yet. Returns when the last of them may go. */
export async function headsUps(user: { sub: string }, rows: QueueRow[], now = new Date()) {
  const told = await decisions(TOOL, HEADS_UP);
  const fresh = rows.filter((r) => r.owner && !told.has(r.key));
  const slot = releaseSlot(now);
  const hub = await data();
  const digests = amDigests(fresh, slot);
  let sent = 0;
  for (const d of digests) {
    const email = (await person(d.am))?.email || hub.employees.find((e) => e.name === d.am)?.email || `${d.am.toLowerCase().replace(/[^a-z]+/g, ".")}@${companyDomain()}`;
    const m = await sendMail({ to: `${d.am} <${email}>`, subject: d.subject, body: d.body, from: `Ledgerline Finance <billing@${companyDomain()}>` }, { process: "FIN-1", ref: `heads-up-${d.am}`, by: user.sub, mode: "auto", file: `heads-up-${d.am}` });
    if (m.status === "failed") continue; // not told, so not released; the reason is in the action log
    sent++;
    for (const r of d.rows) await decide({ tool: TOOL, process: HEADS_UP, item_key: r.key, status: "approved", note: `${d.am} told; may go after ${slot}`, payload: { am: d.am, at: now.toISOString(), release: slot }, decided_by: user.sub });
  }
  return { told: sent, reminders: fresh.length, release_after: fresh.length ? slot : "" };
}

/** Send every approved reminder whose account manager has had until the cut-off. */
export async function releaseDue(user: { sub: string }, now = new Date()) {
  const queued = await decisions(TOOL, RELEASE), told = await decisions(TOOL, HEADS_UP), saved = await decisions(TOOL, "FIN-1");
  const day = today();
  const out = { sent: 0, amount: 0, waiting: 0, dropped: 0, next_release: "" };
  for (const r of await collectionsQueue()) {
    const q = queued.get(r.key);
    if (q?.status !== "approved") continue;
    const s = saved.get(r.key)?.status;
    if (s && s !== "pending") { if (s !== "approved") { out.dropped++; await decide({ ...q, status: "rejected", note: `Not sent: a person set it to "${s}" before release`, decided_by: user.sub }); } continue; }
    if (r.lane !== "batch") { out.dropped++; await decide({ ...q, status: "rejected", note: `Not sent: no longer routine (${r.action})`, decided_by: user.sub }); continue; }
    const slot = r.owner ? String((told.get(r.key)?.payload as any)?.release ?? "") : "";
    if (r.owner && !slot) { out.waiting++; continue; } // its account manager hasn't been told yet
    if (slot && !isDue(slot, now)) { out.waiting++; if (!out.next_release || slot < out.next_release) out.next_release = slot; continue; }
    const mode = (q.payload as any)?.mode === "auto" ? "auto" : "approved";
    const sent = await sendMail({ to: r.billing_contact, subject: r.draft_subject, body: r.draft_body, from: billingFrom() }, { process: "FIN-1", ref: r.invoice_id, by: user.sub, mode, file: `${r.invoice_id}-${r.stage_id}` });
    if (sent.status === "failed") continue; // stays queued; the reason is in the action log
    const file = sent.file ?? sent.id ?? "";
    await decide({ tool: TOOL, process: "FIN-1", item_key: r.key, status: "approved", note: `Sent in the daily batch (${outboxMode()}) after the account manager's heads-up`, payload: { draft: { to: r.billing_contact, subject: r.draft_subject, body: r.draft_body }, batch: day, file }, decided_by: String((q.payload as any)?.by ?? user.sub) });
    out.sent++; out.amount += r.amount ?? 0;
  }
  return { ...out, amount: money(out.amount) };
}

/** Approve the batch: account managers are told now if they weren't yet; the emails go when their window closes. */
export async function approveBatch(user: { sub: string }, opts: { rows?: QueueRow[]; now?: Date; mode?: "auto" | "approved" } = {}) {
  const now = opts.now ?? new Date();
  const list = opts.rows ?? (await batch());
  const told = await headsUps(user, list, now);
  for (const r of list) await decide({ tool: TOOL, process: RELEASE, item_key: r.key, status: "approved", note: "Approved; goes out once the account manager has had until the cut-off", payload: { by: user.sub, at: now.toISOString(), mode: opts.mode ?? "approved" }, decided_by: user.sub });
  const released = await releaseDue(user, now);
  return { approved: list.length, amount: money(sum(list, (r) => r.amount)), heads_ups: told.told, sent: released.sent, waiting: released.waiting, release_after: released.next_release, outbox: today(), mode: outboxMode() };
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

export async function dailyRun(user: { sub: string } = { sub: "daily-run" }, now = new Date()) {
  const cash = await postSureCash(user);
  const tickets = await classifyTickets({ sub: user.sub, name: "Daily run", team: "finance", role: "member", allowedTools: [] }).catch((e) => ({ labelled: 0, error: String(e?.message ?? e) }));
  const earlier = await releaseDue(user, now); // approved yesterday, window now closed
  const rows = await collectionsQueue();
  const b = await batch();
  // Account managers hear first, at the run: by the cut-off the batch can go.
  const told = await headsUps(user, b, now);
  const auto = String(cfg("fin1_batch_mode") ?? "approve") === "auto";
  const sent = auto ? await approveBatch(user, { rows: b, now, mode: "auto" }) : null;
  const lane = (l: string) => rows.filter((r) => r.lane === l);
  const summary = {
    day: today(), as_of: (await data()).asOf, mode: outboxMode(), cash_posted: cash, tickets_read: tickets,
    heads_ups: { account_managers: told.told, reminders: told.reminders, release_after: told.release_after },
    batch: { reminders: b.length, amount: money(sum(b, (r) => r.amount)), sent: (sent?.sent ?? 0) + earlier.sent, queued_until_cutoff: sent?.waiting ?? 0, waiting_for_approval: auto ? 0 : b.length },
    needs_person: lane("person").length, on_hold: lane("hold").length, check_cash: lane("cash").length,
  };
  writeText(today(), "summary.json", JSON.stringify(summary, null, 2));
  return summary;
}

/** Run once a day at DAILY_RUN_AT (HH:MM, in DATA_TIMEZONE; off unless set), and release approved reminders
 *  at the account managers' cut-off (fin1_heads_up_cutoff) every day. */
export function startDailyRun() {
  if (process.env.VITEST) return;
  const at = process.env.DAILY_RUN_AT;
  let lastRun = "", lastRelease = "";
  setInterval(() => {
    const now = new Date();
    const { day, hm } = local(now);
    if (at && hm === at && lastRun !== day) { lastRun = day; dailyRun().then((s) => console.log("[finance] daily run", JSON.stringify(s))).catch((e) => console.error("[finance] daily run failed", e)); }
    if (hm === headsUpCutoff() && lastRelease !== day) { lastRelease = day; releaseDue({ sub: "daily-run" }, now).then((s) => console.log("[finance] reminders released", JSON.stringify(s))).catch((e) => console.error("[finance] release failed", e)); }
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
