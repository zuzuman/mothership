// OPS-1: the Monday digest goes out by itself (email to the heads of each team, a Slack post), or waits for one
// approval. OPS-2: a confirmed fix is written back to the systems that disagree, by these rules of record:
//   Customer name     the customer list (HubSpot company / billing) is right; Zendesk organisations and HubSpot
//                     companies spelled differently are renamed to it. Bank payer names cannot be changed: they are
//                     kept as aliases so the next payment links by itself.
//   Billing contact   HubSpot's contacts are right; QuickBooks and Stripe invoice emails follow the billing contact
//                     who is still at the firm, and a note on the one who left says why.
//   Duplicates        never merged by the app: the account manager gets a HubSpot task to merge.
// Every write goes through lib/actions (HUBSPOT_WRITE, ZENDESK_WRITE, QBO_WRITE, STRIPE_WRITE; until then a file).
import type { Hono } from "hono";
import { firstTime, hubspotWrite, notify, qboWrite, sendMail, stripeWrite, zendeskWrite, type SendResult } from "../lib/actions/index.js";
import { appLink } from "../lib/actions/notify.js";
import { data } from "../lib/data/hub.js";
import { headOf, people, person } from "../lib/people.js";
import { cfg, type ToolEnv } from "../lib/platform.js";
import { at, every, localNow } from "../lib/schedule.js";
import { getRecord, getRecords, putRecord } from "../lib/store.js";

const TOOL = "operations";
type Digest = { headline: string; what_happened: string[]; why: string[]; watch: string[]; written_by?: string };
export interface OpsDeps { digest: () => Promise<any>; write: () => Promise<Digest> }

// ---------- OPS-1 ----------
const fmtVal = (v: number | null, f: string) => (v === null || v === undefined ? "n/a" : f === "currency" ? `$${Math.round(v).toLocaleString("en-US")}` : f === "pct" ? `${Math.round(v)}%` : Math.round(v).toLocaleString("en-US"));
export async function digestMessage(deps: OpsDeps) {
  const d = await deps.digest(), w = await deps.write();
  const rows = (d.week?.rows ?? []).map((r: any) => `- ${r.metric}: ${fmtVal(r.this_week, r.format)} (7 days before: ${fmtVal(r.last_week, r.format)}${r.change === null || r.change === undefined ? "" : `, ${r.change >= 0 ? "+" : ""}${Math.round(r.change * 100)}%`})${r.why ? `. ${r.why}` : ""}`);
  const body = [w.headline, "", "What happened", ...w.what_happened.map((x) => `- ${x}`), "", "Why", ...w.why.map((x) => `- ${x}`), "", "Watch", ...w.watch.map((x) => `- ${x}`), "", `The week in numbers (${d.week?.from} to ${d.week?.to})`, ...rows, "", `All the numbers: ${appLink("/production/insights.html")}`].join("\n");
  return { week: String(d.week?.to ?? ""), subject: `Monday digest, week to ${d.week?.to}: ${w.headline}`.slice(0, 180), body, written_by: w.written_by ?? "" };
}
/** Who gets it: the setting, else the head of every team and the CEO. */
export async function digestRecipients() {
  const set = String(cfg("ops1_recipients") ?? "").split(/[,;\s]+/).filter((x) => /@/.test(x));
  if (set.length) return set.map((email) => ({ name: email, email }));
  const all = await people();
  const heads = await Promise.all(["finance", "sales", "marketing", "customer_success", "support", "operations", "engineering"].map((t) => headOf(t, all)));
  const ceo = all.find((p) => /chief executive|\bceo\b/i.test(p.title));
  return [...new Map([ceo, ...heads].filter((p): p is NonNullable<typeof p> => Boolean(p)).map((p) => [p.email, { name: p.name, email: p.email }])).values()];
}
export async function sendDigest(deps: OpsDeps, by: string, mode: "auto" | "approved", edited?: { subject?: string; body?: string }): Promise<SendResult[]> {
  const m = await digestMessage(deps);
  const to = await digestRecipients();
  const subject = edited?.subject || m.subject, body = edited?.body || m.body;
  const out: SendResult[] = [await sendMail({ to: to.map((p) => `${p.name} <${p.email}>`), subject, body }, { process: "OPS-1", ref: m.week, by, mode })];
  const channel = String(cfg("ops1_slack_channel") ?? "");
  if (channel) out.push(...await notify({ process: "OPS-1", title: subject, text: body.split("\n\nThe week in numbers")[0], channel, ref: m.week, by }));
  const sent = { at: new Date().toISOString(), by, to: to.map((p) => p.email), subject };
  // This week's, and any that were waiting for approval.
  for (const w of new Set([m.week, ...(await getRecords<{ week: string }>(TOOL, "digest-pending")).map((p) => p.week)])) await putRecord(TOOL, "digest-sent", w, { week: w, ...sent });
  return out;
}
/** Monday morning: send it (auto), or put it on Today (approve). Once a week either way. */
export async function mondayDigest(deps: OpsDeps) {
  const mode = String(cfg("ops1_send") ?? "auto");
  if (mode === "off") return { note: "off" };
  const d = await deps.digest();
  if (await getRecord(TOOL, "digest-sent", String(d.week?.to)) || !(await firstTime(`ops1-digest:${d.week?.to}:${mode}`))) return { note: "already done this week" };
  if (mode === "approve") { await putRecord(TOOL, "digest-pending", String(d.week?.to), { week: d.week?.to, at: new Date().toISOString() }); return { note: "waiting for approval" }; }
  return { sent: await sendDigest(deps, "auto", "auto") };
}

