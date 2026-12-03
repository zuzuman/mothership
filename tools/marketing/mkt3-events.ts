// MKT-3, rebuilt around who was actually there.
//   Import    the attendee report of any webinar platform (Zoom, ON24, GoTo, Teams, HubSpot: CSV, columns found by
//             name, one person per row even when Zoom lists every re-join), or straight from Zoom or ON24 by event id.
//   Segments  stayed to the end, left early, joined for most of it, registered but never came, never got the
//             invitation (bounced, unsubscribed, not delivered), and who asked a question; customers and open deals
//             are marked so sales and account managers are not surprised.
//   Follow-up one email per person, written for their segment (and their question), out within a business day:
//             approved per person, or sent by itself when the setting says so. Engaged prospects go to the SDR with a
//             HubSpot task; customers go to their account manager; bounced addresses become a task to find a new one.
import type { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { firstTime, hubspotWrite, notify, sendMail, type SendResult } from "../lib/actions/index.js";
import { api, env } from "../lib/actions/http.js";
import { registerSystem } from "../lib/actions/registry.js";
import { data } from "../lib/data/hub.js";
import { aiJson, writtenBy } from "../lib/llm.js";
import { person, people } from "../lib/people.js";
import { cfg, type ToolEnv } from "../lib/platform.js";
import { every } from "../lib/schedule.js";
import { getRecord, getRecords, putRecord } from "../lib/store.js";
import { domainOf } from "../lib/text.js";

const TOOL = "marketing";
export type Segment = "stayed" | "most of it" | "left early" | "no-show" | "never got the email" | "joined without registering";
export interface Event { id: string; name: string; date: string; minutes: number; type: string; source: string; recording_url: string; created_by: string; created_at: string }
export interface Attendee {
  id: string; event_id: string; name: string; email: string; company: string; title: string;
  registered: boolean; attended: boolean; minutes: number; share: number; joined_at: string; left_at: string; questions: string; email_status: string;
  segment: Segment; engaged: boolean; customer: string; customer_id: string; owner: string; open_deal: string; status: "pending" | "sent" | "skipped"; sent_at?: string;
}

// ---------- reading any attendee report ----------
const norm = (k: string) => k.toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z]+/g, " ").trim();
const FIELDS: Record<string, RegExp> = {
  email: /^(email|e mail|user email|email address|attendee email|registrant email)$/, first: /^(first name|firstname|given name)$/, last: /^(last name|lastname|surname|family name)$/,
  name: /^(name|user name|attendee name|full name|participant|registrant name|display name)$/, company: /^(company|organization|organisation|company name|account)$/, title: /^(job title|title|position|role)$/,
  registered_at: /^(registration time|registration date|registered|registered at|create time|registration timestamp)$/, join: /^(join time|joined|join|first join|joined at)$/, leave: /^(leave time|left|leave|left at|last leave)$/,
  minutes: /^(time in session|duration|minutes|live minutes|attendance duration|in session|time attended|minutes attended)$/, attended: /^(attended|attended live|attendance|status attended|was present)$/,
  questions: /^(questions|questions asked|question|q a|questions comments|comments)$/, email_status: /^(email status|delivery status|invitation status|marketing emails bounced|bounced|email delivery)$/,
};
const truthy = (v: string) => /^(yes|y|true|1|attended)$/i.test(v.trim());

