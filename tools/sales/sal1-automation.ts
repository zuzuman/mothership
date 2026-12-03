// SAL-1 automation: what happens the moment a lead arrives, without waiting for the SDR's inbox.
//   Notify   the assigned account executive (and #inbound-leads) by Slack, email or text the minute a good lead
//            lands; an existing customer's account manager when their customer uses the sales form.
//   Reply    after hours, demo and pricing requests from firms that fit get the SDR's demo reply with the AE's
//            booking link straight away (off / approve / automatic; the playbook says the Head of Sales approves
//            what may book onto AE calendars, so it starts on "approve").
//   Sort     students, vendors, competitors, spam and too-small firms are handled by the rules the SDR already
//            follows (decline template, nurture or nothing) when switched to automatic.
//   HubSpot  owner and lead status are written back (real when HUBSPOT_WRITE=on), and every sent reply is logged.
import type { Hono } from "hono";
import { firstTime, hubspotWrite, notify, sendMail, type SendResult } from "../lib/actions/index.js";
import { data } from "../lib/data/hub.js";
import { cfg, type ToolEnv } from "../lib/platform.js";
import { person, people } from "../lib/people.js";
import { every, localNow } from "../lib/schedule.js";
import { decide } from "../lib/store.js";
import { triagedLeads } from "./sal1-leads.js";

type Lead = Awaited<ReturnType<typeof triagedLeads>>[number];
const HIGH_INTENT = /demo|pricing|contact sales/i;

/** "Now": wall clock with live HubSpot, else the end of the data room's last day. */
async function nowStamp() {
  const hub = await data();
  return hub.reports.find((r) => r.entity === "leads")?.source === "api" ? `${localNow().stamp}:00` : `${hub.asOf} 17:00:00`;
}

