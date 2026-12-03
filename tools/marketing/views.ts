// Marketing on the shared views. Engines: marketing/server.ts (unchanged).
import type { ViewsOf } from "../lib/tool.js";
import { cfg } from "../lib/platform.js";
import { firstLine, plural } from "../lib/views/format.js";
import { addDays, cap, daysBetween, num, now, passed, visuals, when, type V } from "../lib/views/visual.js";
import { act, customerOf, fact, seen, type WorkDef } from "../lib/views/work.js";
import { sendDraft } from "./mkt1-writer.js";
import { sendFollowUp } from "./mkt3-events.js";
import { approveSequence } from "./mkt4-sequences.js";

const MKT = "marketing";
const pctTxt = (r: number) => `${(Number(r || 0) * 100).toFixed(1)}%`;
const CH_ICON: Record<string, string> = { LinkedIn: "in", Facebook: "f", X: "X" };
const NOISE = /\b(test|asdf|qwerty|followers|seo services|crypto|casino|lorem)\b/i;
const usd = (n: number) => `$${Math.round(Number(n || 0)).toLocaleString("en-US")}`;
const usd2 = (n: number) => `$${Number(n || 0).toFixed(2)}`;
/** "support question 5, prospect message 11, deal note 29" as parts of the mentions (Knowledge ranks gaps by them). */
function mentionParts(r: any): V | null {
  const parts = String(r.sources ?? "").split(/,\s*/).map((x) => /^(.*\D)\s+(\d+)$/.exec(x.trim())).filter(Boolean).map((m) => ({ label: cap(`${m![1].trim()}s`), value: Number(m![2]) }));
  if (!parts.length) return null;
  const TONES: Record<string, "" | "blue" | "purple"> = { "Support questions": "", "Prospect messages": "blue", "Deal notes": "purple" };
  return { type: "parts", title: "Where it is asked", label: plural(num(r.mentions), "mention"), caption: "in 6 months", format: "number",
    segments: parts.sort((a, b) => b.value - a.value).map((x) => ({ label: x.label, value: x.value, tone: TONES[x.label] ?? "" })) };
}
/** An ICP score on 0–100 against the line a team acts at. */
const icpMeter = (score: unknown, line = 70, label = "answer first"): V => {
  const v = num(score);
  return { type: "meter", title: "Fit with the ideal customer", value: v, max: 100, label: String(v), caption: "of 100", tone: v >= line ? "green" : "primary", mark: { value: line, label: `${line}: ${label}` } };
};

/** Prices change: copy that states one needs a lead. */
const pricePolicy = (text: string) => { const m = /\$\s?\d[\d,.]*/.exec(text); return m ? [{ label: "A price in marketing copy needs a lead", value: m[0], ok: false }] : []; };

const contentIdeas: WorkDef = {
  process: "MKT-1",
  kind: { kind: "content-idea", label: "Content gap", plural: "Content gaps", team: MKT, icon: "pages", knowledge: true,
    help: "Questions prospects and customers keep asking that no blog post answers." },
  source: "/mkt1/topics",
  // A content gap is a real question from outside: not spam or test entries,
  // not internal deal notes, not sales requests ("can we see a demo").
  include: (r) => r.gap && !NOISE.test((r.examples ?? []).join(" ")) && !/^deal note \d+$/.test(r.sources) && /\?|how|where|can i|why/i.test(r.examples?.[0] ?? "") && !/demo|quote|pricing|discount/i.test(r.examples?.[0] ?? ""),
  key: (r) => r.topic_id,
  map: (r) => ({
    // A short topic name (the help-centre article the questions are about), not a pasted customer message; the
    // questions themselves are in "What they wrote" (UX: Law of Pragnanz).
    title: `Write about: ${String(r.topic).split(/\s+/).slice(0, 8).join(" ")}`, summary: `${plural(r.mentions, "mention")} · ${r.sources}`,
    priority: r.mentions >= 100 ? "high" : "normal", score: r.mentions, tags: r.topic.split(", ").slice(0, 3),
    reasons: [r.closest_post ? `Closest post: "${r.closest_post}"` : "No post covers it"],
    quote: [...new Set<string>(r.examples ?? [])].slice(0, 5).join("\n"),
    // Where it is asked, and how much of it the closest post answers against the line where a post covers it.
    visual: visuals(mentionParts(r),
      { type: "meter", title: "Answered by our posts", sub: r.closest_post ? `closest: "${firstLine(r.closest_post, 70)}"` : "no post comes close", value: num(r.coverage), max: 1, format: "percent",
        label: `${Math.round(num(r.coverage) * 100)}%`, caption: "covered", tone: "yellow", mark: { value: 0.75, label: "75%: a post covers it" } }),
    // The count and where it was asked are in the summary line; the facts add only what it does not say.
    facts: [seen(fact("Coverage by existing posts", r.coverage, "percent"))],
    actions: [act.approve("Commission it"), act.hold("Later"), act.reject("Not worth a post")],
  }),
  ai: [{ id: "outline", label: "Outline the post with AI", path: (r) => `/mkt1/outline/${encodeURIComponent(r.topic_id)}`,
    toDraft: (resp) => ({ subject: resp.title ?? "", body: `${resp.angle ?? ""}\n\n${(resp.outline ?? []).map((h: string, i: number) => `${i + 1}. ${h}`).join("\n")}`, by: resp.written_by ?? "rules" }) }],
};