export async function parseReport(csv: string, sessionMinutes: number) {
  const { parse } = await import("csv-parse/sync");
  const lines = csv.replace(/^﻿/, "").split(/\r?\n/);
  // Zoom and ON24 put a summary block above the table: start at the first line that has an email column.
  const start = Math.max(0, lines.findIndex((l) => /(^|,)"?(e-?mail|user email|email address)"?(,|$)/i.test(l)));
  const rows = parse(lines.slice(start).join("\n"), { columns: true, skip_empty_lines: true, relax_column_count: true, relax_quotes: true }) as Record<string, string>[];
  const pick = (r: Record<string, string>, f: string) => { for (const [k, v] of Object.entries(r)) if (FIELDS[f].test(norm(k))) return String(v ?? "").trim(); return ""; };
  const people = new Map<string, any>();
  for (const r of rows) {
    const email = pick(r, "email").toLowerCase();
    if (!email || !/@/.test(email)) continue;
    const p = people.get(email) ?? { email, name: pick(r, "name") || `${pick(r, "first")} ${pick(r, "last")}`.trim(), company: pick(r, "company"), title: pick(r, "title"), registered: false, minutes: 0, joined_at: "", left_at: "", questions: [] as string[], email_status: "", attendedFlag: false };
    const join = pick(r, "join"), leave = pick(r, "leave"), mins = pick(r, "minutes");
    if (pick(r, "registered_at")) p.registered = true;
    if (join) { p.joined_at = !p.joined_at || join < p.joined_at ? join : p.joined_at; p.left_at = !p.left_at || leave > p.left_at ? leave : p.left_at; }
    const m = Number(String(mins).replace(/[^\d.]/g, ""));
    if (Number.isFinite(m) && m > 0) p.minutes += m;
    else if (join && leave) { const d = (Date.parse(leave) - Date.parse(join)) / 60000; if (d > 0) p.minutes += d; }
    if (truthy(pick(r, "attended"))) p.attendedFlag = true;
    if (/^no$/i.test(pick(r, "attended")) && !join) p.registered = true;
    const q = pick(r, "questions");
    if (q && !/^(0|no|none|-)$/i.test(q)) p.questions.push(q);
    const es = pick(r, "email_status");
    if (es) p.email_status = /^(yes|true|1)$/i.test(es) ? "bounced" : es.toLowerCase();
    people.set(email, p);
  }
  return [...people.values()].map((p) => {
    const attended = p.attendedFlag || p.minutes > 0 || Boolean(p.joined_at);
    const share = attended && sessionMinutes ? Math.min(1, p.minutes / sessionMinutes) : 0;
    return { ...p, attended, registered: p.registered || !attended, minutes: Math.round(p.minutes), share, questions: p.questions.join(" | ") };
  });
}

export function segmentOf(p: { attended: boolean; registered: boolean; share: number; email_status: string }): Segment {
  if (/bounce|dropped|invalid|not delivered|undeliver|unsubscrib|spam/i.test(p.email_status) && !p.attended) return "never got the email";
  if (!p.attended) return "no-show";
  const stay = Number(cfg("mkt3_stay_pct") ?? 75) / 100, early = Number(cfg("mkt3_left_early_pct") ?? 50) / 100;
  if (p.share >= stay) return p.registered ? "stayed" : "joined without registering";
  return p.share < early ? "left early" : "most of it";
}

const BUYER = /financ|controller|\bcfo\b|\bcoo\b|operations|practice manager|partner|owner|founder|director|head of|billing/i;
async function enrich(eventId: string, list: Awaited<ReturnType<typeof parseReport>>) {
  const hub = await data();
  const byDomain = new Map(hub.customers.filter((c) => c.domain).map((c) => [c.domain.toLowerCase().replace(/^www\./, ""), c]));
  const byId = new Map(hub.customers.map((c) => [c.customer_id, c]));
  const byContact = new Map(hub.contacts.map((c) => [c.email.toLowerCase(), byId.get(c.customer_id)]));
  const deals = hub.opportunities.filter((o) => !/closed/i.test(o.stage));
  return list.map((p) => {
    const c = byContact.get(p.email) ?? byDomain.get(domainOf(p.email));
    const deal = deals.find((o) => o.account_name.toLowerCase() === String(p.company).toLowerCase());
    const seg = segmentOf(p);
    return { id: `${eventId}:${p.email}`, event_id: eventId, name: p.name || p.email.split("@")[0], email: p.email, company: p.company, title: p.title, registered: p.registered, attended: p.attended, minutes: p.minutes, share: Math.round(p.share * 100) / 100, joined_at: p.joined_at, left_at: p.left_at, questions: p.questions, email_status: p.email_status,
      // Worth a sales call: asked something, or stayed to the end and holds a buying role (ICP: finance, operations, partners).
      segment: seg, engaged: Boolean(p.questions) || (p.share >= 0.9 && BUYER.test(p.title)), customer: c?.name ?? "", customer_id: c?.customer_id ?? "", owner: c?.owner ?? "", open_deal: deal ? `${deal.account_name} (${deal.stage})` : "", status: "pending" as const } satisfies Attendee;
  });
}