// ---------- OPS-2 ----------
export interface Write { system: string; action: string; target: string; change: string }
/** What a confirmed fix will change, by the rules of record. */
export async function fixPlan(issue: any): Promise<{ writes: Write[]; rule: string; manual: string }> {
  const hub = await data();
  const c = issue.customer_id ? hub.customer(issue.customer_id) : undefined;
  if (issue.kind === "name variants" && c) {
    const writes = (issue.items as string[]).map((v) => { const m = /^(.*) \((Zendesk|HubSpot|Bank)\)$/.exec(v); return m ? { name: m[1], sys: m[2] } : null; }).filter((x): x is { name: string; sys: string } => Boolean(x))
      .map((v) => v.sys === "Zendesk" ? { system: "zendesk", action: "rename organization", target: v.name, change: `→ ${c.name}` } : v.sys === "HubSpot" ? { system: "hubspot", action: "rename company", target: v.name, change: `→ ${c.name}` } : { system: "app", action: "save alias", target: v.name, change: `bank payer name links to ${c.name}` });
    return { writes, rule: "The customer list's name is right; Zendesk and HubSpot follow it; bank payer names become aliases", manual: "" };
  }
  if (issue.kind === "billing contact left" && c) {
    const billing = hub.contactsOf(c.customer_id).filter((x) => x.is_billing_contact);
    const left = billing.filter((x) => /left|bounce/i.test(x.status ?? "")), stay = billing.find((x) => !left.includes(x));
    if (!stay) return { writes: [], rule: "HubSpot's billing contact is right", manual: "No billing contact is still at the firm: the account manager asks for one" };
    return { writes: [
      { system: "quickbooks", action: "set invoice email", target: c.name, change: `→ ${stay.email}` },
      { system: "stripe", action: "set invoice email", target: c.name, change: `→ ${stay.email}` },
      ...left.map((x) => ({ system: "hubspot", action: "note on contact", target: x.email, change: `left the firm (${x.status}); invoices now go to ${stay.email}` })),
    ], rule: "HubSpot's billing contact is right; QuickBooks and Stripe follow it", manual: "" };
  }
  if (/unlinked|uncertain/.test(issue.kind)) return { writes: [], rule: "", manual: "Pick the customer: the name is saved as an alias so the next one links by itself (Add as alias)" };
  if (issue.kind === "possible duplicate") return { writes: [{ system: "hubspot", action: "task to merge", target: issue.detail, change: "for the account manager; the app never merges" }], rule: "Merging is a person's call", manual: "" };
  return { writes: [], rule: "", manual: "Ask the account manager to confirm the contact" };
}

export async function applyFix(issue: any, by: string): Promise<SendResult[]> {
  const hub = await data();
  const c = issue.customer_id ? hub.customer(issue.customer_id) : undefined;
  const plan = await fixPlan(issue);
  const meta = { process: "OPS-2", ref: issue.key, by, mode: "approved" as const };
  const out: SendResult[] = [];
  for (const w of plan.writes) {
    if (w.system === "zendesk") out.push(await zendeskWrite.renameOrganization(w.target, c!.name, meta));
    if (w.system === "hubspot" && w.action === "rename company") out.push(await hubspotWrite.updateCompany(w.target, { name: c!.name }, meta));
    if (w.system === "app") { await saveAlias(w.target, c!.customer_id, by); out.push({ status: "sent", channel: "app", via: "aliases", to: w.target }); }
    if (w.system === "quickbooks") out.push(await qboWrite.updateCustomer({ name: c!.name, email: w.change.replace(/^→ /, "") }, meta));
    if (w.system === "stripe") out.push(await stripeWrite.updateCustomer({ customer: c!.customer_id, name: c!.name, newEmail: w.change.replace(/^→ /, "") }, meta));
    if (w.system === "hubspot" && w.action === "note on contact") out.push(await hubspotWrite.note({ body: `Billing: ${w.change}`, contactEmail: w.target }, meta));
    if (w.system === "hubspot" && w.action === "task to merge") { const am = c ? await person(c.owner) : undefined; out.push(await hubspotWrite.task({ subject: `Possible duplicate customer: ${issue.detail}`.slice(0, 200), body: "Found by the record clean-up (OPS-2). Merge in HubSpot if it is the same firm.", ownerEmail: am?.email, companyName: c?.name }, meta)); }
  }
  if (!plan.writes.length && /billing contact/.test(issue.kind) && c) {
    const am = await person(c.owner);
    if (am) out.push(...await notify({ process: "OPS-2", title: `${c.name}: who gets the invoices?`, text: `${issue.detail}. ${plan.manual}. Reply with the right person and email.`, to: [{ name: am.name, email: am.email }], once: `ops2-ask:${issue.key}`, ref: issue.key, by }));
  }
  return out;
}

