// Account health (CS-3), shared by Customer Success, Operations (customer list)
// and the customer page. Points-based so every score can be explained;
// computed "as of" a date so it can be backtested and its history shown.
//
// Start at 75 and add the points below (score kept between 0 and 100):
//   usage          seat use (<40% -25, <60% -12, >90% +5) plus 3-month active-user trend
//                  (< -30% -25, < -15% -12, > +10% +5). One signal, so together capped at -35.
//   invoicing      invoices sent through the product, 3-month trend: < -40% -10, < -20% -5
//   integrations   none connected -5
//   complaints     -10, -15, -20 for 1, 2, 3+ in 90 days
//   low CSAT       a ticket rated 1-2 in 90 days -8
//   NPS            latest 0-6: -15, or -8 when older than 180 days; 9-10 in the last 180 days +5
//   NPS silence    answered before, then skipped the last 2 surveys -5
//   stale ticket   a ticket open more than 30 days -5
//   late payment   an invoice more than 30 days past due -10
import { addDays, addMonths, daysBetween } from "./clock.js";
import { isComplaint, links } from "./context.js";
import type { Hub } from "./data/hub.js";
import type { Ticket } from "./data/schema.js";
import { cfg } from "./platform.js";

export interface Reason { factor: string; points: number; detail: string }
export interface Health { score: number; band: "red" | "amber" | "green"; reasons: Reason[] }

const START = 75;
/** Where every score starts (the reader's waterfall begins here). */
export const HEALTH_START = START;
const USAGE_FLOOR = -35;
/** Open at a date: created on or before it and not solved by then (status is only known for today). */
const openAt = (t: Ticket, asOf: string, today: string) => t.created_at.slice(0, 10) <= asOf && (t.solved_at ? t.solved_at.slice(0, 10) > asOf : asOf >= today ? !/solved|closed/i.test(t.status) : true);

/** Survey waves: months in which at least 20 customers answered. */
function surveyWaves(hub: Hub) {
  const n = new Map<string, number>();
  for (const r of hub.nps) n.set(r.survey_date.slice(0, 7), (n.get(r.survey_date.slice(0, 7)) ?? 0) + 1);
  return [...n].filter(([, k]) => k >= 20).map(([m]) => m).sort();
}