export async function importReport(b: { name: string; date: string; minutes?: number; type?: string; recording_url?: string; csv: string; source?: string }, by: string) {
  const minutes = Number(b.minutes) || 60;
  const parsed = await parseReport(b.csv, minutes);
  if (!parsed.length) return { error: "No rows with an email address: is this an attendee or registration report?" };
  const ev: Event = { id: `EV-${randomUUID().slice(0, 8)}`, name: b.name || "Webinar", date: String(b.date || new Date().toISOString()).slice(0, 10), minutes, type: b.type || "webinar", source: b.source || "upload", recording_url: b.recording_url || "", created_by: by, created_at: new Date().toISOString() };
  await putRecord(TOOL, "event", ev.id, ev);
  const rows = await enrich(ev.id, parsed);
  for (const r of rows) await putRecord(TOOL, "attendee", r.id, r);
  const routed = await routeAll(rows, ev);
  return { event: ev, ...summary(rows, minutes), ...routed };
}
export function summary(rows: Attendee[], minutes = 60) {
  const n = (s: Segment) => rows.filter((r) => r.segment === s).length;
  // How many of those who came were still there after each quarter of the session (where people drop off).
  const came = rows.filter((r) => r.attended), marks = [0.25, 0.5, 0.75, 1].map((q) => Math.round(minutes * q));
  const retention = came.length ? marks.map((m) => `${m} min ${Math.round((came.filter((r) => r.minutes >= m * 0.95).length / came.length) * 100)}%`).join(" · ") : "";
  return { people: rows.length, retention, avg_minutes: came.length ? Math.round(came.reduce((t, r) => t + r.minutes, 0) / came.length) : 0, show_rate: rows.filter((r) => r.registered).length ? Math.round((rows.filter((r) => r.registered && r.attended).length / rows.filter((r) => r.registered).length) * 100) : 0, registered: rows.filter((r) => r.registered).length, attended: rows.filter((r) => r.attended).length, stayed: n("stayed") + n("joined without registering"), most: n("most of it"), left_early: n("left early"), no_show: n("no-show"), never_got_email: n("never got the email"), asked_questions: rows.filter((r) => r.questions).length, customers: rows.filter((r) => r.customer).length, open_deals: rows.filter((r) => r.open_deal).length };
}

// ---------- Zoom and ON24 ----------
const zoomConfigured = () => Boolean(env("ZOOM_ACCOUNT_ID") && env("ZOOM_CLIENT_ID") && env("ZOOM_CLIENT_SECRET"));
const on24Configured = () => Boolean(env("ON24_CLIENT_ID") && env("ON24_TOKEN_KEY") && env("ON24_TOKEN_SECRET"));
registerSystem({ name: "Zoom webinars", configured: zoomConfigured, needs: "ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET (Server-to-Server OAuth app: report:read:admin, webinar:read:admin). Or upload the attendee report.", ping: () => zoomToken() });
registerSystem({ name: "ON24", configured: on24Configured, needs: "ON24_CLIENT_ID, ON24_TOKEN_KEY, ON24_TOKEN_SECRET (API token). Or upload the attendee report.", ping: () => api("GET", `https://api.on24.com/v2/client/${env("ON24_CLIENT_ID")}/event?itemsPerPage=1`, { headers: on24H() }) });
async function zoomToken() {
  const r = await api("POST", `https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(env("ZOOM_ACCOUNT_ID"))}`, { headers: { Authorization: `Basic ${Buffer.from(`${env("ZOOM_CLIENT_ID")}:${env("ZOOM_CLIENT_SECRET")}`).toString("base64")}` } });
  return String(r.access_token);
}
const on24H = () => ({ accessTokenKey: env("ON24_TOKEN_KEY"), accessTokenSecret: env("ON24_TOKEN_SECRET") });
const csvLine = (xs: unknown[]) => xs.map((x) => `"${String(x ?? "").replace(/"/g, '""')}"`).join(",");