/** A name the bank (or a person) uses for a customer: linked by itself next time. */
export async function saveAlias(name: string, customerId: string, by: string) { return putRecord(TOOL, "alias", name.toLowerCase().trim(), { name, customer_id: customerId, by, at: new Date().toISOString() }); }
export const aliases = () => getRecords<{ name: string; customer_id: string }>(TOOL, "alias");

export function registerOpsAutomation(app: Hono<ToolEnv>, deps: OpsDeps, issues: () => Promise<any[]>) {
  at("ops1-monday", "OPS-1", { at: () => String(cfg("ops1_at") ?? "07:30"), days: () => [1] }, () => mondayDigest(deps));
  // Catch-up: a tool that was down at 07:30 on Monday still sends that week's digest when it comes back (once a week).
  every("ops1-monday-catchup", "OPS-1", 30, async () => {
    const n = localNow();
    return n.day === 1 && n.hm >= String(cfg("ops1_at") ?? "07:30") ? mondayDigest(deps) : { note: "not Monday after the send time" };
  });
  app.get("/ops1/message", async (c) => c.json({ ...(await digestMessage(deps)), to: await digestRecipients() }));
  app.post("/ops1/send", async (c) => { const b = await c.req.json().catch(() => ({})); return c.json(await sendDigest(deps, c.get("user").sub, "approved", { subject: b.subject, body: b.body })); });
  app.get("/ops1/pending", async (c) => {
    const sent = new Set((await getRecords<{ week: string }>(TOOL, "digest-sent")).map((x) => x.week));
    const pending = (await getRecords<{ week: string }>(TOOL, "digest-pending")).filter((p) => !sent.has(p.week));
    if (!pending.length) return c.json([]);
    const m = await digestMessage(deps), to = await digestRecipients();
    return c.json(pending.map((p) => ({ ...m, pending_week: p.week, to: to.map((x) => `${x.name} <${x.email}>`).join(", "), recipients: to.length })));
  });
  app.get("/ops2/plan/:key", async (c) => { const i = (await issues()).find((x) => x.key === c.req.param("key")); return i ? c.json(await fixPlan(i)) : c.json({ error: "not found" }, 404); });
  app.post("/ops2/fix/:key", async (c) => { const i = (await issues()).find((x) => x.key === c.req.param("key")); return i ? c.json(await applyFix(i, c.get("user").sub)) : c.json({ error: "not found" }, 404); });
  app.post("/ops2/alias/:key", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const i = (await issues()).find((x) => x.key === c.req.param("key"));
    if (!i) return c.json({ error: "not found" }, 404);
    const cid = String(b.customer_id || i.customer_id || "");
    if (!cid) return c.json({ error: "Pick the customer" }, 400);
    const name = String(b.name || i.detail.split(/ <| → |: /)[0]).trim();
    return c.json(await saveAlias(name, cid, c.get("user").sub));
  });
  app.get("/ops2/aliases", async (c) => c.json(await aliases()));
}

export const OPS1_CONFIG = [
  { key: "ops1_send", label: "OPS-1: Monday digest", type: "select", default: "auto", options: [{ value: "auto", label: "Sent by itself on Monday morning" }, { value: "approve", label: "Written on Monday; someone approves it on Today" }, { value: "off", label: "Off" }] },
  { key: "ops1_at", label: "OPS-1: send at (HH:MM, company time)", type: "text", default: "07:30" },
  { key: "ops1_recipients", label: "OPS-1: recipients (emails; empty = the head of each team and the CEO)", type: "text", default: "" },
  { key: "ops1_slack_channel", label: "OPS-1: also post in this Slack channel (e.g. #leadership; empty = no)", type: "text", default: "" },
];
