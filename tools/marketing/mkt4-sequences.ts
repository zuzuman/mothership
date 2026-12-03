// MKT-4, rebuilt: a sequence for each kind of firm, written with AI and approved once; the app sends it, measures
// what happens, and hands people who come back to sales.
//   Sequences  one per firm type in the ICP (law, accounting, architecture and engineering, agencies, IT services,
//              consultancies, everyone else). The three 2023 templates are imported as drafts with what is wrong with
//              them (a price, "thanks for downloading our guide", signed by "The Ledgerline Team"). AI writes new
//              versions from what firms of that type asked and how the last version did. Marketing approves the copy;
//              a price or a discount in it needs a lead.
//   Sending    approved leads (or "Enrol parked leads") get the steps on their days, Monday to Friday 9-5, at most
//              mkt4_daily_cap emails a day, each with an unsubscribe link. Stops by itself on a reply, an unsubscribe,
//              a bounce, or when the firm is back with sales. mkt4_send=off pauses everything.
//   Engagement clicks (the app's own tracked links; clicks in the first 2 minutes are mail scanners, not people),
//              replies (HubSpot inbox), unsubscribes, bounces and opens (SendGrid Event Webhook, signed), or a CSV from
//              any email tool. Opens are shown but never used to decide anything: Apple Mail opens every email itself.
//   Hand-off   a reply goes to the SDR at once (Slack/email + HubSpot task + lead status OPEN); clicks on two emails
//              come to marketing to decide.
import type { Hono } from "hono";
import { randomUUID, verify } from "node:crypto";
import { z } from "zod";
import { hubspotWrite, notify, sendMail, type SendResult } from "../lib/actions/index.js";
import { api, env } from "../lib/actions/http.js";
import { registerSystem } from "../lib/actions/registry.js";
import { data } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { people, person } from "../lib/people.js";
import { cfg, type ToolEnv } from "../lib/platform.js";
import { every } from "../lib/schedule.js";
import { getRecord, getRecords, putRecord } from "../lib/store.js";
import { readToken, signToken as token } from "../lib/signed.js";
import { Search } from "../lib/text.js";

const TOOL = "marketing";
export const SEGMENTS = ["Law firms", "Accounting firms", "Architecture and engineering", "Agencies", "IT services", "Consultancies", "General"];
const FROM_INDUSTRY: Record<string, string> = { "Law firm": "Law firms", "Accounting firm": "Accounting firms", "Architecture practice": "Architecture and engineering", "Engineering consultancy": "Architecture and engineering", "Marketing or creative agency": "Agencies", "IT services firm": "IT services", "Management consultancy": "Consultancies" };
export const TOKENS = ["first_name", "company", "sender_name", "demo_link"];

/** Firm type from what we know: the industry when the CRM has one, else the firm's name, email domain and the person's title. */
export function segmentFor(l: { industry?: string; company?: string; email?: string; job_title?: string }) {
  if (l.industry && FROM_INDUSTRY[l.industry]) return FROM_INDUSTRY[l.industry];
  const name = String(l.company ?? ""), dom = String(l.email ?? "").split("@")[1] ?? "";
  const t = `${name} ${dom.replace(/\.[a-z.]+$/, "")}`;
  if (/\b(law|legal|attorneys?|lawyers?|solicitors?|counsel|barristers?|litigation|esq)\b/i.test(t) || /law|legal/i.test(dom)) return "Law firms";
  if (/\b(cpas?|accounting|accountants?|tax|bookkeeping|audit|chartered)\b/i.test(t) || /cpa|accounting/i.test(dom)) return "Accounting firms";
  if (/\b(architect\w*|engineer\w*|structural|surveyors?|landscape|civil|mep)\b/i.test(t) || /architect|engineer/i.test(dom)) return "Architecture and engineering";
  if (/\bIT\b/.test(name) || /\b(msp|managed services|technolog(y|ies)|tech|software|cyber|cloud|networks?)\b/i.test(t)) return "IT services";
  if (/\b(agency|agencies|creative|design|media|studios?|marketing|digital|brand\w*|advertising|communications|pr|content|productions?)\b/i.test(t)) return "Agencies";
  if (/\b(consult\w*|advis\w*|strategy|management|partners)\b/i.test(t) || /consult/i.test(dom)) return "Consultancies";
  return "General";
}

// ---------- sequences ----------
export interface Step { day: number; subject: string; body: string }
export interface Sequence { id: string; segment: string; name: string; version: number; status: "draft" | "approved" | "retired" | "rejected"; steps: Step[]; source: string; notes: string[]; written_by: string; created_by: string; created_at: string; approved_by?: string; approved_at?: string }
export const sequences = () => getRecords<Sequence>(TOOL, "nurture-seq");
export const approvedFor = async (segment: string) => (await sequences()).filter((s) => s.status === "approved" && s.segment === segment).sort((a, b) => b.version - a.version)[0];

export const formatSteps = (steps: Step[]) => steps.map((s, i) => `--- Email ${i + 1} (day ${s.day}) ---\nSubject: ${s.subject}\n\n${s.body.trim()}`).join("\n\n");
export function parseSteps(text: string): Step[] {
  const parts = String(text ?? "").replace(/\r/g, "").split(/^-{3}\s*Email\s+\d+\s*\(day\s*(\d+)\)\s*-{3}\s*$/im);
  const out: Step[] = [];
  for (let i = 1; i < parts.length; i += 2) {
    const m = /^\s*Subject:\s*(.+)\n+([\s\S]*\S)\s*$/i.exec(parts[i + 1] ?? "");
    if (!m) throw new Error(`Email ${(i + 1) / 2}: start it with "Subject: ..." and write the email under it`);
    out.push({ day: Number(parts[i]), subject: m[1].trim(), body: m[2].trim() });
  }
  if (!out.length) throw new Error('No emails found: keep the "--- Email 1 (day 0) ---" lines between emails');
  if (out.some((s, i) => i && s.day <= out[i - 1].day)) throw new Error("Each email needs a later day than the one before");
  return out;
}