export async function health(hub: Hub, id: string, asOf: string): Promise<Health> {
  const L = await links();
  const asOfMonth = asOf.slice(0, 7);
  // A month's usage is only complete once the month is over; at a month end it counts.
  const usage = hub.usageOf(id).filter((u) => u.month < asOfMonth || (u.month === asOfMonth && addDays(asOf, 1).slice(0, 7) !== asOfMonth));
  const last = usage.at(-1), ago3 = usage.at(-4);
  const reasons: Reason[] = [];
  const add = (factor: string, points: number, detail: string) => { if (points) reasons.push({ factor, points, detail }); };

  if (last && last.seats_purchased) {
    const util = (last.active_users ?? 0) / last.seats_purchased;
    const seat = util < 0.4 ? -25 : util < 0.6 ? -12 : util > 0.9 ? 5 : 0;
    let trendPts = 0, trendTxt = "";
    if (ago3 && ago3.active_users) {
      const trend = ((last.active_users ?? 0) - ago3.active_users) / ago3.active_users;
      trendPts = trend < -0.3 ? -25 : trend < -0.15 ? -12 : trend > 0.1 ? 5 : 0;
      if (trendPts) trendTxt = `, ${ago3.active_users} → ${last.active_users} active users since ${ago3.month}`;
    }
    add("usage", Math.max(USAGE_FLOOR, Math.min(10, seat + trendPts)), `${last.active_users}/${last.seats_purchased} seats active in ${last.month}${trendTxt}`);
  } else add("usage", -10, "no usage data");
  if (last && ago3 && (ago3.invoices_created ?? 0) >= 5) {
    const v = ((last.invoices_created ?? 0) - (ago3.invoices_created as number)) / (ago3.invoices_created as number);
    add("invoicing", v < -0.4 ? -10 : v < -0.2 ? -5 : 0, `invoices sent through the product ${ago3.invoices_created} → ${last.invoices_created} since ${ago3.month}`);
  }
  if (last && (last.integrations_connected ?? 0) === 0) add("integrations", -5, "no integration connected");

  const all = L.ticketsOf(id);
  const recent = all.filter((t) => t.created_at.slice(0, 10) <= asOf && t.created_at.slice(0, 10) >= addDays(asOf, -90));
  const complaints = recent.filter(isComplaint);
  add("complaints", complaints.length ? -10 - 5 * Math.min(2, complaints.length - 1) : 0, `${complaints.length} complaint ticket(s) in 90 days: ${complaints.map((t) => t.ticket_id).join(", ")}`);
  const low = recent.filter((t) => t.csat !== null && (t.csat as number) <= 2 && (!t.solved_at || t.solved_at.slice(0, 10) <= asOf));
  add("low CSAT", low.length ? -8 : 0, `${low.map((t) => `${t.ticket_id} rated ${t.csat}/5`).join(", ")}`);
  const stale = all.filter((t) => openAt(t, asOf, hub.asOf) && daysBetween(t.created_at, asOf) > 30);
  add("stale ticket", stale.length ? -5 : 0, stale.map((t) => `${t.ticket_id} open ${daysBetween(t.created_at, asOf)} days`).join(", "));

  const answers = hub.npsOf(id).filter((n) => n.survey_date <= asOf).sort((a, b) => b.survey_date.localeCompare(a.survey_date));
  const nps = answers[0];
  if (nps) {
    const age = daysBetween(nps.survey_date, asOf), s = nps.score ?? 0;
    const old = age > 180;
    add("NPS", s <= 6 ? (old ? -8 : -15) : s >= 9 && !old ? 5 : 0, `latest NPS ${s} on ${nps.survey_date}${old ? ` (${Math.round(age / 30)} months old)` : ""}${nps.comment ? `: "${nps.comment}"` : ""}`);
    const skipped = surveyWaves(hub).filter((m) => m > nps.survey_date.slice(0, 7) && m <= addMonths(asOfMonth, -1));
    add("NPS silence", skipped.length >= 2 ? -5 : 0, `answered until ${nps.survey_date.slice(0, 7)}, skipped the ${skipped.join(" and ")} surveys`);
  }

  const overdue = hub.invoicesOf(id).filter((i) => i.due_date < asOf && (i.paid_date === "" || i.paid_date > asOf) && !/void|written_off/i.test(i.status));
  add("late payment", overdue.some((i) => daysBetween(i.due_date, asOf) > 30) ? -10 : 0, `${overdue.length} invoice(s) unpaid past due`);

  const score = Math.max(0, Math.min(100, START + reasons.reduce((s, r) => s + r.points, 0)));
  const red = Number(cfg("cs3_red_below") ?? 50), amber = Number(cfg("cs3_amber_below") ?? 70);
  return { score, band: score < red ? "red" : score < amber ? "amber" : "green", reasons: reasons.sort((a, b) => a.points - b.points) };
}

const monthEnd = (ym: string) => addDays(`${addMonths(ym, 1)}-01`, -1);

/** Score at the end of each of the last `months` months, then today. */
export async function healthHistory(hub: Hub, id: string, asOf: string, months = 6) {
  const out: { at: string; score: number; band: string; reasons: Reason[] }[] = [];
  for (let k = months; k >= 1; k--) {
    const at = monthEnd(addMonths(asOf.slice(0, 7), -k));
    out.push({ at, ...(await health(hub, id, at)) });
  }
  if (out.at(-1)?.at !== asOf) out.push({ at: asOf, ...(await health(hub, id, asOf)) });
  return out;
}

/** What moved the score between two points: one line per factor whose points changed. */
export function healthChanges(history: Awaited<ReturnType<typeof healthHistory>>) {
  const out: { at: string; from: number; to: number; lines: string[] }[] = [];
  for (let i = 1; i < history.length; i++) {
    const a = history[i - 1], b = history[i];
    const pa = new Map(a.reasons.map((r) => [r.factor, r])), pb = new Map(b.reasons.map((r) => [r.factor, r]));
    const lines: string[] = [];
    for (const f of new Set([...pa.keys(), ...pb.keys()])) {
      const x = pa.get(f)?.points ?? 0, y = pb.get(f)?.points ?? 0;
      if (x === y) continue;
      const sign = (n: number) => (n > 0 ? `+${n}` : `${n}`);
      lines.push(`${f[0].toUpperCase()}${f.slice(1)} ${sign(x)} → ${sign(y)}: ${pb.get(f)?.detail || "no longer counts"}`);
    }
    if (lines.length || a.score !== b.score) out.push({ at: b.at, from: a.score, to: b.score, lines });
  }
  return out;
}