const blogDrafts: WorkDef = {
  process: "MKT-1",
  kind: { kind: "blog-draft", label: "Blog draft", plural: "Blog drafts", team: MKT, icon: "pages",
    help: "Whole first drafts written from the questions people really ask. Approving sends the post to HubSpot as a draft; nothing goes live from here." },
  source: "/mkt1/drafts?status=draft",
  key: (r) => r.id,
  map: (r) => ({
    title: `Edit and approve: ${r.title}`, summary: `${r.words} words · ${r.topic} · by ${r.by}`,
    priority: (r.to_check ?? []).length ? "normal" : "low", due: String(r.created_at).slice(0, 10), owner: r.created_by, tags: [r.topic].filter(Boolean),
    reasons: [`Written from ${plural(r.questions_used, "real question")} and ${plural((r.articles_used ?? []).length, "help article")}`, ...(r.to_check ?? []).map((x: string) => `Check: ${x}`)],
    visual: visuals({ type: "checks", title: "Before it goes to HubSpot", items: [
      { label: `${plural(num(r.questions_used), "real question")} behind it`, state: num(r.questions_used) ? "ok" : "info" },
      { label: `${plural((r.articles_used ?? []).length, "help article")} checked`, state: (r.articles_used ?? []).length ? "ok" : "info" },
      { label: `${num(r.words).toLocaleString("en-US")} words`, state: "info" },
      ...(r.to_check ?? []).slice(0, 8).map((x: string) => ({ label: `Check: ${firstLine(x, 90)}`, state: "bad" as const }))] }),
    facts: [fact("Meta description", r.meta_description), fact("Slug", r.slug), seen(fact("Help articles used", (r.articles_used ?? []).join("; ") || "none"))],
    draft: { to: "HubSpot blog (as a draft)", subject: r.title, body: r.markdown, by: r.by },
    actions: [act.send("Send to HubSpot as a draft", "Creates a draft post in HubSpot (HUBSPOT_WRITE=on, HUBSPOT_BLOG_ID); someone publishes it there. The Markdown is saved in the outbox too."), act.hold("Needs more work"), { ...act.reject("Not publishing"), needsNote: false }],
  }),
  policy: pricePolicy,
  deliver: (r, d, ctx) => sendDraft(r.id, d, ctx.user.sub),
  onDecide: async (r, d, call) => { if (d.status === "rejected") await call(`/mkt1/drafts/${encodeURIComponent(r.id)}/reject`, { method: "POST", body: {} }); },
};

const budgetPlan: WorkDef = {
  process: "MKT-2",
  kind: { kind: "budget-plan", label: "Budget plan", plural: "Budget plans", team: MKT, icon: "charts",
    help: "Each quarter: move marketing money from channels that return little ARR per dollar to the ones that return most." },
  source: "/mkt2/plan/items",
  key: (r) => r.key,
  map: (r) => {
    const moves = (r.rows ?? []).filter((x: any) => x.change_per_quarter);
    return {
      title: `Move ${usd(r.moved_per_quarter)} a quarter to the channels that win revenue`, summary: moves.map((x: any) => `${x.channel} ${x.action}`).join(" · "),
      priority: "normal", due: r.as_of,
      reasons: [...moves.map((x: any) => `${x.channel}: ${x.action} (${x.why})`), `Expected about +${usd(r.expected_arr_change_per_quarter)} ARR a quarter (halved: returns fall as a channel gets more money)`, "Last-touch attribution under-credits channels that start deals others close."],
      // Return per channel against the floor (the line decides the cuts: Von Restorff), then spend now and next quarter.
      visual: visuals(
        { type: "bars", title: "ARR won per $1 of spend", sub: "last 12 months", format: "currency", ref: { value: num(r.floor), label: `floor ${usd2(r.floor)} of ARR per $1` },
          rows: [...(r.rows ?? [])].sort((a: any, b: any) => num(b.arr_per_dollar) - num(a.arr_per_dollar)).map((x: any) => ({ label: x.channel, value: num(x.arr_per_dollar),
            tone: num(x.arr_per_dollar) < num(r.floor) ? "red" as const : "" as const, note: `${plural(num(x.wins_12m), "win")}${x.sample !== "enough" ? ` · ${x.sample}` : ""}` })) },
        { type: "compare", title: "Spend a quarter", sub: `moves ${usd(r.moved_per_quarter)}`, left: "Now", right: "Next quarter", rows: (r.rows ?? []).slice(0, 14).map((x: any) => ({
          label: x.channel, left: usd(x.quarterly_spend), right: usd(x.new_quarterly_spend),
          state: num(x.change_per_quarter) < 0 ? "bad" as const : num(x.change_per_quarter) > 0 ? "ok" as const : "" as const, check: x.action })) }),
      facts: [seen(fact("Moved per quarter", r.moved_per_quarter, "currency")), fact("Expected ARR change per quarter", r.expected_arr_change_per_quarter, "currency"), seen(fact("Floor (ARR per $1)", r.floor, "number")), fact("Most moved from a channel", r.max_move, "percent")],
      actions: [act.approve("Approve the plan", "Finance gets the plan (outbox file) and the VPs of Marketing and Finance are told."), act.hold("Discuss first"), act.reject("Keep the budget as it is")],
    };
  },
  onDecide: async (_r, d, call) => { if (d.status === "approved") await call("/mkt2/plan/approve", { method: "POST", body: {} }); },
  ai: [{ id: "case", label: "Write the case for it", path: () => "/mkt2/case",
    toDraft: (resp) => ({ subject: "Marketing budget plan", body: [resp.case?.summary ?? "", "", ...(resp.case?.moves ?? []).map((m: string) => `- ${m}`), "", "Risks:", ...(resp.case?.risks ?? []).map((m: string) => `- ${m}`)].join("\n"), by: resp.written_by ?? "rules" }) }],
};