/** What a reviewer must know about the copy. */
export async function copyChecks(steps: Step[]) {
  const hub = await data();
  const text = steps.map((s) => `${s.subject}\n${s.body}`).join("\n");
  const out: string[] = [];
  const price = /\$\s?\d[\d,.]*(?:\s*(?:per|\/)\s*\w+(?:\s+per\s+\w+)?)?/i.exec(text);
  if (price) out.push(`States a price ("${price[0]}"): prices change, and a lead must approve it`);
  if (/download(ed|ing)? (our|the) guide/i.test(text)) out.push('Says "thanks for downloading our guide": most parked leads asked for a demo or pricing, not a guide');
  if (/the ledgerline team/i.test(text)) out.push('Signed "The Ledgerline Team": replies should reach a person, sign as {{sender_name}}');
  for (const m of text.matchAll(/\{\{\s*([a-z_]+)\s*\}\}/gi)) if (!TOKENS.includes(m[1].toLowerCase())) out.push(`Unknown merge field {{${m[1]}}}: use ${TOKENS.map((t) => `{{${t}}}`).join(", ")}`);
  steps.forEach((s, i) => { const w = s.body.split(/\s+/).length; if (w > 160) out.push(`Email ${i + 1} is ${w} words: under 120 reads on a phone`); });
  const names = hub.customers.map((c) => c.name).filter((n) => n.length > 6 && text.includes(n));
  if (names.length) out.push(`Names a customer (${names.slice(0, 3).join(", ")}): needs their written OK`);
  return [...new Set(out)];
}