/** The same report the upload takes, built from Zoom's or ON24's API. */
export async function fetchReport(platform: string, eventId: string) {
  const head = csvLine(["Email", "Name", "Company", "Job Title", "Registration Time", "Join Time", "Leave Time", "Time in Session", "Questions"]);
  if (platform === "zoom") {
    if (!zoomConfigured()) throw new Error("Zoom is not connected (ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET)");
    const h = { Authorization: `Bearer ${await zoomToken()}` };
    const parts = (await api("GET", `https://api.zoom.us/v2/report/webinars/${encodeURIComponent(eventId)}/participants?page_size=300`, { headers: h })).participants ?? [];
    const regs = (await api("GET", `https://api.zoom.us/v2/webinars/${encodeURIComponent(eventId)}/registrants?page_size=300&status=approved`, { headers: h }).catch(() => ({ registrants: [] }))).registrants ?? [];
    const qa = (await api("GET", `https://api.zoom.us/v2/report/webinars/${encodeURIComponent(eventId)}/qa`, { headers: h }).catch(() => ({ questions: [] }))).questions ?? [];
    const q = new Map<string, string>(qa.map((x: any) => [String(x.email).toLowerCase(), (x.question_details ?? []).map((d: any) => d.question).join(" | ")]));
    const lines = [...parts.map((p: any) => csvLine([p.user_email, p.name, "", "", "", p.join_time, p.leave_time, Math.round(Number(p.duration ?? 0) / 60), q.get(String(p.user_email).toLowerCase()) ?? ""])),
      ...regs.map((r: any) => csvLine([r.email, `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim(), r.org ?? "", r.job_title ?? "", r.create_time, "", "", "", ""]))];
    return [head, ...lines].join("\n");
  }
  if (platform === "on24") {
    if (!on24Configured()) throw new Error("ON24 is not connected (ON24_CLIENT_ID, ON24_TOKEN_KEY, ON24_TOKEN_SECRET)");
    const base = `https://api.on24.com/v2/client/${env("ON24_CLIENT_ID")}/event/${encodeURIComponent(eventId)}`;
    const att = (await api("GET", `${base}/attendee?itemsPerPage=1000`, { headers: on24H() })).attendees ?? [];
    const reg = (await api("GET", `${base}/registrant?itemsPerPage=1000`, { headers: on24H() }).catch(() => ({ registrants: [] }))).registrants ?? [];
    const lines = [...att.map((a: any) => csvLine([a.email, `${a.firstname ?? ""} ${a.lastname ?? ""}`.trim(), a.company ?? "", a.jobtitle ?? "", "", "x", "", Number(a.liveminutes ?? 0) + Number(a.archiveminutes ?? 0), (a.questions ?? []).map((x: any) => x.content ?? x).join(" | ")])),
      ...reg.map((r: any) => csvLine([r.email, `${r.firstname ?? ""} ${r.lastname ?? ""}`.trim(), r.company ?? "", r.jobtitle ?? "", r.createtimestamp ?? "x", "", "", "", ""]))];
    return [head, ...lines].join("\n");
  }
  throw new Error("platform: zoom or on24");
}

// ---------- follow-up ----------
const recording = (ev: Event) => ev.recording_url || String(cfg("mkt3_recording_link") ?? "").replace("{event}", encodeURIComponent(ev.name)) || "";
export function template(a: Attendee, ev: Event, from: string) {
  const first = a.name.split(" ")[0] || "there", rec = recording(ev);
  const sign = `\n\n${from.split(" ")[0]}\nLedgerline`;
  const qLine = a.questions ? ` You asked: "${a.questions.split(" | ")[0].slice(0, 140)}". ` : " ";
  switch (a.segment) {
    case "stayed": case "joined without registering": case "most of it":
      return { subject: a.questions ? `${ev.name}: the recording and your question` : `${ev.name}: the recording`, body: `Hi ${first},\n\nThanks for joining ${ev.name}.${qLine}${a.customer ? "Your account manager can show how it works in your account." : "If it would help to see it on your own billing, I can set up 20 minutes with one of our team."}${rec ? `\n\nRecording: ${rec}` : ""}${sign}` };
    case "left early":
      return { subject: `The part of ${ev.name} you missed`, body: `Hi ${first},\n\nYou had to drop off ${ev.name} after ${a.minutes} minutes, so here is the rest${rec ? `: ${rec}` : " (the recording is coming)"}.${qLine}Reply with anything you want covered and I'll send the right part.${sign}` };
    case "no-show":
      return { subject: `${ev.name}: the recording`, body: `Hi ${first},\n\nSorry we missed you at ${ev.name}. ${rec ? `Here is the recording: ${rec}` : "The recording is coming in a day or two"}. If a short call is easier than an hour of video, reply and we'll find a time.${sign}` };
    default:
      return null;
  }
}

const Personal = z.object({ subject: z.string(), body: z.string() });
export async function personalEmail(id: string, user?: { sub: string; team: string }) {
  const a = await getRecord<Attendee>(TOOL, "attendee", id);
  if (!a) return null;
  const ev = (await getRecord<Event>(TOOL, "event", a.event_id))!;
  const me = await demandGen();
  const base = template(a, ev, me?.name ?? "Ledgerline");
  const res = await aiJson({ process: "MKT-3", user, schema: Personal, system: "Write a short, personal follow-up after a webinar for Ledgerline (billing software for professional services firms). Use their segment (stayed / left early / no-show), how long they stayed, their question if any, their role and firm. Under 110 words, one clear next step, no prices.", input: { attendee: { name: a.name, title: a.title, company: a.company, segment: a.segment, minutes: a.minutes, question: a.questions, is_customer: Boolean(a.customer) }, event: { name: ev.name, minutes: ev.minutes, recording: recording(ev) }, sender: me?.name ?? "" },
    fallback: () => base ?? { subject: `${ev.name}`, body: "" } });
  return { ...res.data, to: `${a.name} <${a.email}>`, written_by: writtenBy(res) };
}
async function demandGen() { const all = await people(); return all.find((p) => /demand gen/i.test(p.title)) ?? all.find((p) => p.team === "marketing"); }

/** Send one follow-up, log it in HubSpot, and route the person: engaged prospect -> SDR, customer -> account manager. */
export async function sendFollowUp(id: string, d: { to?: string; subject?: string; body?: string } | null, by: string, mode: "auto" | "approved"): Promise<SendResult[]> {
  const a = await getRecord<Attendee>(TOOL, "attendee", id);
  if (!a) throw new Error("attendee not found");
  const ev = (await getRecord<Event>(TOOL, "event", a.event_id))!;
  const me = await demandGen();
  const t = d?.body ? d : template(a, ev, me?.name ?? "Ledgerline");
  if (!t) return [{ status: "skipped", channel: "email", via: "none", error: "no email for this segment" }];
  const out = [await sendMail({ to: d?.to || `${a.name} <${a.email}>`, subject: String(t.subject), body: String(t.body), from: me ? `${me.name} <${me.email}>` : undefined }, { process: "MKT-3", ref: a.id, by, mode })];
  if (out[0].status === "failed") return out;
  out.push(await hubspotWrite.logEmail({ subject: String(t.subject), body: String(t.body), to: a.email, from: me?.email }, { process: "MKT-3", ref: a.id, by, mode }));
  await putRecord(TOOL, "attendee", a.id, { ...a, status: "sent", sent_at: new Date().toISOString() });
  return out;
}
/**
 * Right after the import, inside the company (no approval needed): account managers hear which of their customers
 * came and what they asked; the SDR gets engaged prospects with a HubSpot task; a bounced invitation becomes a task to
 * find the person's current address; people who joined on a forwarded link become HubSpot contacts.
 */
async function routeAll(rows: Attendee[], ev: Event) {
  const all = await people();
  const sdr = all.find((p) => /SDR|Sales Development/i.test(p.title));
  const meta = { process: "MKT-3", by: "auto", mode: "auto" as const };
  const out = { told_account_managers: 0, to_sdr: 0, address_tasks: 0, new_contacts: 0 };
  const byAm = new Map<string, Attendee[]>();
  for (const a of rows.filter((x) => x.customer && x.attended)) byAm.set(a.owner, [...(byAm.get(a.owner) ?? []), a]);
  for (const [owner, list] of byAm) {
    const am = await person(owner, all);
    if (!am) continue;
    await notify({ process: "MKT-3", title: `${list.length} of your customers came to ${ev.name}`, text: list.map((a) => `${a.name} (${a.customer}): ${a.segment}, ${a.minutes} min${a.questions ? `; asked "${a.questions.slice(0, 160)}"` : ""}`).join("\n"), to: [{ name: am.name, email: am.email }], once: `mkt3-am:${ev.id}:${owner}`, ref: ev.id });
    out.told_account_managers++;
  }
  for (const a of rows.filter((x) => !x.customer && x.engaged && !x.open_deal)) {
    if (!(await firstTime(`mkt3-sdr:${a.id}`))) continue;
    if (sdr) await notify({ process: "MKT-3", title: `Engaged at ${ev.name}: ${a.name}${a.company ? ` (${a.company})` : ""}`, text: `${a.title || "role not given"}, ${a.minutes} min${a.questions ? `; asked: "${a.questions.slice(0, 200)}"` : ""}. Worth a call; the follow-up email is separate.`, to: [{ name: sdr.name, email: sdr.email }], once: `mkt3-sdr-n:${a.id}`, ref: a.id });
    await hubspotWrite.task({ subject: `Call ${a.name} after ${ev.name}`, body: `${a.segment}, ${a.minutes} min. ${a.questions ? `Asked: ${a.questions}` : ""}`, ownerEmail: sdr?.email, contactEmail: a.email, priority: "HIGH" }, { ...meta, ref: a.id });
    out.to_sdr++;
  }
  for (const a of rows.filter((x) => x.segment === "never got the email")) {
    if (!(await firstTime(`mkt3-bounce:${a.id}`))) continue;
    const who = a.customer ? await person(a.owner, all) : sdr;
    await hubspotWrite.task({ subject: `Find a current email for ${a.name}${a.company ? ` (${a.company})` : ""}`, body: `The invitation to ${ev.name} did not arrive (${a.email_status || "bounced"}). They may have left: update or retire the contact.`, ownerEmail: who?.email, contactEmail: a.email, priority: "LOW" }, { ...meta, ref: a.id });
    out.address_tasks++;
  }
  for (const a of rows.filter((x) => x.segment === "joined without registering" && !x.customer)) {
    if (!(await firstTime(`mkt3-contact:${a.id}`))) continue;
    const [firstname, ...rest] = a.name.split(" ");
    await hubspotWrite.upsertContact({ email: a.email, firstname, lastname: rest.join(" "), company: a.company, jobtitle: a.title, hs_lead_status: "NEW" }, { ...meta, ref: a.id });
    out.new_contacts++;
  }
  return out;
}

/** The job: within a business day of the event, send what the setting allows to go by itself. */
export async function autoFollowUps() {
  if (String(cfg("mkt3_mode") ?? "approve") !== "auto") return { sent: 0, note: "follow-ups wait for approval (setting)" };
  let sent = 0;
  // Only recent events: a report imported weeks later is followed up by hand, not mailed to everyone at once.
  const recent = new Set((await getRecords<Event>(TOOL, "event")).filter((e) => Date.now() - Date.parse(e.date) < 7 * 864e5).map((e) => e.id));
  for (const a of (await getRecords<Attendee>(TOOL, "attendee")).filter((x) => x.status === "pending" && x.segment !== "never got the email" && recent.has(x.event_id))) {
    if (!(await firstTime(`mkt3-auto:${a.id}`))) continue;
    const r = await sendFollowUp(a.id, null, "auto", "auto");
    if (r[0]?.status !== "failed") sent++;
  }
  return { sent };
}

export function registerEvents(app: Hono<ToolEnv>) {
  every("mkt3-follow-ups", "MKT-3", 15, () => autoFollowUps());
  app.get("/mkt3/events", async (c) => {
    const evs = (await getRecords<Event>(TOOL, "event")).sort((a, b) => b.date.localeCompare(a.date));
    const all = await getRecords<Attendee>(TOOL, "attendee");
    return c.json(evs.map((e) => ({ ...e, ...summary(all.filter((a) => a.event_id === e.id), e.minutes) })));
  });
  app.get("/mkt3/attendees", async (c) => {
    const e = c.req.query("event"), s = c.req.query("segment"), p = c.req.query("pending");
    const evs = new Map((await getRecords<Event>(TOOL, "event")).map((x) => [x.id, x]));
    const me = await demandGen();
    return c.json((await getRecords<Attendee>(TOOL, "attendee")).filter((a) => (!e || a.event_id === e) && (!s || a.segment === s) && (!p || a.status === "pending")).map((a) => {
      const ev = evs.get(a.event_id)!;
      return { ...a, event: ev?.name ?? "", event_date: ev?.date ?? "", draft: ev ? template(a, ev, me?.name ?? "Ledgerline") : null, from: me ? `${me.name} <${me.email}>` : "" };
    }));
  });
  app.post("/mkt3/events/import", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const csv = typeof b.file === "object" && b.file?.text ? String(b.file.text) : String(b.csv ?? "");
    if (!csv.trim()) return c.json({ error: "Choose the attendee report (CSV)" }, 400);
    const r = await importReport({ ...b, csv }, c.get("user").sub);
    return "error" in r ? c.json(r, 400) : c.json(r, 201);
  });
  app.post("/mkt3/events/fetch", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    try {
      const csv = await fetchReport(String(b.platform ?? ""), String(b.event_id ?? ""));
      const r = await importReport({ ...b, csv, source: String(b.platform) }, c.get("user").sub);
      return "error" in r ? c.json(r, 400) : c.json(r, 201);
    } catch (e) { return c.json({ error: String((e as Error).message ?? e) }, 502); }
  });
  app.post("/mkt3/attendees/:id/email", async (c) => { const r = await personalEmail(c.req.param("id"), c.get("user")); return r ? c.json(r) : c.json({ error: "not found" }, 404); });
  app.post("/mkt3/attendees/:id/skip", async (c) => { const a = await getRecord<Attendee>(TOOL, "attendee", c.req.param("id")); if (!a) return c.json({ error: "not found" }, 404); return c.json(await putRecord(TOOL, "attendee", a.id, { ...a, status: "skipped" })); });
}

export const MKT3_CONFIG = [
  { key: "mkt3_mode", label: "MKT-3: follow-up emails", type: "select", default: "approve", options: [{ value: "approve", label: "Drafted; marketing approves each" }, { value: "auto", label: "Sent by themselves within 15 minutes of the import (events in the last 7 days)" }] },
  { key: "mkt3_recording_link", label: "MKT-3: recording link ({event} = event name)", type: "text", default: "" },
  { key: "mkt3_stay_pct", label: "MKT-3: stayed = at least this % of the session", type: "number", default: 75, min: 10, max: 100 },
  { key: "mkt3_left_early_pct", label: "MKT-3: left early = less than this % of the session", type: "number", default: 50, min: 5, max: 95 },
];
export const MKT3_WORKSPACE = {
  title: "Events and webinars", link: "Import an attendee list",
  description: "Upload the attendee report (or fetch it from Zoom or ON24): who stayed, who left early, who never came and whose invitation bounced, each with the follow-up written for them.",
  sections: [
    { type: "row", sections: [
      { type: "action", title: "Import an attendee report", label: "Import", method: "POST", path: "/mkt3/events/import", result: "toast", successMessage: "{people} people: {stayed} stayed, {left_early} left early, {no_show} no-shows, {never_got_email} never got the email. {told_account_managers} account manager(s) and the SDR told.", refresh: "all",
        description: "Zoom, ON24, GoTo, Teams or HubSpot export (CSV). A sample made from the data room's webinar leads is in platform/tools/samples/mkt3/.",
        fields: [{ key: "name", label: "Event", type: "text", required: true }, { key: "date", label: "Date", type: "date", required: true }, { key: "minutes", label: "Length (minutes)", type: "number", default: 60, min: 5 }, { key: "recording_url", label: "Recording link", type: "text" }, { key: "file", label: "Attendee report (CSV)", type: "file", accept: ".csv", required: true }] },
      { type: "action", title: "Fetch from Zoom or ON24", label: "Fetch", method: "POST", path: "/mkt3/events/fetch", result: "toast", successMessage: "{people} people imported", refresh: "all",
        fields: [{ key: "platform", label: "Platform", type: "select", options: [{ value: "zoom", label: "Zoom" }, { value: "on24", label: "ON24" }], required: true }, { key: "event_id", label: "Webinar / event id", type: "text", required: true }, { key: "name", label: "Event name", type: "text", required: true }, { key: "date", label: "Date", type: "date", required: true }, { key: "minutes", label: "Length (minutes)", type: "number", default: 60 }] },
    ] },
    { type: "table", title: "Events", source: "/mkt3/events", rowKey: "id", search: false, empty: "No events imported yet.",
      columns: [{ key: "date", label: "Date", format: "date" }, { key: "name", label: "Event" }, { key: "registered", label: "Registered", format: "number" }, { key: "attended", label: "Came", format: "number" }, { key: "show_rate", label: "Show rate %", format: "number" }, { key: "avg_minutes", label: "Avg min", format: "number" }, { key: "retention", label: "Still there at" }, { key: "stayed", label: "Stayed", format: "number" }, { key: "left_early", label: "Left early", format: "number" }, { key: "no_show", label: "No-show", format: "number" }, { key: "never_got_email", label: "Email bounced", format: "number" }, { key: "asked_questions", label: "Asked", format: "number" }, { key: "customers", label: "Customers", format: "number" }] },
    { type: "table", title: "People", source: "/mkt3/attendees", rowKey: "id", filters: [{ param: "segment", label: "Segment", options: ["stayed", "most of it", "left early", "no-show", "never got the email", "joined without registering"] }],
      columns: [{ key: "event", label: "Event", truncate: true }, { key: "name", label: "Name" }, { key: "company", label: "Firm", truncate: true }, { key: "segment", label: "Segment", badge: { stayed: "green", "most of it": "green", "left early": "yellow", "no-show": "", "never got the email": "red", "joined without registering": "blue" } }, { key: "minutes", label: "Minutes", format: "number" }, { key: "questions", label: "Asked", truncate: true }, { key: "customer", label: "Customer" }, { key: "status", label: "Follow-up", badge: { pending: "yellow", sent: "green", skipped: "" } }] },
  ],
};