const attendeeFollowups: WorkDef = {
  process: "MKT-3",
  kind: { kind: "attendee-followup", label: "Webinar follow-up", plural: "Webinar follow-ups", team: MKT, icon: "calendar",
    help: "People from an imported attendee report, each with the follow-up for what they did: stayed, left early or did not come." },
  source: "/mkt3/attendees?pending=1",
  include: (r) => Boolean(r.draft) && r.segment !== "never got the email",
  key: (r) => r.id,
  map: (r) => ({
    title: `${r.name}${r.company ? ` (${r.company})` : ""}: ${r.segment}`,
    summary: `${r.event} · ${r.attended ? `${r.minutes} min` : "did not come"}${r.questions ? " · asked a question" : ""}${r.customer ? " · customer" : ""}`,
    priority: r.questions || r.engaged ? "high" : r.segment === "no-show" ? "low" : "normal", due: r.event_date, tags: [r.segment, r.event].filter(Boolean),
    customer: r.customer_id ? customerOf(r.customer_id, r.customer) : null,
    reasons: [r.questions ? `Asked: "${String(r.questions).slice(0, 200)}"` : "", r.customer ? "A customer: their account manager has been told" : "", r.open_deal ? `Open deal: ${r.open_deal}` : "", r.engaged && !r.customer && !r.open_deal ? "Engaged: the SDR has a task to call" : ""].filter(Boolean),
    // Minutes attended as a bar of the session, with the "left early" and "stayed" lines (Chunking).
    visual: visuals(r.attended && num(r.share) > 0 ? { type: "meter", title: "How long they stayed", sub: r.event, value: num(r.share), max: 1, format: "percent",
      label: `${num(r.minutes)} min`, caption: `of ${Math.round(num(r.minutes) / num(r.share, 1))}`, tone: r.segment === "left early" ? "yellow" : "primary",
      zones: [{ label: "left early", to: num(cfg("mkt3_left_early_pct"), 50) / 100 }, { label: "most of it", to: num(cfg("mkt3_stay_pct"), 75) / 100 }, { label: "stayed", to: 1 }] }
      : { type: "checks", title: r.event, items: [{ label: "Registered, did not come", state: "info" }, { label: "Gets the recording", state: "ok" }] }),
    facts: [fact("Email", r.email), fact("Role", r.title || "not given"), seen(fact("Minutes", r.minutes, "number")), seen(fact("Share of the session", r.share, "percent"))],
    draft: r.draft ? { to: `${r.name} <${r.email}>`, subject: r.draft.subject, body: r.draft.body, by: "template" } : null,
    actions: [act.send("Send follow-up"), act.done("Followed up already"), { ...act.reject("Don't email"), needsNote: false }],
  }),
  deliver: (r, d, ctx) => sendFollowUp(r.id, d, ctx.user.sub, "approved"),
  onDecide: async (r, d, call) => { if (d.status !== "approved") await call(`/mkt3/attendees/${encodeURIComponent(r.id)}/skip`, { method: "POST", body: {} }); },
  ai: [{ id: "personal", label: "Make it personal (AI)", path: (r) => `/mkt3/attendees/${encodeURIComponent(r.id)}/email`,
    toDraft: (resp, r) => ({ to: resp.to ?? `${r.name} <${r.email}>`, subject: resp.subject ?? "", body: resp.body ?? "", by: resp.written_by ?? "rules" }) }],
};

function followClock(r: any): V {
  const by = `${addDays(String(r.created_at).slice(0, 10), 1)}${String(r.created_at).slice(10, 16)}`;
  const done = r.followed_up_hours !== null && r.followed_up_hours !== undefined;
  const late = !done && passed(by);
  return { type: "timeline", title: "Follow-up clock", sub: "within 24 hours of the event", events: [
    { label: r.form === "Event scan" ? "Badge scanned" : cap(r.form || "Came in"), at: when(r.created_at), detail: r.source, state: "done" },
    { label: "Follow up by", at: when(by), detail: late ? `${daysBetween(now().slice(0, 10), by.slice(0, 10))} days ago` : "", state: done ? "done" : late ? "late" : "active" },
    { label: done ? "Followed up" : "Follow-up goes", at: done ? `after ${num(r.followed_up_hours)} h` : "when you approve", detail: "", state: done ? "done" : "next" }] };
}

const eventFollowups: WorkDef = {
  process: "MKT-3",
  kind: { kind: "event-followup", label: "Event follow-up", plural: "Event follow-ups", team: MKT, icon: "calendar", help: "People who came to a webinar or event, segmented so each gets the right follow-up." },
  source: "/mkt3/leads",
  // People already in an imported attendee report get the follow-up for what they did there instead.
  include: (r) => !r.in_report && (r.followed_up_hours === null || r.followed_up_hours > 24 || /^Hot/.test(r.segment)),
  key: (r) => r.lead_id,
  map: (r) => ({
    title: `${r.name}, ${r.job_title || "attendee"} at ${r.company}`, summary: `${r.segment} · ${r.form}`,
    priority: /^Hot/.test(r.segment) ? "high" : /^Warm/.test(r.segment) ? "normal" : "low", score: r.icp_score,
    due: String(r.created_at).slice(0, 10), tags: [r.industry, r.segment.split(":")[0]],
    reasons: [`${r.segment}`, r.followed_up_hours === null ? "Nobody has followed up" : `First follow-up took ${r.followed_up_hours} h`],
    // The follow-up clock (24 hours after the scan) and the fit (Parkinson's Law; Von Restorff).
    visual: visuals(followClock(r), icpMeter(r.icp_score, 70, "offer a call")),
    quote: r.message, facts: [fact("Email", r.email), fact("Industry", r.industry), fact("Size", r.size_band ? `${r.size_band} staff (from the form)` : r.size, r.size_band ? "text" : "number"), seen(fact("ICP", r.icp_score, "number"))],
    actions: [act.send("Approve follow-up"), act.done("Handled already"), act.reject("Don't contact")],
  }),
  ai: [{ id: "email", label: "Write personal follow-up", path: (r) => `/mkt3/email/${encodeURIComponent(r.lead_id)}`,
    toDraft: (resp, r) => ({ to: `${r.name} <${r.email}>`, subject: resp.subject ?? "", body: resp.body ?? "", by: resp.written_by ?? "rules" }) }],
};