/** The SDR templates as the team keeps them (docs/templates/sdr.md), by heading. */
async function templates() {
  const doc = (await data()).doc("templates/sdr.md");
  const out = new Map<string, { subject: string; body: string }>();
  for (const part of doc.split(/\n## /).slice(1)) {
    const [head, ...rest] = part.split("\n");
    const text = rest.join("\n").split(/\n---\s*\n/)[0];
    const subject = /\*\*Subject:\*\*\s*(.+)/.exec(text)?.[1]?.trim() ?? "";
    const body = text.replace(/^\*.*\*\s*$/m, "").replace(/\*\*Subject:\*\*.*\n/, "").trim();
    out.set(head.trim().toLowerCase(), { subject, body });
  }
  return out;
}
const fill = (s: string, v: Record<string, string>) => s.replace(/\{\{(\w+)\}\}/g, (_m, k) => v[k] ?? "");

/** Booking link per account executive ("Name: url" lines), else the team link. */
function bookingLink(ae: string) {
  for (const line of String(cfg("sal1_booking_links") ?? "").split(/\n/)) {
    const [name, url] = line.split(/:\s*(?=https?:)/);
    if (name && url && ae.toLowerCase().startsWith(name.trim().toLowerCase())) return url.trim();
  }
  return String(cfg("sal1_booking_link") ?? "https://ledgerline.io/book-a-demo");
}
async function sdr() {
  const all = await people();
  return all.find((p) => /SDR|Sales Development/i.test(p.title)) ?? all.find((p) => p.team === "sales");
}
const isHot = (l: Lead) => l.class === "prospect" && (HIGH_INTENT.test(l.form) || l.icp_score >= Number(cfg("sal1_hot_score") ?? 70));

/** The reply a lead should get from the rules, or null for no reply (spam, vendors, competitors). */
export async function ruleReply(l: Lead): Promise<{ subject: string; body: string; template: string } | null> {
  const t = await templates();
  const me = await sdr();
  const first = l.name.split(" ")[0] || "there";
  const v = { first_name: first, sender_name: me?.name ?? "The Ledgerline team", company: l.company || "your firm", calendar_link: bookingLink(l.route), account_manager: l.route.replace(/^Account manager:\s*/, "") };
  const pick = (k: string) => { const x = t.get(k); return x ? { subject: fill(x.subject, v), body: fill(x.body, v), template: k } : null; };
  if (l.class === "prospect") return pick("reply to demo request");
  if (l.class === "existing customer") return pick("existing customer used the sales form");
  if (l.class === "not a fit") return pick("not a fit right now");
  if (l.class === "student") return { template: "student (built in)", subject: "Re: your message to Ledgerline", body: `Hi ${first},\n\nThanks for your interest in Ledgerline. We don't run demos for research or coursework, but our help centre and blog explain how firms bill with Ledgerline, and you're welcome to quote them.\n\nGood luck with the project,\n${v.sender_name}` };
  return null;
}

const STATUS: Record<string, string> = { prospect: "OPEN", "existing customer": "CONNECTED", "not a fit": "BAD_TIMING", student: "UNQUALIFIED", vendor: "UNQUALIFIED", competitor: "UNQUALIFIED", spam: "UNQUALIFIED" };

/** What the automation would do (or did) with each lead of the last two days. */
export async function plan() {
  const now = await nowStamp();
  const since = new Date(new Date(now.replace(" ", "T") + "Z").getTime() - 2 * 864e5).toISOString().slice(0, 16).replace("T", " ");
  const rows = (await triagedLeads(3)).filter((l) => l.created_at >= since);
  const mode = { reply: String(cfg("sal1_after_hours_reply") ?? "approve"), sort: String(cfg("sal1_non_prospects") ?? "approve") };
  return Promise.all(rows.map(async (l) => {
    const reply = await ruleReply(l);
    const ae = l.class === "prospect" ? l.route : "";
    const afterHoursReply = l.class === "prospect" && l.after_hours && HIGH_INTENT.test(l.form);
    return {
      ...l, hot: isHot(l), reply, after_hours_reply: afterHoursReply,
      action: l.class === "prospect" ? (afterHoursReply ? `reply now with ${ae.split(" ")[0]}'s booking link (${mode.reply})` : `tell ${ae}`) : l.class === "existing customer" ? "tell the account manager; no sales email" : reply ? `send "${reply.template}" (${mode.sort})` : "no reply; disqualify",
    };
  }));
}

/** Send one lead's reply from the SDR, log it in HubSpot and mark the lead contacted. */
export async function sendLeadReply(l: Lead, d: { to?: string; subject?: string; body?: string }, meta: { by: string; mode: "auto" | "approved" }): Promise<SendResult[]> {
  const me = await sdr();
  const out = [await sendMail({ to: d.to || `${l.name} <${l.email}>`, subject: String(d.subject ?? ""), body: String(d.body ?? ""), from: me ? `${me.name} <${me.email}>` : undefined }, { process: "SAL-1", ref: l.lead_id, by: meta.by, mode: meta.mode })];
  if (out[0].status !== "failed") {
    out.push(await hubspotWrite.logEmail({ subject: String(d.subject ?? ""), body: String(d.body ?? ""), to: l.email, from: me?.email }, { process: "SAL-1", ref: l.lead_id, by: meta.by, mode: meta.mode }));
    out.push(await hubspotWrite.upsertContact({ email: l.email, hs_lead_status: "ATTEMPTED_TO_CONTACT" }, { process: "SAL-1", ref: l.lead_id, by: meta.by, mode: meta.mode }));
  }
  return out;
}

/** The job: runs every few minutes on new leads. Each step happens once per lead. */
export async function processNewLeads() {
  const done = { notified: 0, replied: 0, sorted: 0, written: 0 };
  const replyMode = String(cfg("sal1_after_hours_reply") ?? "approve"), sortMode = String(cfg("sal1_non_prospects") ?? "approve");
  const channel = String(cfg("sal1_slack_channel") ?? "#inbound-leads");
  for (const l of await plan()) {
    // 1. Tell the right person now.
    if (l.class === "prospect" && l.hot) {
      const ae = await person(l.route), me = await sdr();
      const to = [ae, me].filter(Boolean).map((p) => ({ name: p!.name, email: p!.email, phone: p!.phone }));
      const sent = await notify({ process: "SAL-1", title: `New ${l.form.toLowerCase()}: ${l.name} at ${l.company}`, text: `${l.size_band || l.company_size || "?"} staff · ICP ${l.icp_score} · ${l.segment}. Respond by ${l.respond_by}${l.after_hours ? " (came in after hours)" : ""}.${l.message ? ` "${l.message.slice(0, 240)}"` : ""}`, link: `/production/index.html?process=SAL-1&q=${encodeURIComponent(l.email)}`, to, channel, urgent: HIGH_INTENT.test(l.form) && l.icp_score >= 70, once: `sal1-hot:${l.lead_id}`, ref: l.lead_id });
      if (sent.length) done.notified++;
    } else if (l.class === "existing customer") {
      const am = await person(l.route.replace(/^Account manager:\s*/, ""));
      const sent = await notify({ process: "SAL-1", title: `${l.customer_name} used the sales form`, text: `${l.name} <${l.email}> (${l.form}): "${(l.message || "no message").slice(0, 240)}". Sales will not reply; it is yours.`, link: `/production/customer.html?q=${encodeURIComponent(l.customer_name)}`, to: am ? [{ name: am.name, email: am.email, phone: am.phone }] : [], once: `sal1-customer:${l.lead_id}`, ref: l.lead_id });
      if (sent.length) done.notified++;
    }
    // 2. Owner and lead status in HubSpot.
    if (await firstTime(`sal1-hubspot:${l.lead_id}`)) {
      const owner = l.class === "prospect" ? (await person(l.route))?.email : l.class === "existing customer" ? (await person(l.route.replace(/^Account manager:\s*/, "")))?.email : undefined;
      await hubspotWrite.upsertContact({ email: l.email, hs_lead_status: STATUS[l.class] ?? "OPEN", ownerEmail: owner, company: l.company }, { process: "SAL-1", ref: l.lead_id, by: "auto", mode: "auto" });
      done.written++;
    }
    // 3. After-hours demo and pricing requests: reply at once with the AE's booking link.
    if (replyMode === "auto" && l.after_hours_reply && l.reply && (await firstTime(`sal1-reply:${l.lead_id}`))) {
      const r = await sendLeadReply(l, l.reply, { by: "auto", mode: "auto" });
      if (r[0].status !== "failed") { await decide({ tool: "sales", process: "SAL-1", item_key: l.lead_id, status: "approved", note: "Replied automatically after hours with the booking link", payload: { draft: l.reply, sent: r }, decided_by: "auto" }); done.replied++; }
    }
    // 4. Not prospects: the SDR's own rules.
    if (sortMode === "auto" && !["prospect", "existing customer"].includes(l.class) && (await firstTime(`sal1-sort:${l.lead_id}`))) {
      const r = l.reply ? await sendLeadReply(l, l.reply, { by: "auto", mode: "auto" }) : [];
      if (!r.some((x) => x.status === "failed")) { await decide({ tool: "sales", process: "SAL-1", item_key: l.lead_id, status: "done", note: l.reply ? `Sent "${l.reply.template}" automatically` : `Disqualified automatically (${l.class})`, payload: { sent: r }, decided_by: "auto" }); done.sorted++; }
    }
  }
  return done;
}

export function registerSal1Automation(app: Hono<ToolEnv>) {
  every("sal1-new-leads", "SAL-1", 5, () => processNewLeads());
  app.get("/sal1/new", async (c) => c.json(await plan()));
  app.post("/sal1/process-new", async (c) => c.json(await processNewLeads()));
  app.get("/sal1/rule-reply/:id", async (c) => {
    const l = (await triagedLeads(400)).find((x) => x.lead_id === c.req.param("id"));
    return l ? c.json({ ...(await ruleReply(l)), to: `${l.name} <${l.email}>` }) : c.json({ error: "not found" }, 404);
  });
}

export { SAL1_CONFIG } from "./sal1-config.js";
