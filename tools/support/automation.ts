// Support automation (SUP-1, SUP-2, SUP-5): what runs without anyone clicking, all switchable on the
// Support tool's Settings tab, and every message logged (GET /actions/log).
//   SUP-1  SLA watch: warns the assigned agent (and the Head of Support for Enterprise) before a first-response
//          deadline passes, and again when it has passed (text message for Enterprise if allowed).
//          Out-of-hours acknowledgement: tickets that arrive outside 8am-6pm Central get an answer time and the
//          closest current help article (off / approve each / automatic).
//          Write-back: category, priority and assignee go to Zendesk (real when ZENDESK_WRITE=on).
//   SUP-2  Automatic answers: only what the SLA policy allows ("How-to questions with a matching, current help
//          article may be answered with the article"; never money, data loss or Enterprise), only when AI wrote the
//          answer from current articles with high confidence. Off until a lead switches it on.
//   SUP-5  Account managers hear about a low CSAT or NPS within minutes (Slack or email), not from the customer.
import type { Hono } from "hono";
import { notify, sendMail, writesOn, zendeskWrite, firstTime, actionLog, liveId, type SendResult } from "../lib/actions/index.js";
import { addBusinessHours, daysBetween, parse } from "../lib/clock.js";
import { data } from "../lib/data/hub.js";
import { cfg, type ToolEnv } from "../lib/platform.js";
import { headOf, person } from "../lib/people.js";
import { every, localNow } from "../lib/schedule.js";
import { decide } from "../lib/store.js";
import { routeGroup } from "./triage.js";

export interface TriageRow { ticket_id: string; customer_id: string; created_at: string; subject: string; description: string; requester: string; customer_name: string; plan: string; category: string; category_source?: string; priority: string; sensitive: boolean; after_hours: boolean; sla_hours: number; respond_by: string; route_to: string; needs_review: boolean; actual_response_h: number | null; status: string; agent_tag: string }
export interface Deps {
  triage: (onlyOpen: boolean) => Promise<TriageRow[]>;
  draftAnswer: (ticketId: string, user?: { sub: string; team: string }) => Promise<{ can_answer: boolean; reply: string; cited_articles: string[]; confidence?: number; needs_human_because?: string; source: "llm" | "rules"; stale: Set<string> }>;
  unhappy: () => Promise<{ key: string; kind: string; score: number | null; date: string; customer_id: string; customer_name: string; owner: string; plan: string; acv: number | null; text: string; days_ago: number }[]>;
  articles: (q: string) => Promise<{ article_id: string; title: string }[]>;
}

const TOOL = "support";
const isComplaintText = (s: string) => /complain|unacceptable|disaster|furious|not amused|lawyer|legal|refund|cancel/i.test(s);