const nurture: WorkDef = {
  process: "MKT-4",
  kind: { kind: "nurture", label: "Lead to revive", plural: "Leads to revive", team: MKT, icon: "mail", help: "Leads parked as 'not now' that are showing interest again." },
  source: "/mkt4/leads",
  // Only the strongest 40: a long list of maybes is ignored.
  rows: (b) => (b ?? []).filter((r: any) => r.revive).sort((a: any, z: any) => z.icp_score - a.icp_score).slice(0, 40),
  key: (r) => r.lead_id,
  map: (r) => ({
    title: `Revive ${r.company}`, summary: `${r.revive_signal} · parked since ${String(r.created_at).slice(0, 10)}`,
    priority: r.icp_score >= 80 ? "normal" : "low", score: r.icp_score, tags: [r.segment, r.sequence],
    reasons: [r.revive_signal, `Firm type: ${r.firm_type} (gets that sequence once it is approved)`],
    // Parked, then the signal that brought them back, then your call (Zeigarnik: an open loop shows as open).
    visual: visuals({ type: "timeline", title: "Parked, then back", events: [
      { label: "Parked as not now", at: when(r.created_at), detail: r.status === "not_now" ? "" : String(r.status).replace(/_/g, " "), state: "done" },
      { label: "Came back", at: when(/\d{4}-\d{2}-\d{2}/.exec(r.revive_signal)?.[0] ?? ""), detail: firstLine(String(r.revive_signal).replace(/^came back:\s*/, ""), 110), state: "active" },
      { label: "Your call", at: "sequence or sales", detail: `${r.sequence} once approved`, state: "next" }] },
      icpMeter(r.icp_score, 80, "first in line")),
    facts: [fact("Contact", `${r.name} <${r.email}>`), fact("Firm type", r.firm_type), seen(fact("ICP", r.icp_score, "number")), fact("2023 sequence", r.sequence)],
    actions: [act.approve("Put back in sequence", "Enrols them in the approved sequence for their kind of firm; the app sends it."), act.approve("Hand to sales", "The SDR is told and gets a HubSpot task; the lead is OPEN again.", { id: "handoff", status: "escalated" }), act.reject("Leave parked")],
  }),
  onDecide: async (r, d, call) => {
    if (d.action === "approve") await call("/mkt4/enrol", { method: "POST", body: { lead_id: r.lead_id } });
    if (d.action === "handoff") await call(`/mkt4/handoff/${encodeURIComponent(r.lead_id)}`, { method: "POST", body: { why: d.note || `came back: ${r.revive_signal}` } });
  },
};

const sequenceApprovals: WorkDef = {
  process: "MKT-4",
  kind: { kind: "nurture-sequence", label: "Nurture sequence to approve", plural: "Nurture sequences to approve", team: MKT, icon: "mail",
    help: "Email sequences for parked leads, one for each kind of firm. Nothing is sent until the copy is approved; edit it here first if you like." },
  source: "/mkt4/sequences?status=draft",
  key: (r) => r.id,
  map: (r) => ({
    title: `${r.segment}: ${r.name} (v${r.version})`, summary: `${plural(r.emails, "email")} on days ${r.days} · ${r.source} · by ${r.written_by}`,
    priority: (r.notes ?? []).some((n: string) => /price|customer|downloading/i.test(n)) ? "high" : "normal", due: String(r.created_at).slice(0, 10), tags: [r.segment],
    reasons: [...(r.notes ?? []), "{{first_name}}, {{company}}, {{sender_name}} and {{demo_link}} are filled for each person; an unsubscribe line is added to every email."],
    // The emails on their days, what the copy still says that it should not, and how the last version did.
    visual: visuals(
      (r.steps ?? []).length ? { type: "timeline", title: "The sequence", sub: "from the day a lead is enrolled; a reply or two clicks stop it", events: (r.steps ?? []).slice(0, 8).map((st: any, i: number) => ({
        label: `Email ${i + 1}: ${firstLine(st.subject, 60)}`, at: `day ${num(st.day)}`, detail: "", state: "next" as const })) } : null,
      (r.notes ?? []).length ? { type: "checks", title: "Fix before it goes out", items: (r.notes as string[]).slice(0, 8).map((n) => ({ label: firstLine(n, 110), state: "bad" as const })) } : null,
      num(r.results?.reached) > 0 ? { type: "parts", title: "This version so far", label: plural(num(r.results.reached), "person", "people"), caption: "reached", format: "percent",
        segments: [{ label: "Replied", value: num(r.results.reply_rate) / 100, tone: "green" }, { label: "Clicked, no reply", value: Math.max(0, num(r.results.click_rate) - num(r.results.reply_rate)) / 100, tone: "blue" }, { label: "Nothing yet", value: Math.max(0, 1 - num(r.results.click_rate) / 100), tone: "muted" }] } : null),
    facts: [fact("Firm type", r.segment), seen(fact("Emails", r.emails, "number")), seen(fact("Sent on days", r.days)), fact("This version so far", r.results?.reached ? `${r.results.reached} reached, ${r.results.click_rate ?? 0}% clicked, ${r.results.reply_rate ?? 0}% replied` : "not sent yet")],
    draft: { to: `${r.segment} leads in nurture`, subject: r.name, body: r.text, by: r.written_by },
    actions: [act.send("Approve sequence", "From now on the app sends this copy to enrolled leads of this kind; the previous version stops."), act.hold("Needs changes"), { ...act.reject("Not using it"), needsNote: false }],
  }),
  tokens: /\{\{\s*(first_name|company|sender_name|demo_link)\s*\}\}/g,
  policy: pricePolicy,
  deliver: (r, d, ctx) => approveSequence(r.id, d, ctx.user.sub),
  onDecide: async (r, d, call) => { if (d.status === "rejected") await call(`/mkt4/sequences/${encodeURIComponent(r.id)}/reject`, { method: "POST", body: {} }); },
};