export interface NextStep { who: string; team: string; step: string; why: string; due: string }

/** Who should do what, from the rules. Shown on the customer page; nothing is sent from here. */
export async function nextSteps(hub: Hub, id: string, h: Health): Promise<NextStep[]> {
  const c = hub.customer(id);
  if (!c || c.status !== "active") return [];
  const L = await links();
  const asOf = hub.asOf;
  const steps: NextStep[] = [];
  const days = c.renewal_date ? daysBetween(asOf, c.renewal_date) : null;
  const contacts = hub.contactsOf(id).filter((x) => !/left|bounce/i.test(x.status ?? ""));
  const main = contacts.find((x) => x.is_billing_contact) ?? contacts[0];
  const ar = hub.employees.find((e) => /AR Specialist/i.test(e.title) && !e.end_date)?.name ?? "Finance";
  const headSupport = hub.employees.find((e) => /Head of Support/i.test(e.title) && !e.end_date)?.name ?? "Head of Support";
  const top = h.reasons.filter((r) => r.points < 0).slice(0, 2).map((r) => r.factor).join(" and ");
  const renewalOpp = L.oppsOf(id).find((o) => /renewal/i.test(o.type) && !/closed/i.test(o.stage));

  if (h.band !== "green") {
    const soon = days !== null && days >= 0 && days <= 90;
    steps.push({ who: c.owner || "Account manager", team: "Customer Success",
      step: `Call ${main ? main.name : "the customer"}${soon ? ` before the renewal on ${c.renewal_date} (${days} days)` : ""} and find out why ${top || "health"} dropped.`,
      why: `Health ${h.score} (${h.band}).`, due: soon ? addDays(asOf, Math.min(7, Math.max(1, days - 21))) : addDays(asOf, 14) });
    if (soon && renewalOpp && /not started/i.test(renewalOpp.stage)) steps.push({ who: c.owner || "Account manager", team: "Customer Success", step: `Start the renewal deal ${renewalOpp.opportunity_id}.`, why: `Still "${renewalOpp.stage}" ${days} days before renewal.`, due: addDays(asOf, 3) });
    if (contacts.length <= 1) steps.push({ who: c.owner || "Account manager", team: "Customer Success", step: `Add a second contact: only ${main?.name ?? "one person"} is on file.`, why: "One contact is a single point of failure at renewal.", due: addDays(asOf, 14) });
    if (h.band === "red" && soon) steps.push({ who: ar, team: "Finance", step: `Hold the renewal invoice and any price change until ${c.owner || "the account manager"} has spoken to them.`, why: "A price rise on an unhappy account invites a dispute or a cancellation.", due: c.renewal_date });
  }
  for (const t of L.ticketsOf(id).filter((t) => openAt(t, asOf, asOf) && daysBetween(t.created_at, asOf) > 14)) {
    steps.push({ who: t.assignee || headSupport, team: "Support", step: `Answer or close ${t.ticket_id} "${t.subject}".`, why: `Open ${daysBetween(t.created_at, asOf)} days (status ${t.status}).`, due: addDays(asOf, 2) });
  }
  for (const t of L.ticketsOf(id).filter((t) => t.csat !== null && (t.csat as number) <= 2 && t.created_at.slice(0, 10) >= addDays(asOf, -90))) {
    steps.push({ who: t.assignee || headSupport, team: "Support", step: `Contact them about ${t.ticket_id} "${t.subject}" (rated ${t.csat}/5) and check the answer fixed it.`, why: "Low ratings that get no follow-up show up later as churn.", due: addDays(asOf, 3) });
  }
  return steps;
}

/** Everything the customer page and the assistant need to explain a score. */
export async function healthExplained(hub: Hub, id: string) {
  const now = await health(hub, id, hub.asOf);
  const history = await healthHistory(hub, id, hub.asOf);
  return { ...now, start: START, as_of: hub.asOf, history: history.map((x) => ({ at: x.at, score: x.score, band: x.band })), changes: healthChanges(history), next_steps: await nextSteps(hub, id, now) };
}