/** "Now" on the systems' clock: the wall clock (company time zone) with live Zendesk, else the end of the data room's day. */
export async function nowStamp() {
  const hub = await data();
  const live = hub.reports.find((r) => r.entity === "tickets")?.source === "api";
  return live ? `${localNow().stamp}:00` : `${hub.asOf} 17:00:00`;
}
const minutesUntil = (from: string, to: string) => Math.round((parse(to).getTime() - parse(from).getTime()) / 60000);
const nameOnly = (s: string) => String(s ?? "").replace(/\s*\(.*$/, "").trim();
const articleLink = (id: string) => { const t = String(cfg("help_center_url") ?? process.env.HELP_CENTER_URL ?? ""); return t ? t.replace("{id}", id) : ""; };

/** Reply on the ticket: a public Zendesk comment when live and allowed, else an email to the requester (outbox until mail is set up). */
export async function replyOnTicket(row: { ticket_id: string; requester: string; subject: string }, body: string, meta: { process: string; by: string; mode: "auto" | "approved" }, status = "pending"): Promise<SendResult[]> {
  if (writesOn("zendesk") && liveId(row.ticket_id, "T-")) return [await zendeskWrite.updateTicket(row.ticket_id, { comment: { body, public: true }, status }, { ...meta, ref: row.ticket_id })];
  return [await sendMail({ to: row.requester, subject: `Re: ${row.subject}`, body, from: process.env.SUPPORT_FROM || undefined }, { ...meta, ref: row.ticket_id })];
}

// ---------- SUP-1 ----------
export async function slaWatch(d: Deps) {
  const now = await nowStamp();
  const warnAt = Number(cfg("sup1_warn_minutes") ?? 20);
  const open = (await d.triage(true)).filter((r) => r.actual_response_h === null && r.respond_by && daysBetween(r.created_at, now) <= 2);
  const head = await headOf("support");
  let warned = 0, breached = 0;
  for (const r of open) {
    const left = minutesUntil(now, r.respond_by);
    const limit = r.sla_hours <= 1 ? warnAt : warnAt * 3;
    const ent = /enterprise/i.test(r.plan);
    const agent = await person(nameOnly(r.route_to));
    const to = [agent, ent && head && head.name !== agent?.name ? head : undefined].filter(Boolean).map((p) => ({ name: p!.name, email: p!.email, phone: p!.phone }));
    const link = `/production/index.html?process=SUP-1&q=${encodeURIComponent(r.ticket_id)}`;
    if (left <= 0) {
      const sent = await notify({ process: "SUP-1", title: `SLA missed: ${r.ticket_id} (${r.plan})`, text: `${r.customer_name}: "${r.subject}". First response was due ${r.respond_by} (${r.sla_hours} business h). Routed to ${nameOnly(r.route_to)}.`, link, to, urgent: ent, once: `sla-breach:${r.ticket_id}`, ref: r.ticket_id });
      if (sent.length) breached++;
    } else if (left <= limit) {
      const sent = await notify({ process: "SUP-1", title: `${left} min left: ${r.ticket_id} (${r.plan})`, text: `${r.customer_name}: "${r.subject}". Answer by ${r.respond_by}.`, link, to, urgent: ent && left <= 15, once: `sla-warn:${r.ticket_id}`, ref: r.ticket_id });
      if (sent.length) warned++;
    }
  }
  return { checked: open.length, warned, breached, now };
}

export async function afterHoursCandidates(d: Deps) {
  const now = await nowStamp();
  return (await d.triage(true)).filter((r) => r.after_hours && r.actual_response_h === null && !r.sensitive && daysBetween(r.created_at, now) <= 3);
}
export async function ackDraft(d: Deps, r: TriageRow) {
  const first = String(r.requester ?? "").split("@")[0].split(/[._-]/)[0];
  const name = first ? first[0].toUpperCase() + first.slice(1) : "there";
  const art = (await d.articles(`${r.subject} ${r.description}`))[0];
  const when = r.respond_by.slice(0, 16);
  const body = [`Hi ${name},`, "",
    `Thanks for your message about "${r.subject}". Our support team works 8am to 6pm Central, Monday to Friday, so this reached us out of hours. You will hear from ${nameOnly(r.route_to) || "us"} by ${when} Central.`,
    ...(art ? ["", `In the meantime this help article may answer it: "${art.title}"${articleLink(art.article_id) ? ` ${articleLink(art.article_id)}` : ""}.`] : []),
    "", "Ledgerline Support"].join("\n");
  return { to: r.requester, subject: `Re: ${r.subject}`, body, article: art?.title ?? "" };
}
export async function sendAcks(d: Deps, mode: "auto" | "approved", by = "auto") {
  let sent = 0;
  for (const r of await afterHoursCandidates(d)) {
    if (!(await firstTime(`sup1-ack:${r.ticket_id}`))) continue;
    const dr = await ackDraft(d, r);
    const out = await replyOnTicket(r, dr.body, { process: "SUP-1", by, mode }, "open");
    if (out.some((x) => x.status !== "failed")) sent++;
  }
  return { sent };
}

export async function writeBackRouting(d: Deps) {
  if (cfg("sup1_write_back") === false) return { written: 0, note: "write-back is off" };
  const groups: Record<string, string> = { billing: String(cfg("sup1_group_billing") ?? "Billing"), technical: String(cfg("sup1_group_technical") ?? "Technical"), general: String(cfg("sup1_group_general") ?? "Support") };
  let written = 0;
  for (const r of await d.triage(true)) {
    const agent = await person(nameOnly(r.route_to));
    if (!(await firstTime(`sup1-route:${r.ticket_id}:${r.category}:${agent?.email ?? ""}`))) continue;
    await zendeskWrite.updateTicket(r.ticket_id, { tags: [`cat_${r.category}`, `triage_${(r.category_source ?? "rules").toLowerCase()}`], priority: r.priority, assigneeEmail: agent?.email, groupName: groups[routeGroup(r.category)] }, { process: "SUP-1", by: "auto", mode: "auto", ref: r.ticket_id });
    written++;
  }
  return { written };
}

// ---------- SUP-2 ----------
/** Why a ticket may not be answered without an agent (empty = the policy allows it). */
export function blockers(r: TriageRow): string[] {
  const out: string[] = [];
  if (r.category !== "how_to") out.push(`not a how-to question (${r.category})`);
  if (/enterprise/i.test(r.plan)) out.push("Enterprise account: a person reviews every reply (SLA policy)");
  if (r.sensitive) out.push("sensitive: legal, regulator, chargeback or cancellation");
  if (r.needs_review && !/enterprise/i.test(r.plan)) out.push("mentions money or data loss: a person reviews it (SLA policy)");
  if (isComplaintText(`${r.subject} ${r.description}`)) out.push("reads like a complaint");
  if (r.actual_response_h !== null) out.push("already answered");
  return out;
}
export async function autoAnswerPreview(d: Deps) {
  const rows = await d.triage(false);
  const months = new Map<string, { tickets: number; how_to: number; allowed: number }>();
  for (const r of rows) {
    const m = r.created_at.slice(0, 7), x = months.get(m) ?? { tickets: 0, how_to: 0, allowed: 0 };
    x.tickets++;
    if (r.category === "how_to") x.how_to++;
    if (!blockers({ ...r, actual_response_h: null }).length) x.allowed++;
    months.set(m, x);
  }
  const list = [...months].sort().map(([month, x]) => ({ month, ...x, share: x.tickets ? Math.round((x.allowed / x.tickets) * 1000) / 1000 : 0 }));
  const full = list.filter((x) => x.tickets >= 50);
  return { months: list, per_month: full.length ? Math.round(full.reduce((s, x) => s + x.allowed, 0) / full.length) : 0, mode: String(cfg("sup2_mode") ?? "approve"),
    note: "Tickets the SLA policy lets go out without an agent: how-to, not Enterprise, no money or data loss, not sensitive. Only those where AI also finds a matching current article are sent." };
}
export async function autoAnswer(d: Deps, opts: { force?: boolean } = {}) {
  if (String(cfg("sup2_mode") ?? "approve") !== "auto" && !opts.force) return { sent: 0, note: "automatic answers are off (Support settings: SUP-2 mode)" };
  const now = await nowStamp();
  const min = Number(cfg("sup2_min_confidence") ?? 0.8);
  let sent = 0, checked = 0, declined = 0;
  for (const r of (await d.triage(true)).filter((x) => !blockers(x).length && daysBetween(x.created_at, now) <= 3)) {
    if (!(await firstTime(`sup2-auto:${r.ticket_id}`))) continue;
    checked++;
    const a = await d.draftAnswer(r.ticket_id);
    const current = a.cited_articles.length > 0 && a.cited_articles.every((id) => !a.stale.has(id));
    if (a.source !== "llm" || !a.can_answer || !current || (a.confidence ?? 0) < min || !a.reply.trim()) { declined++; continue; }
    const out = await replyOnTicket(r, a.reply, { process: "SUP-2", by: "auto", mode: "auto" });
    if (out.some((x) => x.status === "failed")) continue;
    await decide({ tool: TOOL, process: "SUP-1", item_key: r.ticket_id, status: "approved", note: `Answered automatically from ${a.cited_articles.join(", ")} (SUP-2)`, payload: { draft: { to: r.requester, subject: `Re: ${r.subject}`, body: a.reply }, sent: out }, decided_by: "auto" });
    sent++;
  }
  return { sent, checked, left_for_agents: declined };
}
/** Automatic answers of the last 14 days, for a person to spot-check. */
export async function autoAnswered() {
  const log = await actionLog({ process: "SUP-2", limit: 300 });
  return log.filter((l) => l.mode === "auto" && l.status !== "failed").map((l) => ({ key: l.ref || l.id, ticket_id: l.ref, to: l.target, at: l.at, via: l.via, status: l.status, subject: l.summary }));
}

// ---------- SUP-5 ----------
export async function alertOwners(d: Deps) {
  if (String(cfg("sup5_am_alert") ?? "auto") === "off") return { alerted: 0, note: "off" };
  const head = await headOf("support");
  let alerted = 0;
  for (const u of (await d.unhappy()).filter((x) => x.days_ago <= 2)) {
    const am = await person(u.owner);
    const to = [am, head].filter(Boolean).map((p) => ({ name: p!.name, email: p!.email, phone: p!.phone }));
    const sent = await notify({
      process: "SUP-5", title: `${u.kind} ${u.score} from ${u.customer_name}`,
      text: `${u.plan}${u.acv ? `, $${Math.round(u.acv).toLocaleString("en-US")} a year` : ""}. They said: "${String(u.text).slice(0, 300)}". Call or reply before they tell you themselves.`,
      link: `/production/customer.html?id=${encodeURIComponent(u.customer_id)}`, to, urgent: (u.score ?? 10) <= 1 || /enterprise/i.test(u.plan), once: `sup5-am:${u.key}`, ref: u.key,
    });
    if (sent.length) alerted++;
  }
  return { alerted };
}

// ---------- wiring ----------
export function registerAutomation(app: Hono<ToolEnv>, d: Deps) {
  every("sup1-sla-watch", "SUP-1", 5, () => slaWatch(d));
  every("sup1-after-hours-ack", "SUP-1", 5, () => (String(cfg("sup1_after_hours_ack") ?? "approve") === "auto" ? sendAcks(d, "auto") : Promise.resolve({ sent: 0, note: "not automatic" })));
  every("sup1-write-back", "SUP-1", 10, () => writeBackRouting(d));
  every("sup2-auto-answer", "SUP-2", 5, () => autoAnswer(d));
  every("sup5-owner-alerts", "SUP-5", 15, () => alertOwners(d));
  app.post("/sup1/sla-check", async (c) => c.json(await slaWatch(d)));
  app.get("/sup1/after-hours", async (c) => c.json(await Promise.all((await afterHoursCandidates(d)).map(async (r) => ({ ...r, ack: await ackDraft(d, r) })))));
  app.post("/sup1/after-hours/send", async (c) => c.json(await sendAcks(d, "approved", c.get("user").sub)));
  app.post("/sup1/write-back", async (c) => c.json(await writeBackRouting(d)));
  app.get("/sup2/auto/preview", async (c) => c.json(await autoAnswerPreview(d)));
  app.get("/sup2/auto/sent", async (c) => c.json(await autoAnswered()));
  app.post("/sup2/auto/run", async (c) => c.json(await autoAnswer(d, { force: Boolean((await c.req.json().catch(() => ({}))).force) })));
  app.post("/sup5/alert-now", async (c) => c.json(await alertOwners(d)));
}

export const AUTOMATION_CONFIG = {
  sup1: [
    { key: "sup1_after_hours_ack", label: "SUP-1: out-of-hours acknowledgement", type: "select", default: "approve", options: [{ value: "off", label: "Off" }, { value: "approve", label: "Draft it; an agent approves" }, { value: "auto", label: "Send automatically" }], help: "Tells the customer when they will hear back and points to the closest current article." },
    { key: "sup1_warn_minutes", label: "SUP-1: warn this many minutes before a 1-hour deadline", type: "number", default: 20, min: 5, max: 55, help: "4-hour deadlines are warned three times earlier." },
    { key: "sup1_write_back", label: "SUP-1: write category, priority and assignee to Zendesk", type: "boolean", default: true, help: "Real only when ZENDESK_WRITE=on; until then listed in data/outbox/<day>/zendesk-changes.csv." },
    { key: "sup1_group_billing", label: "SUP-1: Zendesk group for billing", type: "text", default: "Billing" },
    { key: "sup1_group_technical", label: "SUP-1: Zendesk group for bugs and outages", type: "text", default: "Technical" },
    { key: "sup1_group_general", label: "SUP-1: Zendesk group for everything else", type: "text", default: "Support" },
    { key: "help_center_url", label: "Help centre article link ({id} = article id)", type: "text", default: "", help: "e.g. https://help.ledgerline.com/hc/en-us/articles/{id}" },
  ],
  sup2: [
    { key: "sup2_mode", label: "SUP-2: answers", type: "select", default: "approve", options: [{ value: "approve", label: "Draft; an agent sends every answer" }, { value: "auto", label: "Send policy-allowed how-to answers automatically" }], help: "Automatic only for how-to questions from Core and Growth customers, no money or data loss, when AI answers from current articles." },
    { key: "sup2_min_confidence", label: "SUP-2: minimum AI confidence to send automatically", type: "number", default: 0.8, min: 0.5, max: 1, step: 0.05 },
  ],
  sup5: [
    { key: "sup5_am_alert", label: "SUP-5: tell the account manager about a low score", type: "select", default: "auto", options: [{ value: "auto", label: "Automatically, within 15 minutes" }, { value: "off", label: "Off" }] },
  ],
};