const engagedAgain: WorkDef = {
  process: "MKT-4",
  kind: { kind: "nurture-engaged", label: "Interested again", plural: "Interested again", team: MKT, icon: "users",
    help: "People in a nurture sequence who clicked on more than one email (or replied, when replies wait for marketing)." },
  source: "/mkt4/engaged",
  key: (r) => `engaged:${r.id}`,
  map: (r) => ({
    title: `${r.name}${r.company ? ` (${r.company})` : ""} ${r.status === "replied" ? "replied" : `clicked ${plural(r.clicks, "link")}`}`,
    summary: `${r.segment} sequence · ${plural((r.sent ?? []).length, "email")} sent`,
    priority: r.status === "replied" ? "high" : "normal", tags: [r.segment],
    reasons: [r.status === "replied" ? "Replied to a nurture email" : `Clicked in emails ${(r.clicked_steps ?? []).join(", ")} (clicks within 2 minutes of delivery are mail scanners and are not counted)`],
    visual: visuals((r.sent ?? []).length ? { type: "timeline", title: "What they did with the emails", events: (r.sent as any[]).slice(0, 8).map((x) => ({
      label: `Email ${x.step}: ${firstLine(x.subject, 56)}`, at: when(String(x.at).replace("T", " ").slice(0, 16)),
      detail: (r.clicked_steps ?? []).includes(x.step) ? "clicked" : x.status === "sent" ? "no click" : x.status,
      state: (r.clicked_steps ?? []).includes(x.step) ? "active" as const : "done" as const })) } : null),
    facts: [fact("Email", r.email), fact("Role", r.job_title || "not given"), seen(fact("Clicks", r.clicks, "number"))],
    actions: [act.approve("Hand to sales", "The SDR is told and gets a HubSpot task; the emails stop."), act.done("Keep in the sequence"), { ...act.reject("Stop the emails"), needsNote: false }],
  }),
  onDecide: async (r, d, call) => {
    if (d.status === "approved") await call(`/mkt4/handoff/${encodeURIComponent(r.lead_id)}`, { method: "POST", body: { why: r.status === "replied" ? "replied to a nurture email" : `clicked ${r.clicks} links in nurture emails` } });
    if (d.status === "rejected") await call(`/mkt4/enrolments/${encodeURIComponent(r.id)}/stop`, { method: "POST", body: {} });
  },
};

const battlecards: WorkDef = {
  process: "MKT-5",
  kind: { kind: "battlecard", label: "Battlecard to update", plural: "Battlecards", team: MKT, icon: "tag", knowledge: true, help: "What review sites say now, against what our battlecards say." },
  source: "/mkt5/competitors",
  key: (r) => r.product,
  map: (r) => ({
    title: r.product === "Ledgerline" ? "What reviewers say about us" : `Battlecard: ${r.product}`,
    summary: `${plural(r.reviews, "review")} · avg ${Number(r.avg_rating).toFixed(1)}★ · card from ${r.battlecard_updated || "never"}`,
    priority: r.product === "Ledgerline" ? "high" : (r.changed_since_card ?? []).length ? "high" : "normal", score: r.reviews, due: r.latest_review,
    reasons: [...(r.changed_since_card ?? []).slice(0, 3).map((c: string) => `Changed since the card: ${c}`), r.praised_for ? `Praised: ${r.praised_for}` : "", r.complaints ? `Complaints: ${r.complaints}` : "", r.battlecard_updated ? `Battlecard last updated ${r.battlecard_updated}` : ""].filter(Boolean),
    quote: (r.quotes ?? []).slice(0, 6).join("\n"), quoteLabel: "Latest reviews",
    // Stars as rating bars (the template's product-review block, Jakob's Law) and how old the card is.
    visual: visuals(
      (r.stars ?? []).some((n: number) => n > 0) ? { type: "bars", title: `${Number(r.avg_rating).toFixed(1)}★ from ${plural(num(r.reviews), "review")}`, format: "number",
        rows: [5, 4, 3, 2, 1].map((k) => ({ label: `${k}★`, value: num(r.stars[k - 1]), tone: k <= 2 ? "red" as const : k === 3 ? "yellow" as const : "green" as const })) } : null,
      { type: "checks", title: "The card", items: [
        r.card_day ? { label: `Card written ${r.battlecard_updated}: ${Math.round(daysBetween(now().slice(0, 10) || r.latest_review, r.card_day) / 30)} months ago`, state: daysBetween(now().slice(0, 10) || r.latest_review, r.card_day) > 180 ? "bad" as const : "ok" as const } : { label: "No card yet", state: "bad" as const },
        (r.changed_since_card ?? []).length ? { label: `${plural(r.changed_since_card.length, "review")} say the product changed since`, state: "bad" as const } : { label: "No review says the product changed since", state: "ok" as const },
        { label: `Latest review ${r.latest_review}`, state: "info" as const }] }),
    facts: [seen(fact("Reviews", r.reviews, "number")), seen(fact("Average rating", Number(r.avg_rating).toFixed(1))), seen(fact("Latest review", r.latest_review, "date")), fact("Card says", firstLine(r.battlecard_says || "(no card)", 200))],
    actions: [act.approve("Publish update"), act.hold("Check with sales")],
  }),
  ai: [{ id: "card", label: "Rewrite battlecard from reviews", path: (r) => `/mkt5/card/${encodeURIComponent(r.product)}`, when: (r) => r.product !== "Ledgerline",
    toDraft: (resp) => ({ subject: `${resp.product} battlecard`, body: [`Positioning: ${resp.positioning}`, "", "Their weaknesses:", ...(resp.their_weaknesses ?? []).map((x: string) => `- ${x}`), "", "How we win:", ...(resp.how_we_win ?? []).map((x: string) => `- ${x}`), "", "Watch out:", ...(resp.watch_out ?? []).map((x: string) => `- ${x}`)].join("\n"), by: resp.written_by ?? "rules" }) }],
};