/** The 2023 templates (docs/templates/nurture.md), imported once as drafts so they are reviewed before the app sends them. */
export function parseTemplates(md: string) {
  const by = new Map<string, Step[]>();
  const gap = Number(cfg("mkt4_gap_days") ?? 7);
  for (const part of md.split(/^## /m).slice(1)) {
    const h = /^(.+?) sequence, email (\d+)\s*$/im.exec(part.split("\n")[0]);
    const subj = /\*\*Subject:\*\*\s*(.+)/.exec(part);
    if (!h || !subj) continue;
    const body = part.slice(part.indexOf(subj[0]) + subj[0].length).replace(/\n-{3,}\s*$/, "").trim();
    const steps = by.get(h[1].trim()) ?? by.set(h[1].trim(), []).get(h[1].trim())!;
    steps.push({ day: (Number(h[2]) - 1) * gap, subject: subj[1].trim(), body });
  }
  return [...by].map(([name, steps]) => ({ name, steps }));
}
async function seedTemplates() {
  if ((await sequences()).length) return;
  const hub = await data();
  for (const t of parseTemplates(hub.doc("templates/nurture.md"))) {
    const segment = /law/i.test(t.name) ? "Law firms" : /agenc/i.test(t.name) ? "Agencies" : "General";
    await saveSequence({ segment, name: `${t.name} (2023 template)`, steps: t.steps, source: "template library, 2023", written_by: "people (2023)" }, "import");
  }
}
async function saveSequence(s: { segment: string; name: string; steps: Step[]; source: string; written_by: string; notes?: string[] }, by: string) {
  const version = Math.max(0, ...(await sequences()).filter((x) => x.segment === s.segment).map((x) => x.version)) + 1;
  const seq: Sequence = { id: `SEQ-${randomUUID().slice(0, 8)}`, status: "draft", version, notes: [...(s.notes ?? []), ...(await copyChecks(s.steps))], created_by: by, created_at: new Date().toISOString(), ...s };
  return putRecord(TOOL, "nurture-seq", seq.id, seq);
}

const Written = z.object({ name: z.string(), steps: z.array(z.object({ day: z.number(), subject: z.string(), body: z.string() })).min(2).max(5), notes: z.array(z.string()).default([]) });
/** A new version for a firm type: what firms of that type asked, the company facts, and how the last version did. */
export async function writeSequence(segment: string, user?: { sub: string; team: string }, brief = "") {
  if (!SEGMENTS.includes(segment)) return { error: `Firm type: one of ${SEGMENTS.join(", ")}` };
  await seedTemplates();
  const hub = await data();
  const asked = hub.leads.filter((l) => l.message && segmentFor(l) === segment && !/disqualified|duplicate/i.test(l.status)).map((l) => l.message.replace(/\S+@\S+/g, "[email]").slice(0, 300));
  const kb = new Search(hub.articles.filter((a) => a.last_updated >= "2026-03-15"), (a) => `${a.title} ${a.body}`);
  const articles = kb.search(`${segment} ${asked.slice(0, 20).join(" ")}`.slice(0, 2000), 3).map((h) => ({ title: h.item.title, text: h.item.body.slice(0, 500) }));
  const current = (await approvedFor(segment)) ?? (await sequences()).filter((s) => s.segment === segment).sort((a, b) => b.version - a.version)[0];
  const st = current ? (await stats()).sequences.find((x) => x.id === current.id) : undefined;
  const gap = Number(cfg("mkt4_gap_days") ?? 7);
  const res = await aiJson({
    process: "MKT-4", user, schema: Written, maxTokens: 2500, temperature: 0.4,
    system: "You write lead-nurture email sequences for Ledgerline, billing software for professional services firms. These people talked to us months ago and said 'not now'. Write 3 short plain-text emails (under 120 words each) for this kind of firm, each with one idea they care about and at most one link ({{demo_link}}). Use only facts from the company facts and help articles given; use their words from what firms like them asked. Merge fields allowed: {{first_name}}, {{company}}, {{sender_name}}, {{demo_link}}; sign as {{sender_name}}. Never state prices, discounts or statistics that are not given, never name a customer, never say they downloaded something. If the last version's results are given, keep what got clicks and replies and change what did not. notes: what you changed and why.",
    input: { firm_type: segment, brief, buyers: hub.doc("icp.md").slice(0, 1200), company_facts: hub.doc("company_overview.md").slice(0, 1800), what_firms_like_them_asked: asked.slice(0, 15), help_articles: articles, last_version: current ? { name: current.name, emails: current.steps, results: st?.steps ?? null } : null, days: [0, gap, gap * 2 + 2] },
    fallback: () => {
      const base = current?.steps ?? parseTemplates(hub.doc("templates/nurture.md")).find((t) => /general/i.test(t.name))?.steps ?? [];
      const noun = segment === "General" ? "firms" : segment.toLowerCase();
      return { name: `${segment}: nurture (rules)`, notes: ["Written without AI: the 2023 copy with the price, the guide line and the team sign-off taken out."],
        steps: base.map((s) => ({ day: s.day, subject: s.subject, body: s.body.replace(/Thanks for downloading our guide\.\s*/i, "You talked to us about billing a while ago, so I thought this might be useful. ").replace(/\n*P\.S\. Plans start at[^\n]*/i, "").replace(/The Ledgerline Team/g, "{{sender_name}}").replace(/\bmost (law )?firms we talk to\b/i, `most ${noun} we talk to`) })) };
    },
  });
  const steps = res.data.steps.map((s, i, a) => ({ ...s, day: i === 0 ? 0 : Math.max(s.day, (a[i - 1]?.day ?? 0) + 1) }));
  return saveSequence({ segment, name: res.data.name, steps, source: current ? `rewrite of v${current.version}` : "new", written_by: writtenBy(res), notes: res.data.notes }, user?.sub ?? "auto");
}

/** Approved copy (possibly edited in the work item) replaces the previous approved version for that firm type. */
export async function approveSequence(id: string, draft: { subject?: string; body?: string }, by: string): Promise<SendResult[]> {
  const s = await getRecord<Sequence>(TOOL, "nurture-seq", id);
  if (!s) throw new Error("sequence not found");
  const steps = draft.body?.trim() ? parseSteps(draft.body) : s.steps;
  const bad = (await copyChecks(steps)).filter((x) => /Unknown merge field/.test(x));
  if (bad.length) throw new Error(bad.join("; "));
  for (const old of (await sequences()).filter((x) => x.segment === s.segment && x.status === "approved" && x.id !== id)) await putRecord(TOOL, "nurture-seq", old.id, { ...old, status: "retired" });
  await putRecord(TOOL, "nurture-seq", s.id, { ...s, name: String(draft.subject || s.name), steps, status: "approved", approved_by: by, approved_at: new Date().toISOString(), notes: await copyChecks(steps) });
  return [{ status: "sent", channel: "app", via: "nurture sequences", to: `${s.segment} (v${s.version})` }];
}

// ---------- enrolment and sending ----------
export interface Enrolment {
  id: string; lead_id: string; email: string; name: string; company: string; job_title: string; segment: string; seq_id: string;
  status: "active" | "completed" | "replied" | "unsubscribed" | "bounced" | "stopped" | "with sales"; step: number; next_at: string;
  sent: { step: number; at: string; subject: string; status: string }[]; clicks: number; clicked_steps: number[]; opens: number; engaged: boolean;
  enrolled_by: string; enrolled_at: string; last_error?: string; reason?: string;
}
export const enrolments = () => getRecords<Enrolment>(TOOL, "nurture-enrol");
const suppressed = async (email: string) => Boolean(await getRecord(TOOL, "nurture-suppress", email.toLowerCase()));

export async function enrol(leadId: string, by: string, segment?: string): Promise<{ error: string } | Enrolment> {
  await seedTemplates();
  const hub = await data();
  const l = hub.leads.find((x) => x.lead_id === leadId);
  if (!l || !/@/.test(l.email)) return { error: "lead not found or no email" };
  if (await suppressed(l.email)) return { error: `${l.email} unsubscribed or bounced: not emailed again` };
  const prev = await getRecord<Enrolment>(TOOL, "nurture-enrol", leadId);
  if (prev && ["active", "with sales", "unsubscribed", "bounced"].includes(prev.status)) return { error: `already ${prev.status === "active" ? "in a sequence" : prev.status}` };
  const dom = l.email.split("@")[1]?.toLowerCase();
  if (hub.contacts.some((c) => c.email.toLowerCase() === l.email.toLowerCase()) || hub.customers.some((c) => c.domain && c.domain.toLowerCase() === dom)) return { error: "is a customer: account managers handle them" };
  const seg = segment || segmentFor(l);
  const seq = (await approvedFor(seg)) ?? (await approvedFor("General"));
  if (!seq) return { error: `No approved sequence for ${seg}: approve one first (Today, "Nurture sequence to approve")` };
  const e: Enrolment = { id: leadId, lead_id: leadId, email: l.email, name: `${l.first_name} ${l.last_name}`.trim(), company: l.company, job_title: l.job_title, segment: seq.segment, seq_id: seq.id, status: "active", step: 0, next_at: new Date().toISOString(), sent: [], clicks: 0, clicked_steps: [], opens: 0, engaged: false, enrolled_by: by, enrolled_at: new Date().toISOString() };
  return putRecord(TOOL, "nurture-enrol", e.id, e);
}

export async function enrolMany(rows: any[], segment: string, limit: number, by: string) {
  const out = { enrolled: 0, skipped: [] as string[] };
  const pick = rows.filter((r) => !r.already_with_sales && (segment === "all" || segmentFor(r) === segment)).sort((a, b) => Number(b.revive) - Number(a.revive) || b.icp_score - a.icp_score);
  for (const r of pick) {
    if (out.enrolled >= limit) break;
    if (await getRecord(TOOL, "nurture-enrol", r.lead_id)) continue;
    const e = await enrol(r.lead_id, by);
    if ("error" in e) { out.skipped.push(`${r.company}: ${e.error}`); if (/No approved sequence/.test(e.error)) break; } else out.enrolled++;
  }
  return out;
}

/** Monday to Friday, 9 to 5 where the company is (COMPANY_TZ). */
export function sendingHours(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: env("COMPANY_TZ") || "America/Chicago", weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(now);
  const wd = parts.find((p) => p.type === "weekday")?.value ?? "", h = Number(parts.find((p) => p.type === "hour")?.value);
  return !["Sat", "Sun"].includes(wd) && h >= 9 && h < 17;
}

// Links in nurture emails go through the app (signed, so they cannot be used to redirect anywhere else).
export { token, readToken };
/** Public address of the mothership, when there is one people outside can reach. */
export const publicBase = () => { const u = env("MOTHERSHIP_URL").replace(/\/$/, ""); return /^https?:\/\//.test(u) && !/localhost|127\.0\.0\.1/.test(u) ? u : ""; };
export function trackLinks(body: string, enrolId: string, step: number) {
  const base = publicBase();
  if (!base) return body;
  return body.replace(/https?:\/\/[^\s)>\]]+[^\s)>\].,;:!?]/g, (u) => `${base}/api/public/marketing/public/r/${token([enrolId, step, u])}`);
}
const unsubLink = (enrolId: string) => (publicBase() ? `${publicBase()}/api/public/marketing/public/u/${token([enrolId, "u"])}` : "");