// ---------- MKT-6 Social posts ----------
const socialPosts: WorkDef = {
  process: "MKT-6",
  kind: { kind: "social-post", label: "Social post", plural: "Social posts", team: MKT, icon: "chat",
    help: "Posts written in Social posts, waiting for approval, to post by hand, or that failed to publish.",
    board: { id: "social", title: "Social posts", lanes: [{ id: "draft", label: "To approve" }, { id: "manual", label: "Post by hand", tone: "yellow" }, { id: "failed", label: "Failed", tone: "red" }] } },
  source: "/mkt6/queue",
  key: (r) => r.key,
  map: (r) => {
    const bad = (r.checks ?? []).filter((c: any) => !c.ok);
    const sched = r.scheduled_at ? `scheduled ${r.scheduled_at}` : "publishes when approved";
    return {
      title: `${r.channel}: ${firstLine(r.text).slice(0, 90)}`,
      summary: r.state === "draft" ? `${r.connected ? sched : "channel not connected: you post it by hand"} · by ${r.created_by || "someone"}` : r.state === "manual" ? "Approved. Post it on the channel, then paste the link here." : `Publishing failed: ${String(r.error ?? "").slice(0, 120)}`,
      priority: r.state === "failed" ? "high" : bad.length ? "high" : "normal",
      due: (r.scheduled_at || "").slice(0, 10), lane: r.state, owner: r.created_by, tags: [r.channel, r.topic].filter(Boolean),
      reasons: [
        r.state === "draft" ? "Nothing is published until you approve it." : r.state === "manual" ? `${r.channel} is not connected: copy the text, post it, then mark it posted with the link in the note.` : `The ${r.channel} API refused it. Fix and approve again, or post it by hand.`,
        ...bad.map((c: any) => `${c.label}: ${c.value}`),
        r.source?.title ? `Written from: ${r.source.title}` : "",
      ].filter(Boolean),
      // Length against the channel's limit (or the 500 that reads well on LinkedIn), and the checks that failed.
      visual: visuals(
        { type: "meter", title: `${r.channel}: length`, value: num(r.length), max: Math.max(num(r.limit) > 5000 ? 700 : num(r.limit, 280), num(r.length)), format: "number",
          label: `${num(r.length)}`, caption: "characters", tone: num(r.length) > num(r.limit, Infinity) ? "red" : num(r.limit) > 5000 && num(r.length) > 500 ? "yellow" : "primary",
          mark: num(r.limit) > 5000 ? { value: 500, label: "500: reads well" } : { value: num(r.limit, 280), label: `${num(r.limit, 280)}: the limit` } },
        bad.length ? { type: "checks", title: "Checks", items: bad.slice(0, 8).map((c: any) => ({ label: `${c.label}: ${firstLine(String(c.value), 60)}`, state: "bad" as const })) } : null),
      facts: [fact("Channel", r.channel), seen(fact("Length", r.limit > 5000 ? `${r.length} characters (aim for under 500)` : `${r.length} / ${r.limit}`, "text", r.length > r.limit ? "red" : "")), fact("Link", r.link || "none", r.link ? "url" : "text"), fact("Scheduled", r.scheduled_at || "on approval"), fact("Written by", r.written_by)],
      draft: { to: `${r.channel} (company page)`, subject: "", body: r.text, by: r.written_by, limit: r.limit },
      actions: r.state === "manual"
        ? [act.done("Mark as posted", "Paste the post's link in the note so engagement can be tracked."), { ...act.reject("Not posting"), needsNote: false }]
        : r.state === "failed"
          ? [act.send("Try again", `Sends it to ${r.channel} again.`), act.done("Posted by hand instead", "The channel is not answering: post it yourself and paste the link in the note."), { ...act.reject("Drop it"), needsNote: false }]
          : [act.send(r.connected ? (r.scheduled_at ? "Approve for the scheduled time" : "Approve and publish") : "Approve", r.connected ? "Publishes on the channel. Nothing else is posted." : "Approves the text; you post it on the channel yourself."), act.hold("Needs changes"), { ...act.reject("Drop it"), needsNote: false }],
    };
  },
  checks: () => [],
  onDecide: async (r, d, call) => { await call(`/mkt6/decide/${encodeURIComponent(r.id)}`, { method: "POST", body: { status: d.status, note: d.note, draft: d.draft } }); },
  ai: [{ id: "rewrite", label: "Rewrite for this channel", hint: "Same facts, clearer, fits the channel's length and style.", path: (r) => `/mkt6/rewrite/${encodeURIComponent(r.id)}`, when: (r) => r.state !== "manual",
    toDraft: (resp, r) => ({ to: `${r.channel} (company page)`, subject: "", body: resp.text ?? r.text, by: resp.written_by ?? "rules", limit: r.limit }) }],
};

// ---------- MKT-7 Competitor news ----------
const competitorNews: WorkDef = {
  process: "MKT-7",
  kind: { kind: "competitor-news", label: "Competitor news", plural: "Competitor news", team: MKT, icon: "help",
    help: "News about the five competitors, collected every few hours, with stories about namesakes filtered out." },
  source: "/mkt7/review",
  key: (r) => r.news_id,
  map: (r) => ({
    title: `${r.competitor}: ${r.title}`,
    summary: `${r.type} · ${r.source} · ${String(r.published_at).slice(0, 10)}`,
    priority: r.relevance >= 0.8 && ["pricing", "product", "outage"].includes(r.type) ? "high" : "normal", score: r.relevance * 100,
    tags: [r.competitor, r.type],
    reasons: [r.so_what, `Battlecard for ${r.competitor} last updated October 2025`].filter(Boolean),
    quote: r.snippet, quoteLabel: "From the story",
    visual: visuals({ type: "meter", title: "Relevance to our deals", sub: `${r.type} · ${when(String(r.published_at).slice(0, 16))}`, value: num(r.relevance), max: 1, format: "percent",
      label: `${Math.round(num(r.relevance) * 100)}%`, caption: "relevant", tone: num(r.relevance) >= 0.8 ? "primary" : "muted", mark: { value: 0.8, label: "80%: tell sales" } }),
    facts: [fact("Competitor", r.competitor), fact("Type", r.type), seen(fact("Relevance", r.relevance, "percent")), fact("Source", r.source), fact("Published", String(r.published_at).slice(0, 16)), fact("Link", r.url, "url"), fact("Read by", r.by)],
    draft: r.battlecard_line ? { to: `Battlecard: ${r.competitor}`, subject: "", body: r.battlecard_line, by: r.by } : null,
    actions: [
      act.send("Add to battlecard", "Saved for the next battlecard rewrite (Keep battlecards current) and shown to sales."),
      { id: "sales", label: "Tell sales", status: "escalated", variant: "default", hint: "Sales sees it in their competitor notes." },
      { id: "dismiss", label: "Not relevant", status: "rejected", variant: "default", hint: "" },
    ],
  }),
  checks: () => [],
  onDecide: async (r, d, call) => { await call(`/mkt7/decide/${encodeURIComponent(r.news_id)}`, { method: "POST", body: { status: d.status, draft: d.draft } }); },
};