async function sender() {
  const all = await people();
  const want = String(cfg("mkt4_sender") ?? "");
  return (want ? await person(want, all) : undefined) ?? all.find((p) => /demand gen/i.test(p.title)) ?? all.find((p) => p.team === "marketing");
}

export async function sendStep(e: Enrolment, now = new Date()): Promise<SendResult> {
  let seq = await getRecord<Sequence>(TOOL, "nurture-seq", e.seq_id);
  if (seq?.status !== "approved") seq = await approvedFor(e.segment);
  if (!seq) return { status: "skipped", channel: "email", via: "none", error: `no approved ${e.segment} sequence` };
  const step = seq.steps[e.step];
  if (!step) { await putRecord(TOOL, "nurture-enrol", e.id, { ...e, status: "completed" }); return { status: "skipped", channel: "email", via: "none", error: "sequence finished" }; }
  const me = await sender();
  const vals: Record<string, string> = { first_name: e.name.split(" ")[0] || "there", company: e.company || "your firm", sender_name: me?.name ?? "Ledgerline", demo_link: String(cfg("mkt4_demo_link") || "https://ledgerline.io/book-a-demo") };
  const fill = (s: string) => s.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, k) => vals[k.toLowerCase()] ?? m);
  const subject = fill(step.subject), text = fill(step.body);
  if (/\{\{[^}]*\}\}/.test(subject + text)) {
    await putRecord(TOOL, "nurture-enrol", e.id, { ...e, last_error: "a merge field is not filled" });
    return { status: "skipped", channel: "email", via: "none", error: "a merge field is not filled" };
  }
  const unsub = unsubLink(e.id);
  const footer = `\n\n--\n${String(cfg("mkt4_footer") || "You get these because you talked to Ledgerline about billing.")} ${unsub ? `Unsubscribe: ${unsub}` : 'Reply "stop" and we will not email you again.'}`;
  const r = await sendMail({ to: `${e.name} <${e.email}>`, subject, body: trackLinks(text, e.id, e.step + 1) + footer, from: me ? `${me.name} <${me.email}>` : undefined, headers: unsub ? { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : undefined },
    { process: "MKT-4", ref: `${e.id}#${e.step + 1}`, by: "auto", mode: "auto" });
  if (r.status === "failed") { await putRecord(TOOL, "nurture-enrol", e.id, { ...e, last_error: r.error }); return r; }
  await hubspotWrite.logEmail({ subject, body: text, to: e.email, from: me?.email }, { process: "MKT-4", ref: `${e.id}#${e.step + 1}`, by: "auto", mode: "auto" }).catch(() => null);
  const next = seq.steps[e.step + 1];
  await putRecord(TOOL, "nurture-enrol", e.id, { ...e, seq_id: seq.id, step: e.step + 1, sent: [...e.sent, { step: e.step + 1, at: now.toISOString(), subject, status: r.status }], next_at: next ? new Date(now.getTime() + (next.day - step.day) * 864e5).toISOString() : "", status: next ? "active" : "completed", last_error: "" });
  return r;
}

/** The job (every 15 minutes): replies first, then due emails within the daily cap. */
export async function runSequences(parked: () => Promise<any[]>, now = new Date()) {
  if (String(cfg("mkt4_send") ?? "on") === "off") return { sent: 0, note: "paused (mkt4_send=off)" };
  const replies = await pollReplies().catch(() => 0);
  if (!sendingHours(now)) return { sent: 0, replies, note: "outside sending hours" };
  const day = now.toISOString().slice(0, 10), cap = Number(cfg("mkt4_daily_cap") ?? 50);
  let all = await enrolments();
  if (String(cfg("mkt4_auto_enrol") ?? "off") === "on" && !(await getRecord(TOOL, "nurture-auto-enrol", day))) {
    await putRecord(TOOL, "nurture-auto-enrol", day, { day });
    await enrolMany(await parked(), "all", Number(cfg("mkt4_auto_enrol_per_day") ?? 20), "auto");
    all = await enrolments();
  }
  let today = all.reduce((n, e) => n + e.sent.filter((s) => s.at.startsWith(day)).length, 0), sent = 0;
  for (const e of all.filter((x) => x.status === "active" && x.next_at && x.next_at <= now.toISOString()).sort((a, b) => a.next_at.localeCompare(b.next_at))) {
    if (today >= cap) break;
    if (await backWithSales(e)) { await putRecord(TOOL, "nurture-enrol", e.id, { ...e, status: "with sales", reason: "the firm is back with sales" }); continue; }
    const r = await sendStep(e, now);
    if (r.status === "sent" || r.status === "dry-run") { sent++; today++; }
  }
  return { sent, replies, today, cap };
}
async function backWithSales(e: Enrolment) {
  const hub = await data();
  const dom = e.email.split("@")[1]?.toLowerCase() ?? "";
  return hub.opportunities.some((o) => !/closed/i.test(o.stage) && o.account_name.toLowerCase() === e.company.toLowerCase())
    || hub.leads.some((l) => l.lead_id !== e.lead_id && l.email.split("@")[1]?.toLowerCase() === dom && !/gmail|outlook|yahoo|hotmail/i.test(dom) && l.created_at > e.enrolled_at && /working|qualified|converted/i.test(l.status));
}

// ---------- engagement ----------
export type EngType = "click" | "reply" | "bounce" | "unsubscribe" | "open" | "spam";
export interface EngEvent { id: string; enrol_id: string; email: string; type: EngType; at: string; step: number; seq_id: string; detail: string; source: string; suspect: boolean }
export const events = () => getRecords<EngEvent>(TOOL, "nurture-event");
const SCANNER = /bot|scan|proofpoint|mimecast|barracuda|safelinks|microsoft office|python|curl|wget|headless|preview/i;

export async function recordEvent(x: { enrolId?: string; email?: string; type: EngType; at?: string; step?: number; detail?: string; source: string; ua?: string; dedupe?: string }) {
  const all = await enrolments();
  const e = x.enrolId ? all.find((y) => y.id === x.enrolId) : all.filter((y) => y.email.toLowerCase() === String(x.email ?? "").toLowerCase()).sort((a, b) => b.enrolled_at.localeCompare(a.enrolled_at))[0];
  if (!e) return null;
  const at = x.at ?? new Date().toISOString();
  const step = x.step ?? (e.sent.filter((s) => s.at <= at).at(-1)?.step ?? e.sent.length);
  const sentAt = e.sent.find((s) => s.step === step)?.at;
  // Mail scanners open every link within seconds of delivery; people do not.
  const lag = sentAt ? Date.parse(at) - Date.parse(sentAt) : -1;
  const suspect = x.type === "click" && ((lag >= 0 && lag < 120_000) || SCANNER.test(x.ua ?? ""));
  const id = x.dedupe ? `${e.id}:${x.dedupe}` : `${e.id}:${x.type}:${step}:${at}`;
  if (await getRecord(TOOL, "nurture-event", id)) return null;
  const ev: EngEvent = { id, enrol_id: e.id, email: e.email, type: x.type, at, step, seq_id: e.seq_id, detail: String(x.detail ?? "").slice(0, 300), source: x.source, suspect };
  await putRecord(TOOL, "nurture-event", id, ev);
  const upd: Enrolment = { ...e };
  if (x.type === "unsubscribe" || x.type === "spam" || x.type === "bounce") {
    upd.status = x.type === "bounce" ? "bounced" : "unsubscribed";
    await putRecord(TOOL, "nurture-suppress", e.email.toLowerCase(), { email: e.email, why: x.type, at });
  }
  if (x.type === "open") upd.opens = (e.opens ?? 0) + 1;
  if (x.type === "click" && !suspect) {
    upd.clicks = (e.clicks ?? 0) + 1;
    upd.clicked_steps = [...new Set([...(e.clicked_steps ?? []), step])];
    if (upd.clicked_steps.length >= Number(cfg("mkt4_clicks_to_handoff") ?? 2)) upd.engaged = true;
  }
  if (x.type === "reply" && ["active", "completed"].includes(e.status)) {
    upd.status = "replied";
    await putRecord(TOOL, "nurture-enrol", e.id, upd);
    if (String(cfg("mkt4_handoff") ?? "auto") === "auto") await handoff(e.lead_id, `replied to nurture email ${step}`, "auto");
    return ev;
  }
  await putRecord(TOOL, "nurture-enrol", e.id, upd);
  return ev;
}

/** Back to sales: the SDR is told (Slack/email), gets a HubSpot task, and the lead is OPEN again. Emails stop. */
export async function handoff(leadId: string, why: string, by: string): Promise<SendResult[]> {
  const hub = await data();
  const l = hub.leads.find((x) => x.lead_id === leadId);
  const e = await getRecord<Enrolment>(TOOL, "nurture-enrol", leadId);
  const email = e?.email ?? l?.email ?? "", name = e?.name ?? `${l?.first_name ?? ""} ${l?.last_name ?? ""}`.trim(), company = e?.company ?? l?.company ?? "";
  if (!email) throw new Error("lead not found");
  const all = await people();
  const sdr = (l?.owner ? await person(l.owner, all) : undefined) ?? all.find((p) => /SDR|Sales Development/i.test(p.title));
  const meta = { process: "MKT-4", ref: leadId, by, mode: by === "auto" ? "auto" as const : "approved" as const };
  const out: SendResult[] = [];
  if (sdr) out.push(...await notify({ process: "MKT-4", title: `Back from nurture: ${name}${company ? ` (${company})` : ""}`, text: `${why}. ${e?.sent.length ? `Got ${e.sent.length} nurture email(s); clicked ${e.clicks ?? 0} link(s).` : ""} Lead ${leadId}, ${email}.`, to: [{ name: sdr.name, email: sdr.email }], once: `mkt4-handoff:${leadId}`, ref: leadId, by }));
  out.push(await hubspotWrite.task({ subject: `Call ${name || email}: back from nurture`, body: why, ownerEmail: sdr?.email, contactEmail: email, priority: "HIGH" }, meta));
  out.push(await hubspotWrite.upsertContact({ email, hs_lead_status: "OPEN", ...(sdr ? { ownerEmail: sdr.email } : {}) }, meta));
  if (e) await putRecord(TOOL, "nurture-enrol", e.id, { ...e, status: "with sales", reason: why, engaged: false });
  return out;
}

/** Replies the sender's inbox logged in HubSpot (needs HUBSPOT_TOKEN with sales-email-read). */
export async function pollReplies() {
  if (!env("HUBSPOT_TOKEN")) return 0;
  const live = (await enrolments()).filter((e) => e.sent.length && ["active", "completed"].includes(e.status));
  if (!live.length) return 0;
  const since = live.map((e) => e.sent[0].at).sort()[0];
  const r = await api("POST", "https://api.hubapi.com/crm/v3/objects/emails/search", { headers: { Authorization: `Bearer ${env("HUBSPOT_TOKEN")}` }, json: {
    filterGroups: [{ filters: [{ propertyName: "hs_email_direction", operator: "EQ", value: "INCOMING_EMAIL" }, { propertyName: "hs_timestamp", operator: "GTE", value: String(Date.parse(since)) }] }],
    properties: ["hs_email_from_email", "hs_timestamp", "hs_email_subject"], sorts: [{ propertyName: "hs_timestamp", direction: "DESCENDING" }], limit: 100 } });
  let n = 0;
  for (const m of r.results ?? []) {
    const from = String(m.properties?.hs_email_from_email ?? "").toLowerCase(), at = new Date(m.properties?.hs_timestamp ?? Date.now()).toISOString();
    const e = live.find((x) => x.email.toLowerCase() === from && x.sent[0].at <= at);
    if (e && await recordEvent({ enrolId: e.id, type: "reply", at, detail: String(m.properties?.hs_email_subject ?? ""), source: "HubSpot inbox", dedupe: `reply:hs-${m.id}` })) n++;
  }
  return n;
}