export const views: ViewsOf = {
  "MKT-1": {
    work: [contentIdeas, blogDrafts],
    insights: [{ id: "mkt1-watch", title: "Topics you watch", topic: "Growth & pipeline", kind: "table", source: "/mkt1/watch", order: 48,
      description: "Mentions in support tickets, prospect messages, deal notes, reviews, competitor news and webinar questions over 6 months, next to Google searches (SerpApi or an imported trends.google.com CSV).",
      map: (rows) => ({ columns: [{ key: "name", label: "Topic" }, { key: "mentions_6m", label: "Mentions (6 m)", format: "number" }, { key: "by_source", label: "Where" }, { key: "search_trend", label: "Google searches" }, { key: "trends_link", label: "Google Trends", format: "url" }], rows }) }],
  },
  "MKT-2": {
    work: [budgetPlan],
    insights: [
      { id: "mkt2-plan", title: "Budget plan for next quarter", topic: "Growth & pipeline", kind: "table", source: "/mkt2/plan", order: 49,
        description: "Money moves from channels under the ARR-per-dollar floor to the best returners, capped per quarter, with a test budget kept everywhere. Expected effect halved for diminishing returns.",
        map: (p) => ({ caption: `Moves ${usd(p.moved_per_quarter)} a quarter; expected about +${usd(p.expected_arr_change_per_quarter)} ARR a quarter`,
          columns: [{ key: "channel", label: "Channel" }, { key: "quarterly_spend", label: "Now / quarter", format: "currency" }, { key: "arr_per_dollar", label: "ARR per $", format: "number" }, { key: "trend", label: "Trend" }, { key: "action", label: "Plan" }, { key: "new_quarterly_spend", label: "New / quarter", format: "currency" }, { key: "why", label: "Why" }], rows: p.rows.map((r: any) => ({ ...r, arr_per_dollar: Math.round(r.arr_per_dollar * 100) / 100 })) }) },{ id: "mkt2-return", title: "ARR won per $1 of spend, by channel", topic: "Growth & pipeline", kind: "visual", source: "/mkt2/plan", order: 49.5,
        description: "Last 12 months; channels under the floor lose budget in the plan. Channels with no recorded spend are not shown.",
        map: (p) => ({ type: "bars", title: "", format: "currency", ref: { value: num(p.floor), label: `floor ${usd2(p.floor)} of ARR per $1` },
          rows: [...(p.rows ?? [])].sort((a: any, b: any) => num(b.arr_per_dollar) - num(a.arr_per_dollar)).map((x: any) => ({ label: x.channel, value: num(x.arr_per_dollar),
            tone: num(x.arr_per_dollar) < num(p.floor) ? "red" as const : "" as const, note: `${usd(x.won_arr_12m)} from ${usd(x.spend_12m)}` })) }) },
      { id: "mkt2-flow", title: "From channel to deal to win", topic: "Growth & pipeline", kind: "chart", source: "/mkt2/channels", order: 50.5,
        description: "Last 12 months: deals by the channel their lead came from, and how many were won (the width is the number of deals). Leads that never became a deal are in the table above.",
        map: (rows) => {
          const ch = (rows ?? []).filter((r: any) => num(r.opportunities) > 0).sort((a: any, b: any) => num(b.opportunities) - num(a.opportunities));
          const links = [
            ...ch.map((r: any) => ({ source: r.channel, target: "Won", value: num(r.won) })),
            ...ch.map((r: any) => ({ source: r.channel, target: "Lost or still open", value: Math.max(0, num(r.opportunities) - num(r.won)) }))].filter((l) => l.value > 0);
          return { type: "sankey", format: "number", nodes: [...ch.map((r: any) => ({ name: r.channel })), { name: "Won" }, { name: "Lost or still open" }], links, rows: links };
        } },
      { id: "mkt2-channels", title: "Channels followed through to revenue", topic: "Growth & pipeline", kind: "table", source: "/mkt2/channels", order: 50,
      description: "Last 12 months. Cost per lead hides it: ARR won per dollar is the number to move budget by. Wins count by close date; channels with no recorded spend (direct, outbound, partners) show no cost rather than $0.",
      map: (rows) => ({ columns: [{ key: "channel", label: "Channel" }, { key: "spend", label: "Spend", format: "currency" }, { key: "sessions", label: "Sessions", format: "number" }, { key: "leads", label: "Leads", format: "number" }, { key: "won", label: "Won", format: "number" }, { key: "won_arr", label: "ARR won", format: "currency" }, { key: "cost_per_lead", label: "Cost/lead", format: "currency" }, { key: "cost_per_win", label: "Cost/win", format: "currency" }, { key: "arr_per_dollar", label: "ARR per $", format: "number" }], rows: [...rows].sort((a: any, b: any) => (b.arr_per_dollar ?? -1) - (a.arr_per_dollar ?? -1) || b.won_arr - a.won_arr) }) }],
  },
  "MKT-3": {
    work: [attendeeFollowups, eventFollowups],
    insights: [{ id: "mkt3-events", title: "Webinars: who came and who stayed", topic: "Growth & pipeline", kind: "table", source: "/mkt3/events", order: 52,
      description: "From the attendee reports. 'Still there at' shows where people drop off; a bounced invitation means the contact has probably left the firm.",
      map: (rows) => ({ columns: [{ key: "date", label: "Date", format: "date" }, { key: "name", label: "Event" }, { key: "registered", label: "Registered", format: "number" }, { key: "show_rate", label: "Show rate %", format: "number" }, { key: "avg_minutes", label: "Avg min", format: "number" }, { key: "retention", label: "Still there at" }, { key: "never_got_email", label: "Bounced", format: "number" }, { key: "asked_questions", label: "Asked", format: "number" }], rows }) }],
  },
  "MKT-4": {
    work: [sequenceApprovals, nurture, engagedAgain],
    insights: [{ id: "mkt4-results", title: "Nurture: what each sequence gets", topic: "Growth & pipeline", kind: "table", source: "/mkt4/stats", order: 53,
      description: "People reached, clicked and replied per sequence version. Clicks within 2 minutes of delivery are mail scanners and are left out; opens are not used (Apple Mail opens every email by itself).",
      map: (s) => ({ caption: `${s.enrolled} enrolled · ${s.emails_sent} emails sent · ${s.with_sales} back with sales · ${s.unsubscribed} unsubscribed`,
        columns: [{ key: "segment", label: "Firm type" }, { key: "version", label: "v", format: "number" }, { key: "status", label: "Status" }, { key: "reached", label: "Reached", format: "number" }, { key: "click_rate", label: "Clicked %", format: "number" }, { key: "reply_rate", label: "Replied %", format: "number" }, { key: "with_sales", label: "To sales", format: "number" }, { key: "unsubscribe_rate", label: "Unsubscribed %", format: "number" }], rows: s.sequences }) }],
  },
  "MKT-5": { work: [battlecards] },
  "MKT-6": {
    work: [socialPosts],
    insights: [
      { id: "mkt6-engagement", title: "Social engagement (90 days)", topic: "Growth & pipeline", kind: "kpis", source: "/mkt6/performance", order: 55, narrate: "/mkt6/learn",
        description: "Engagement rate = reactions, comments, shares and clicks per impression. Collected from the channels every few hours.",
        map: (p) => [
          { label: "Posts", value: p.posts, format: "number" }, { label: "Impressions", value: p.impressions, format: "number" },
          { label: "Engagement rate", value: pctTxt(p.rate), format: "text" }, { label: "Link clicks", value: p.clicks, format: "number" },
          { label: "Best channel", value: p.by_channel[0] ? `${p.by_channel[0].key} ${pctTxt(p.by_channel[0].rate)}` : "n/a", format: "text" },
          { label: "Best topic", value: p.by_topic[0] ? `${p.by_topic[0].key} ${pctTxt(p.by_topic[0].rate)}` : "n/a", format: "text" },
          { label: "Best time", value: p.best_slots[0]?.key ?? "n/a", format: "text" },
        ] },
      { id: "mkt6-monthly", title: "Social impressions by channel", topic: "Growth & pipeline", kind: "chart", source: "/mkt6/performance", order: 56,
        map: (p) => ({ type: "bar", x: "month", rows: p.monthly, series: ["LinkedIn", "Facebook", "X"].map((k) => ({ key: k, label: k })), format: "number" }) },
      { id: "mkt6-top", title: "Best social posts", topic: "Growth & pipeline", kind: "table", source: "/mkt6/performance", order: 57,
        map: (p) => ({ columns: [{ key: "published_at", label: "Date", format: "date" }, { key: "channel", label: "Channel" }, { key: "topic", label: "Topic" }, { key: "text", label: "Post" }, { key: "impressions", label: "Impressions", format: "number" }, { key: "rate", label: "Engagement", format: "percent" }],
          rows: p.top.map((t: any) => ({ ...t, text: firstLine(t.text).slice(0, 90) })) }) },
    ],
  },
  "MKT-7": {
    work: [competitorNews],
    insights: [{ id: "mkt7-news", title: "Competitor news (90 days)", topic: "Growth & pipeline", kind: "table", source: "/mkt7/summary", order: 58,
      description: "Collected automatically from news searches and feeds. Stories about namesakes are filtered out before anyone sees them.",
      map: (s) => ({ caption: `${s.relevant} relevant of ${s.collected} collected (${s.filtered_out} filtered out)`,
        columns: [{ key: "date", label: "Date", format: "date" }, { key: "competitor", label: "Competitor" }, { key: "type", label: "Type" }, { key: "headline", label: "Headline" }, { key: "so_what", label: "So what" }], rows: s.latest }) }],
  },
};