/** SendGrid's signed Event Webhook: ECDSA over timestamp + raw body (SENDGRID_WEBHOOK_PUBLIC_KEY from SendGrid's settings). */
export function verifySendgrid(raw: string, signature: string, timestamp: string, key = env("SENDGRID_WEBHOOK_PUBLIC_KEY")) {
  if (!key || !signature || !timestamp) return false;
  // A replayed request: SendGrid signs each delivery with its own time.
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 3600) return false;
  const pem = key.includes("BEGIN") ? key : `-----BEGIN PUBLIC KEY-----\n${key.replace(/\s+/g, "").match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----`;
  try { return verify("sha256", Buffer.from(timestamp + raw), { key: pem, dsaEncoding: "der" }, Buffer.from(signature, "base64")); } catch { return false; }
}
const SG: Record<string, EngType> = { open: "open", click: "click", bounce: "bounce", dropped: "bounce", spamreport: "spam", unsubscribe: "unsubscribe", group_unsubscribe: "unsubscribe" };
export async function sendgridEvents(list: any[]) {
  let n = 0;
  for (const ev of Array.isArray(list) ? list : []) {
    const type = SG[String(ev.event)];
    if (!type || (ev.process && ev.process !== "MKT-4")) continue;
    const [enrolId, step] = String(ev.ref ?? "").split("#");
    const at = new Date(Number(ev.timestamp ?? 0) * 1000 || Date.now()).toISOString();
    if (await recordEvent({ enrolId: enrolId || undefined, email: ev.email, type, at, step: step ? Number(step) : undefined, detail: ev.url ?? ev.reason ?? "", source: "SendGrid", ua: ev.useragent, dedupe: ev.sg_event_id ? `sg:${ev.sg_event_id}` : undefined })) n++;
  }
  return n;
}

/** Any email tool's export: one row per event (email, event, date) or one row per person (email, opened, clicked, replied...). */
export async function importEngagement(csv: string) {
  const { parse } = await import("csv-parse/sync");
  const rows = parse(csv.replace(/^﻿/, ""), { columns: true, skip_empty_lines: true, relax_column_count: true }) as Record<string, string>[];
  const col = (r: Record<string, string>, re: RegExp) => Object.entries(r).find(([k]) => re.test(k.toLowerCase().trim()))?.[1]?.trim() ?? "";
  const norm = (v: string): EngType | null => (/click/i.test(v) ? "click" : /repl/i.test(v) ? "reply" : /bounce|dropped|undeliver/i.test(v) ? "bounce" : /unsub|opt.?out/i.test(v) ? "unsubscribe" : /spam/i.test(v) ? "spam" : /open/i.test(v) ? "open" : null);
  let n = 0, unmatched = 0;
  for (const r of rows) {
    const email = col(r, /^(email|e-mail|recipient|email address|contact email)$/);
    if (!/@/.test(email)) continue;
    const date = col(r, /^(date|timestamp|time|event date|created|occurred)/);
    const at = date && Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() : undefined;
    const ev = col(r, /^(event|type|activity|event type)$/);
    const types = ev ? [norm(ev)] : (["opened", "clicked", "replied", "bounced", "unsubscribed"] as const).filter((k) => /^(yes|y|true|1|\d{4}-)/i.test(col(r, new RegExp(`^${k}`)))).map((k) => norm(k));
    for (const t of types.filter((x): x is EngType => Boolean(x))) {
      const done = await recordEvent({ email, type: t, at, source: "import", dedupe: `imp:${t}:${email.toLowerCase()}:${at ?? ""}` });
      if (done) n++; else unmatched++;
    }
  }
  return { events: n, not_matched: unmatched };
}

export async function stats() {
  const [seqs, ens, evs] = [await sequences(), await enrolments(), (await events()).filter((e) => !e.suspect)];
  const uniq = (xs: EngEvent[], t: EngType, step?: number) => new Set(xs.filter((e) => e.type === t && (step === undefined || e.step === step)).map((e) => e.enrol_id)).size;
  const rate = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);
  const rows = seqs.filter((s) => s.status !== "rejected").map((s) => {
    const en = ens.filter((e) => e.seq_id === s.id), ev = evs.filter((e) => e.seq_id === s.id);
    const steps = s.steps.map((st, i) => { const sent = en.filter((e) => e.sent.some((x) => x.step === i + 1)).length; return { email: i + 1, day: st.day, subject: st.subject, sent, clicked: uniq(ev, "click", i + 1), replied: uniq(ev, "reply", i + 1), click_rate: rate(uniq(ev, "click", i + 1), sent), reply_rate: rate(uniq(ev, "reply", i + 1), sent) }; });
    const sent = en.filter((e) => e.sent.length).length;
    return { id: s.id, segment: s.segment, name: s.name, version: s.version, status: s.status, enrolled: en.length, active: en.filter((e) => e.status === "active").length, reached: sent,
      clicked: uniq(ev, "click"), replied: uniq(ev, "reply"), opened: uniq(ev, "open"), unsubscribed: uniq(ev, "unsubscribe") + uniq(ev, "spam"), bounced: uniq(ev, "bounce"), with_sales: en.filter((e) => e.status === "with sales").length,
      click_rate: rate(uniq(ev, "click"), sent), reply_rate: rate(uniq(ev, "reply"), sent), unsubscribe_rate: rate(uniq(ev, "unsubscribe") + uniq(ev, "spam"), sent), steps };
  });
  const reached = ens.filter((e) => e.sent.length).length;
  return { enrolled: ens.length, active: ens.filter((e) => e.status === "active").length, emails_sent: ens.reduce((n, e) => n + e.sent.length, 0), reached,
    clicked: uniq(evs, "click"), replied: uniq(evs, "reply"), with_sales: ens.filter((e) => e.status === "with sales").length, unsubscribed: ens.filter((e) => e.status === "unsubscribed").length, bounced: ens.filter((e) => e.status === "bounced").length,
    click_rate: rate(uniq(evs, "click"), reached), reply_rate: rate(uniq(evs, "reply"), reached), drafts: seqs.filter((s) => s.status === "draft").length, sequences: rows };
}

const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}button{font:inherit;padding:.6rem 1.2rem;border-radius:6px;border:1px solid #888;background:#fff;cursor:pointer}</style></head><body>${body}</body></html>`;

export function registerSequences(app: Hono<ToolEnv>, parked: () => Promise<any[]>) {
  every("mkt4-sequences", "MKT-4", 15, () => runSequences(parked));
  app.get("/mkt4/sequences", async (c) => { await seedTemplates(); const s = c.req.query("status"); const st = await stats(); return c.json((await sequences()).filter((x) => !s || x.status === s).sort((a, b) => a.segment.localeCompare(b.segment) || b.version - a.version).map((x) => ({ ...x, text: formatSteps(x.steps), emails: x.steps.length, days: x.steps.map((y) => y.day).join(", "), results: st.sequences.find((y) => y.id === x.id) ?? null }))); });
  app.post("/mkt4/sequences/write", async (c) => { const b = await c.req.json().catch(() => ({})); const r = await writeSequence(String(b.segment ?? ""), c.get("user"), String(b.brief ?? "")); return "error" in r ? c.json(r, 400) : c.json(r, 201); });
  app.post("/mkt4/sequences/:id/reject", async (c) => { const s = await getRecord<Sequence>(TOOL, "nurture-seq", c.req.param("id")); if (!s) return c.json({ error: "not found" }, 404); return c.json(await putRecord(TOOL, "nurture-seq", s.id, { ...s, status: "rejected" })); });
  app.post("/mkt4/sequences/:id/retire", async (c) => { const s = await getRecord<Sequence>(TOOL, "nurture-seq", c.req.param("id")); if (!s) return c.json({ error: "not found" }, 404); return c.json(await putRecord(TOOL, "nurture-seq", s.id, { ...s, status: "retired" })); });
  app.post("/mkt4/enrol", async (c) => { const b = await c.req.json().catch(() => ({})); const r = await enrol(String(b.lead_id ?? ""), c.get("user").sub, b.segment ? String(b.segment) : undefined); return "error" in r ? c.json(r, 400) : c.json(r, 201); });
  app.post("/mkt4/enrol-bulk", async (c) => { const b = await c.req.json().catch(() => ({})); return c.json(await enrolMany(await parked(), String(b.segment || "all"), Math.min(500, Number(b.limit) || 25), c.get("user").sub)); });
  app.post("/mkt4/handoff/:lead", async (c) => { const b = await c.req.json().catch(() => ({})); try { return c.json(await handoff(c.req.param("lead"), String(b.why || "marketing handed it to sales"), c.get("user").sub)); } catch (e) { return c.json({ error: String((e as Error).message) }, 404); } });
  app.get("/mkt4/enrolments", async (c) => { const s = c.req.query("status"), g = c.req.query("segment"); return c.json((await enrolments()).filter((e) => (!s || e.status === s) && (!g || e.segment === g)).sort((a, b) => b.enrolled_at.localeCompare(a.enrolled_at)).map((e) => ({ ...e, emails_sent: e.sent.length, last_sent: e.sent.at(-1)?.at ?? "" }))); });
  app.get("/mkt4/engaged", async (c) => c.json((await enrolments()).filter((e) => e.engaged && ["active", "completed"].includes(e.status))));
  app.post("/mkt4/enrolments/:id/stop", async (c) => { const e = await getRecord<Enrolment>(TOOL, "nurture-enrol", c.req.param("id")); if (!e) return c.json({ error: "not found" }, 404); return c.json(await putRecord(TOOL, "nurture-enrol", e.id, { ...e, status: "stopped", engaged: false, reason: `stopped by ${c.get("user").sub}` })); });
  app.post("/mkt4/enrolments/:id/replied", async (c) => c.json(await recordEvent({ enrolId: c.req.param("id"), type: "reply", source: `marked by ${c.get("user").sub}` }) ?? { error: "not found or already recorded" }));
  app.post("/mkt4/engagement/import", async (c) => { const b = await c.req.json().catch(() => ({})); const csv = typeof b.file === "object" && b.file?.text ? String(b.file.text) : String(b.csv ?? ""); if (!csv.trim()) return c.json({ error: "Choose the export (CSV)" }, 400); return c.json(await importEngagement(csv)); });
  app.get("/mkt4/stats", async (c) => c.json(await stats()));
  app.post("/mkt4/run", async (c) => c.json(await runSequences(parked)));
  // Public (no account): tracked links, unsubscribe, SendGrid events. Reached through the mothership's /api/public/marketing/...
  app.get("/public/r/:t", async (c) => {
    const t = readToken<[string, number, string]>(c.req.param("t"));
    if (!t || !/^https?:\/\//.test(t[2])) return c.html(page("Link not found", "<p>This link is not valid.</p>"), 404);
    await recordEvent({ enrolId: t[0], type: "click", step: t[1], detail: t[2], source: "tracked link", ua: c.req.header("user-agent") }).catch(() => null);
    return c.redirect(t[2], 302);
  });
  app.get("/public/u/:t", (c) => readToken(c.req.param("t")) ? c.html(page("Unsubscribe", `<h1>Stop these emails?</h1><p>You will not get any more of these emails from Ledgerline.</p><form method="post"><button type="submit">Unsubscribe</button></form>`)) : c.html(page("Link not found", "<p>This link is not valid.</p>"), 404));
  app.post("/public/u/:t", async (c) => {
    const t = readToken<[string, string]>(c.req.param("t"));
    if (!t) return c.html(page("Link not found", "<p>This link is not valid.</p>"), 404);
    await recordEvent({ enrolId: t[0], type: "unsubscribe", source: "unsubscribe link", dedupe: "unsubscribe" });
    return c.html(page("Unsubscribed", "<h1>Done</h1><p>You will not get these emails again.</p>"));
  });
  app.post("/public/sendgrid-events", async (c) => {
    if (!env("SENDGRID_WEBHOOK_PUBLIC_KEY")) return c.json({ error: "not set up" }, 503);
    const raw = await c.req.text();
    if (!verifySendgrid(raw, c.req.header("x-twilio-email-event-webhook-signature") ?? "", c.req.header("x-twilio-email-event-webhook-timestamp") ?? "")) return c.json({ error: "bad signature" }, 401);
    try { return c.json({ recorded: await sendgridEvents(JSON.parse(raw)) }); } catch { return c.json({ error: "not JSON" }, 400); }
  });
}
registerSystem({ name: "SendGrid events (nurture opens, clicks, bounces)", configured: () => Boolean(env("SENDGRID_WEBHOOK_PUBLIC_KEY")), needs: "SENDGRID_WEBHOOK_PUBLIC_KEY (SendGrid → Mail Settings → Signed Event Webhook), webhook URL <MOTHERSHIP_URL>/api/public/marketing/public/sendgrid-events" });

export const MKT4_PUBLIC = ["/public/r/*", "/public/u/*", "/public/sendgrid-events"];
export const MKT4_CONFIG = [
  { key: "mkt4_send", label: "MKT-4: send nurture emails", type: "select", default: "on", options: [{ value: "on", label: "On: approved sequences go to enrolled leads by themselves" }, { value: "off", label: "Paused: nothing is sent" }] },
  { key: "mkt4_daily_cap", label: "MKT-4: most nurture emails a day", type: "number", default: 50, min: 1, max: 2000 },
  { key: "mkt4_auto_enrol", label: "MKT-4: enrol parked leads by themselves", type: "select", default: "off", options: [{ value: "off", label: "No: marketing enrols them" }, { value: "on", label: "Yes: the best parked leads every morning" }] },
  { key: "mkt4_auto_enrol_per_day", label: "MKT-4: leads to enrol a day (when by themselves)", type: "number", default: 20, min: 1, max: 500 },
  { key: "mkt4_handoff", label: "MKT-4: when someone replies", type: "select", default: "auto", options: [{ value: "auto", label: "Hand to the SDR at once (Slack/email + HubSpot task)" }, { value: "approve", label: "Show it to marketing first" }] },
  { key: "mkt4_clicks_to_handoff", label: "MKT-4: clicks on this many different emails = interested", type: "number", default: 2, min: 1, max: 5 },
  { key: "mkt4_gap_days", label: "MKT-4: days between emails (2023 templates)", type: "number", default: 7, min: 1, max: 60 },
  { key: "mkt4_demo_link", label: "MKT-4: demo link ({{demo_link}})", type: "text", default: "https://ledgerline.io/book-a-demo" },
  { key: "mkt4_sender", label: "MKT-4: sender (email of a person on the team; empty = demand gen)", type: "text", default: "" },
  { key: "mkt4_footer", label: "MKT-4: footer (why they get it; the unsubscribe link is added)", type: "text", default: "You get these because you talked to Ledgerline about billing." },
];
export const MKT4_WORKSPACE = {
  title: "Nurture sequences", link: "Sequences and engagement",
  description: "A sequence for each kind of firm, approved once, sent by the app on business days, stopped by a reply, an unsubscribe or a bounce. Replies go to the SDR at once.",
  sections: [
    { type: "kpis", source: "/mkt4/stats", items: [{ key: "enrolled", label: "Enrolled" }, { key: "active", label: "In a sequence" }, { key: "emails_sent", label: "Emails sent" }, { key: "click_rate", label: "Clicked (%)" }, { key: "reply_rate", label: "Replied (%)", tone: "green" }, { key: "with_sales", label: "Back with sales", tone: "green" }, { key: "unsubscribed", label: "Unsubscribed" }, { key: "drafts", label: "Sequences to approve", tone: "yellow" }] },
    { type: "row", sections: [
      { type: "action", title: "Write a sequence with AI", label: "Write it", method: "POST", path: "/mkt4/sequences/write", result: "toast", successMessage: "Written: approve it on Today", refresh: "all",
        description: "From what firms of that type asked us, the help centre and how the last version did. Nothing is sent until it is approved.",
        fields: [{ key: "segment", label: "Firm type", type: "select", required: true, options: SEGMENTS }, { key: "brief", label: "Anything to say or avoid", type: "textarea", rows: 2 }] },
      { type: "action", title: "Enrol parked leads", label: "Enrol", method: "POST", path: "/mkt4/enrol-bulk", result: "toast", successMessage: "{enrolled} enrolled", refresh: "all",
        description: "The best parked leads first (came back, then ICP score). Not customers, not with sales, not unsubscribed.",
        fields: [{ key: "segment", label: "Firm type", type: "select", options: ["all", ...SEGMENTS], default: "all" }, { key: "limit", label: "How many", type: "number", default: 25, min: 1, max: 500 }] },
      { type: "action", title: "Import engagement", label: "Import", method: "POST", path: "/mkt4/engagement/import", result: "toast", successMessage: "{events} events recorded ({not_matched} not in a sequence)", refresh: "all",
        description: "Opens, clicks, replies, bounces or unsubscribes exported from HubSpot, Mailchimp or any email tool (CSV).", fields: [{ key: "file", label: "Export (CSV)", type: "file", accept: ".csv", required: true }] },
    ] },
    { type: "table", title: "Sequences", source: "/mkt4/sequences", rowKey: "id", search: false,
      columns: [{ key: "segment", label: "Firm type" }, { key: "name", label: "Name", truncate: true }, { key: "version", label: "v", format: "number" }, { key: "status", label: "Status", badge: { approved: "green", draft: "yellow", retired: "", rejected: "red" } }, { key: "emails", label: "Emails", format: "number" }, { key: "days", label: "Days" }, { key: "results.reached", label: "Reached", format: "number" }, { key: "results.click_rate", label: "Clicked %", format: "decimal" }, { key: "results.reply_rate", label: "Replied %", format: "decimal" }, { key: "written_by", label: "By" }],
      detail: { title: "{segment} v{version}", blocks: [{ path: "", fields: ["name", "status", "source", "notes", "approved_by", "approved_at"] }, { title: "Emails", path: "text", format: "text" }, { title: "Results by email", path: "results.steps" }] },
      rowActions: [{ label: "Rewrite with AI", method: "POST", path: "/mkt4/sequences/write", body: { segment: "{segment}" }, result: "toast", successMessage: "New version written: approve it on Today", refresh: "all" }, { label: "Retire", method: "POST", path: "/mkt4/sequences/{id}/retire", result: "toast", successMessage: "Retired", refresh: "all", variant: "danger" }] },
    { type: "table", title: "People in sequences", source: "/mkt4/enrolments", rowKey: "id", filters: [{ param: "status", label: "Status", options: ["active", "completed", "replied", "with sales", "unsubscribed", "bounced", "stopped"] }, { param: "segment", label: "Firm type", options: SEGMENTS }],
      columns: [{ key: "company", label: "Firm", truncate: true }, { key: "name", label: "Name" }, { key: "segment", label: "Firm type" }, { key: "status", label: "Status", badge: { active: "blue", completed: "", replied: "green", "with sales": "green", unsubscribed: "", bounced: "red", stopped: "" } }, { key: "emails_sent", label: "Sent", format: "number" }, { key: "clicks", label: "Clicks", format: "number" }, { key: "next_at", label: "Next email", format: "datetime" }, { key: "last_error", label: "Problem", truncate: true }],
      rowActions: [{ label: "They replied", method: "POST", path: "/mkt4/enrolments/{id}/replied", result: "toast", successMessage: "Recorded", refresh: "all" }, { label: "Hand to sales", method: "POST", path: "/mkt4/handoff/{lead_id}", result: "toast", successMessage: "Handed to sales", refresh: "all" }, { label: "Stop emails", method: "POST", path: "/mkt4/enrolments/{id}/stop", result: "toast", successMessage: "Stopped", refresh: "all", variant: "danger" }] },
  ],
};
