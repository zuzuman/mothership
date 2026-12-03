// SAL-2 to SAL-6. Each process = rules over HubSpot data, with AI only where
// text has to be read or written.
import {discountRule} from "../lib/policy.js";
import {z} from "zod";
import {addDays, daysBetween} from "../lib/clock.js";
import {customerContext, links} from "../lib/context.js";
import {data, type Hub} from "../lib/data/hub.js";
import type {Lead, Opportunity} from "../lib/data/schema.js";
import {aiJson, writtenBy} from "../lib/llm.js";
import {cfg} from "../lib/platform.js";
import {
  decisionActions,
  decisionColumn,
  groupBy,
  memo,
  money,
  pct,
  sum,
  type ProcessDef
} from "../lib/tool.js";
import {icpScore} from "./sal1-leads.js";
import {priceList, priceMap} from "../lib/pricing.js";
import {productLine} from "../lib/company.js";
import {registerProspecting, SAL2_CONFIG, SAL2_WORKSPACE} from "./sal2-prospecting.js";
import {
  dealHistory,
  hygieneFlags,
  nextStep,
  registerHygiene,
  SAL5_WORKSPACE
} from "./sal5-hygiene.js";

const isClosed = (o: Opportunity) => /closed/i.test(o.stage);
const isWon = (o: Opportunity) => /won/i.test(o.stage);
const newBiz = (o: Opportunity) => o.type === "new";
const written = writtenBy;

// Annual list price per seat, minimum seats and platform fee per plan, from the price list (lib/pricing.ts).
const prices = (hub: Hub) => priceMap(hub.doc("pricing_and_packaging.md"));
const planInfo = (hub: Hub, plan: string) => priceList(hub.doc("pricing_and_packaging.md")).find((p) => p.plan.toLowerCase() === plan.toLowerCase());

// ---------- SAL-2 Outbound ----------
async function outboundTargets() {
  const hub = await data();
  const L = await links();
  const lostAgo = addDays(hub.asOf, -180);
  const lost = hub.opportunities.filter((o) => newBiz(o) && /lost/i.test(o.stage) && o.close_date <= lostAgo && !o.customer_id);
  const leadById = new Map(hub.leads.map((l) => [l.lead_id, l]));
  const notNow = hub.leads.filter((l) => /not_now/i.test(l.status) && l.created_at <= lostAgo && !L.lead.get(l.lead_id)?.customer_id);
  // What good customers look like: industries with the best retention
  const ind = groupBy(hub.customers, (c) => c.industry);
  const retention = new Map([...ind].map(([k, cs]) => [k, pct(cs.filter((c) => c.status === "active").length, cs.length)]));
  const rows = [
    ...lost.map((o) => {
      const l = leadById.get(o.lead_id);
      return {
        key: o.opportunity_id,
        company: o.account_name,
        contact: l ? `${l.first_name} ${l.last_name} <${l.email}>` : "",
        origin: `Lost ${o.close_date}: ${o.lost_reason}${o.competitor ? ` (${o.competitor})` : ""}`,
        industry: l?.industry ?? "",
        size: l?.company_size ?? null,
        size_band: l?.size_band ?? "",
        icp: l ? icpScore(l) : 40,
        reason: o.lost_reason
      };
    }),
    ...notNow.slice(-1500).map((l) => ({
      key: l.lead_id,
      company: l.company,
      contact: `${l.first_name} ${l.last_name} <${l.email}>`,
      origin: `Said "not now" on ${l.created_at.slice(0, 10)} (${l.form})`,
      industry: l.industry,
      size: l.company_size,
      size_band: l.size_band,
      icp: icpScore(l),
      reason: "not now"
    })),
  ].map((r) => ({
    ...r,
    retention_in_industry: retention.get(r.industry) ?? null,
    priority: Math.round(r.icp * 0.7 + (retention.get(r.industry) ?? 0.7) * 30 + (/timing|no decision|not now/i.test(r.reason) ? 10 : /price/i.test(r.reason) ? 5 : 0))
  }));
  return rows.sort((a, b) => b.priority - a.priority).slice(0, 200);
}

// ---------- SAL-3 Demo prep ----------
/** Reference customers: same industry, similar firm size (staff), using the product well and happy. */
async function referenceCustomers(industry: string, employees: number, hub: Hub, n = 3) {
  const out = [];
  for (const c of hub.customers.filter((x) => x.status === "active" && (!industry || x.industry === industry))) {
    const u = hub.usageOf(c.customer_id).at(-1);
    const util = u && u.seats_purchased ? (u.active_users ?? 0) / u.seats_purchased : 0;
    const nps = hub.npsOf(c.customer_id).sort((a, b) => b.survey_date.localeCompare(a.survey_date))[0]?.score ?? null;
    if (util < 0.7 || (nps !== null && nps < 8)) continue;
    out.push({
      customer: c.name,
      industry: c.industry,
      staff: c.employees,
      seats: c.seats,
      plan: c.plan,
      customer_since: c.start_date,
      utilisation: Math.round(util * 100) / 100,
      nps,
      fit: 1 / (1 + Math.abs((c.employees ?? 0) - employees) / 10)
    });
  }
  return out.sort((a, b) => b.fit - a.fit).slice(0, n).map(({fit, ...r}) => r);
}

// ---------- SAL-5 Pipeline ----------
async function pipeline() {
  const hub = await data();
  const closed = hub.opportunities.filter((o) => newBiz(o) && isClosed(o));
  const winBy = (k: (o: Opportunity) => string) => new Map([...groupBy(closed, k)].map(([g, os]) => [g, pct(os.filter(isWon).length, os.length)]));
  const sizeRate = winBy((o) => sizeBand(o.employees)),
    overall = pct(closed.filter(isWon).length, closed.length);
  // How long won deals usually take from creation to close: a deal open much longer than that is at risk.
  const days = closed.filter(isWon).map((o) => daysBetween(o.created_date, o.close_date)).sort((a, b) => a - b);
  const typical = days.length ? days[Math.floor(days.length / 2)] : 60;
  const staleDays = Number(cfg("sal5_stale_days") ?? 21);
  const notes = groupBy(hub.deal_notes, (n) => n.opportunity_id);
  const leadById = new Map(hub.leads.map((l) => [l.lead_id, l]));
  const hist = await dealHistory();
  // Renewals are prepared in CS-2; the sales pipeline is new business.
  return hub.opportunities.filter((o) => !isClosed(o) && o.type !== "renewal").map((o) => {
    const flags: string[] = [];
    if (o.close_date < hub.asOf) flags.push(`close date ${o.close_date} has passed`);
    if (o.original_close_date && o.close_date > o.original_close_date) flags.push(`slipped ${daysBetween(o.original_close_date, o.close_date)} days from ${o.original_close_date}`);
    const age = daysBetween(o.created_date, hub.asOf);
    if (age > typical * 1.5) flags.push(`open ${age} days; won deals usually close in ${typical}`);
    const n = notes.get(o.opportunity_id) ?? [];
    if (n.length && o.last_activity_date && daysBetween(o.last_activity_date, hub.asOf) > staleDays) flags.push(`no logged activity for ${daysBetween(o.last_activity_date, hub.asOf)} days`);
    const band = sizeBand(o.employees);
    const rate = sizeRate.get(band) ?? overall;
    const who = dealContact(o.lead_id ? leadById.get(o.lead_id) : undefined);
    for (const f of hygieneFlags(o, n, who ? who.email : "", hist.get(o.opportunity_id))) if (!flags.some((x) => x.startsWith(f.split(" ")[0] + " " + f.split(" ")[1]))) flags.push(f);
    const next = nextStep(n);
    return {
      opportunity_id: o.opportunity_id,
      account_name: o.account_name,
      type: o.type,
      stage: o.stage,
      owner: o.owner,
      amount: o.amount,
      plan: o.plan,
      close_date: o.close_date,
      segment: band,
      win_rate: rate,
      weighted: money((o.amount ?? 0) * rate),
      age_days: age,
      typical_days: typical,
      last_activity: o.last_activity_date ?? "",
      flags,
      flag_count: flags.length,
      notes: n.map((x) => `${x.date} ${x.type}: ${x.text}`),
      notes_logged: n.length > 0,
      next_step: next ? `${next.text} (${next.date})` : "",
      health: flags.length >= 2 ? "at risk" : flags.length ? "check" : "ok",
      contact: who ? `${who.name} <${who.email}>` : "",
      contact_title: who?.job_title ?? "",
      came_in: who?.came_in ?? (o.source ? `via ${o.source.toLowerCase()}` : ""),
      first_reply: who?.first_reply ?? "",
      firm: [o.industry, who?.country, firmSize(o.employees, who?.size_reported)].filter(Boolean).join(" · ")
    };
  }).sort((a, b) => b.flag_count - a.flag_count || (b.amount ?? 0) - (a.amount ?? 0));
}

/** A size band from a form ("50-199", "1000+") as [low, high]. */
function bandRange(band: string): [number, number] | null {
  const m = /^(\d+)\s*(?:-|–|to)\s*(\d+)$/.exec(band.trim()) ?? /^(\d+)\s*\+$/.exec(band.trim());
  return m ? [Number(m[1]), m[2] ? Number(m[2]) : Infinity] : null;
}

/** "94 staff (the form said 50-199)": the deal's headcount read against the band the lead reported. */
export function firmSize(employees: number | null, band = "") {
  const r = band ? bandRange(band) : null;
  if (employees === null || employees === undefined) return band ? `${band} staff (from the form)` : "";
  if (!band) return `${employees} staff`;
  const inside = r ? employees >= r[0] && employees <= r[1] : true;
  return `${employees} staff (the form said ${band}${inside ? "" : ": does not match"})`;
}

/** The person and form a deal came from, as the reader and the AI see them: by email, never by name alone. */
export function dealContact(lead: Lead | undefined) {
  if (!lead) return null;
  const name = `${lead.first_name} ${lead.last_name}`.trim();
  return {
    name,
    email: lead.email,
    job_title: lead.job_title,
    country: lead.country,
    came_in: [lead.form, lead.source ? `via ${lead.source.toLowerCase()}` : "", lead.created_at ? `on ${lead.created_at.slice(0, 10)}` : ""].filter(Boolean).join(" "),
    first_reply: lead.first_response_at,
    message: lead.message || "(the form had no message)",
    size_reported: lead.size_band,
  };
}

/** Firm-size bands that match how the data room and the playbook talk about size. */
export function sizeBand(employees: number | null) {
  if (employees === null || employees === undefined) return "size unknown";
  return employees < 10 ? "under 10 staff" : employees < 20 ? "10-19 staff" : employees < 50 ? "20-49 staff" : employees < 100 ? "50-99 staff" : employees < 200 ? "100-199 staff" : "200+ staff";
}

// ---------- SAL-6 Win / loss ----------
const REASONS: [RegExp, string][] = [[/cheaper|price|budget|expensive|discount/i, "Price / budget"], [/went with|chose|competitor|billwright|retainly|practico|tallyfirm|feeledger/i, "Competitor"], [/multi-currency|missing|need[s]? .* we do not have|feature/i, "Missing feature"], [/sync failed|bug|error|confidence/i, "Product quality in trial"], [/champion left|went dark|no response/i, "Lost champion / went dark"], [/frozen|next fiscal|timing|later/i, "Timing"]];
const ruleReason = (text: string) => REASONS.find(([re]) => re.test(text))?.[1] ?? "";

async function winLoss() {
  const hub = await data();
  const yearAgo = addDays(hub.asOf, -365);
  const closed = hub.opportunities.filter((o) => newBiz(o) && isClosed(o) && o.close_date >= yearAgo);
  const rate = (os: Opportunity[]) => ({
    deals: os.length,
    won: os.filter(isWon).length,
    win_rate: pct(os.filter(isWon).length, os.length),
    won_amount: money(sum(os.filter(isWon), (o) => o.amount))
  });
  const cut = (k: (o: Opportunity) => string, label: string) => [...groupBy(closed, k)].map(([g, os]) => ({
    dimension: label,
    value: g || "(blank)", ...rate(os)
  })).sort((a, b) => b.deals - a.deals);
  const notes = groupBy(hub.deal_notes, (n) => n.opportunity_id);
  const withNotes = hub.opportunities.filter((o) => /lost/i.test(o.stage) && notes.has(o.opportunity_id)).map((o) => {
    const text = (notes.get(o.opportunity_id) ?? []).map((n) => n.text).join(" ");
    const derived = ruleReason(text);
    return {
      opportunity_id: o.opportunity_id,
      account_name: o.account_name,
      owner: o.owner,
      dropdown_reason: o.lost_reason,
      notes_say: derived || "unclear",
      agrees: !derived || derived.toLowerCase().includes(o.lost_reason.toLowerCase().split(" ")[0]) || (derived === "Competitor" && /competitor/i.test(o.lost_reason)),
      text
    };
  });
  return {
    overall: rate(closed),
    by: [...cut((o) => o.owner, "Rep"), ...cut((o) => o.source, "Source"), ...cut((o) => sizeBand(o.employees), "Firm size")],
    reasons: [...groupBy(closed.filter((o) => !isWon(o)), (o) => o.lost_reason)].map(([r, os]) => ({
      reason: r || "(blank)",
      deals: os.length,
      amount: money(sum(os, (o) => o.amount))
    })).sort((a, b) => b.deals - a.deals),
    notes_vs_dropdown: withNotes
  };
}

const Email = z.object({subject: z.string(), body: z.string()});
const Brief = z.object({
  summary: z.string(),
  discovery_questions: z.array(z.string()).default([]),
  likely_objections: z.array(z.string()).default([]),
  talking_points: z.array(z.string()).default([])
});
const Proposal = z.object({title: z.string(), body: z.string()});
const DealSummary = z.object({status: z.string(), next_step: z.string(), risk: z.string()});
const Reasons = z.object({
  items: z.array(z.object({
    opportunity_id: z.string(),
    reason: z.string(),
    evidence: z.string()
  })).default([]), patterns: z.array(z.string()).default([])
});

export const sal2: ProcessDef = {
  id: "SAL-2", title: "Outbound",
  description: "A ranked target list from deals lost more than six months ago and leads who said 'not now', scored on ICP fit and how well similar firms retain. AI drafts a first email from what we already know; a rep edits and sends. Needs outside research for anything deeper (not in the data room).",
  sections: [{
    type: "table",
    title: "Who to re-approach",
    source: "/sal2/targets",
    rowKey: "key",
    columns: [{key: "company", label: "Company", truncate: true}, {
      key: "origin",
      label: "Why on the list",
      truncate: true
    }, {key: "industry", label: "Industry"}, {
      key: "size",
      label: "Size",
      format: "number"
    }, {key: "priority", label: "Priority", format: "number"}, decisionColumn],
    detail: {
      title: "{company}",
      blocks: [{
        path: "",
        fields: ["company", "contact", "origin", "industry", "size", "icp", "retention_in_industry", "priority", "decision"]
      }]
    },
    rowActions: [{
      label: "Draft email (AI)",
      method: "POST",
      path: "/sal2/email/{key}",
      result: "text",
      resultTitle: "First email"
    }, ...decisionActions("SAL-2", "key", {approve: "Add to sequence", reject: "Not a fit"})]
  }],
  config: SAL2_CONFIG,
  workspace: SAL2_WORKSPACE,
  register(app, ctx) {
    app.get("/sal2/targets", async (c) => c.json(await ctx.withDecisions("SAL-2", await memo("sal2", outboundTargets), (r) => r.key)));
    registerProspecting(app);
    app.post("/sal2/email/:key", async (c) => {
      const t = (await memo("sal2", outboundTargets)).find((x) => x.key === c.req.param("key"));
      if (!t) return c.json({error: "not found"}, 404);
      const hub = await data();
      const refs = await referenceCustomers(t.industry, t.size ?? 30, hub, 2);
      const res = await aiJson({
        process: "SAL-2",
        user: c.get("user"),
        schema: Email,
        system: "Write a short (under 90 words), specific re-engagement email for a B2B SaaS rep. Reference why they paused before (from 'origin') without guilt-tripping, mention one similar customer by industry (not by name), and ask one question. No prices.",
        input: {
          ...t,
          size: t.size_band ? `${t.size_band} staff (from the form)` : t.size,
          similar_customers: refs.map((r) => ({industry: r.industry, seats: r.seats}))
        },
        fallback: () => ({
          subject: `Billing at ${t.company}`,
          body: `Hi ${t.contact.split(" ")[0] || "there"},\n\nWhen we last spoke, the timing wasn't right (${t.origin.toLowerCase()}). Since then, ${t.industry || "professional services"} firms of your size have cut month-end billing to under a day with Ledgerline. Is billing still on your list this quarter?`
        })
      });
      return c.json({...res.data, written_by: written(res)});
    });
  },
};

export const sal3: ProcessDef = {
  id: "SAL-3", title: "Demo prep",
  description: "For each open new-business deal: what we know, deal notes, three reference customers chosen by data (same industry, similar size, high usage, good NPS), and the competitor card if one is named. AI turns that into a one-page brief.",
  sections: [{
    type: "table",
    title: "Upcoming demos and open deals",
    source: "/sal3/deals",
    rowKey: "opportunity_id",
    columns: [{key: "account_name", label: "Account", truncate: true}, {
      key: "stage",
      label: "Stage"
    }, {key: "owner", label: "Rep"}, {
      key: "amount",
      label: "Amount",
      format: "currency"
    }, {key: "competitor", label: "Competitor"}, {
      key: "close_date",
      label: "Close",
      format: "date"
    }],
    detail: {
      title: "{account_name}",
      source: "/sal3/pack/{opportunity_id}",
      blocks: [{
        title: "Deal",
        path: "deal",
        fields: ["stage", "owner", "amount", "segment", "source", "competitor", "close_date"]
      }, {
        title: "Reference customers (by data, not memory)",
        path: "references"
      }, {title: "Deal notes", path: "notes"}, {
        title: "Competitor card",
        path: "battlecard",
        format: "text"
      }]
    },
    rowActions: [{
      label: "Write brief (AI)",
      method: "POST",
      path: "/sal3/brief/{opportunity_id}",
      result: "text",
      resultTitle: "Demo brief"
    }]
  }],
  register(app) {
    app.get("/sal3/deals", async (c) => {
      const hub = await data();
      return c.json(hub.opportunities.filter((o) => newBiz(o) && !isClosed(o)).sort((a, b) => a.close_date.localeCompare(b.close_date)));
    });
    const pack = async (id: string) => {
      const hub = await data();
      const o = hub.opportunities.find((x) => x.opportunity_id === id);
      if (!o) return null;
      const lead = hub.leads.find((l) => l.lead_id === o.lead_id);
      const cards = hub.doc("competitor_battlecards.md");
      const card = o.competitor ? (cards.split(/^## /m).find((s) => s.toLowerCase().startsWith(o.competitor.toLowerCase())) ?? "") : "";
      const contact = dealContact(lead);
      // A prospect has no customer id and no history yet: leave those out rather than call them data gaps.
      const deal = {
        opportunity_id: o.opportunity_id,
        account_name: o.account_name,
        type: o.type,
        stage: o.stage,
        owner: o.owner,
        amount_arr: o.amount,
        plan: o.plan,
        created_date: o.created_date,
        expected_close: o.close_date,
        industry: o.industry,
        firm_size: firmSize(o.employees, lead?.size_band),
        source: o.source,
        competitor: o.competitor || "none named", ...(o.type === "new" ? {} : {customer_id: o.customer_id})
      };
      return {
        deal,
        contact,
        references: await referenceCustomers(o.industry || lead?.industry || "", o.employees ?? lead?.company_size ?? 30, hub),
        notes: hub.deal_notes.filter((n) => n.opportunity_id === id).map((n) => `${n.date}: ${n.text}`),
        battlecard: card ? `## ${card}\n(battlecards last updated Oct 2025: check recent reviews)` : "No competitor named"
      };
    };
    app.get("/sal3/pack/:id", async (c) => {
      const p = await pack(c.req.param("id"));
      return p ? c.json(p) : c.json({error: "not found"}, 404);
    });
    app.post("/sal3/brief/:id", async (c) => {
      const p = await pack(c.req.param("id"));
      if (!p) return c.json({error: "not found"}, 404);
      const res = await aiJson({
        process: "SAL-3",
        user: c.get("user"),
        schema: Brief,
        maxTokens: 800,
        system: `${productLine(await data())} Firms that need time tracking or practice management as the main product are not a fit. Prepare a sales rep for a demo. Use only the facts given. firm_size already says whether the headcount matches the band on the form: a band is a range, not a number. Name the contact with their company, as people share names across firms. Return summary, discovery_questions (4), likely_objections (3), talking_points (4).`,
        input: p,
        fallback: () => ({
          summary: `${p.deal.account_name}: ${p.deal.firm_size || "size unknown"}, ${p.deal.stage}, ${p.deal.amount_arr}. ${p.notes.length} notes on file.`,
          discovery_questions: ["How long does month-end billing take today?", "Which accounting system do you use?", "Who approves invoices before they go out?", "How do you track time today?"],
          likely_objections: [p.deal.competitor ? `${p.deal.competitor} is cheaper per seat` : "Price per seat", "Migration effort", "QuickBooks sync reliability"],
          talking_points: p.references.map((r) => `${r.customer}: ${r.seats} seats, ${Math.round(r.utilisation * 100)}% active`)
        })
      });
      return c.json({...res.data, written_by: written(res)});
    });
  },
};

export const sal4: ProcessDef = {
  id: "SAL-4", title: "Quotes",
  description: "Quotes from the internal price list and discount rules, with the approval each discount needs and how it compares with discounts actually given. AI drafts the proposal text; the rep sends it.",
  sections: [
    {
      type: "action",
      title: "Build a quote",
      label: "Calculate",
      method: "GET",
      path: "/sal4/quote",
      fieldsIn: "query",
      fields: [{
        key: "plan",
        label: "Plan",
        type: "select",
        options: ["Core", "Growth", "Enterprise"],
        default: "Growth",
        required: true
      }, {
        key: "seats",
        label: "Seats",
        type: "number",
        default: 20,
        min: 1,
        required: true
      }, {
        key: "discount",
        label: "Discount %",
        type: "number",
        default: 10,
        min: 0,
        max: 50
      }, {
        key: "years",
        label: "Years prepaid",
        type: "select",
        options: ["1", "2"],
        default: "1"
      }, {key: "account", label: "Account name", type: "text"}]
    },
    {
      type: "table",
      title: "Discounts actually given (won deals, last 12 months)",
      source: "/sal4/discounts",
      search: false,
      detail: false,
      columns: [{key: "segment", label: "Segment"}, {
        key: "deals",
        label: "Won deals",
        format: "number"
      }, {key: "avg_discount", label: "Avg discount", format: "pct"}, {
        key: "max_discount",
        label: "Max discount",
        format: "pct"
      }, {key: "over_policy", label: "Over 10% without note", format: "number"}]
    },
    {
      type: "action",
      title: "Draft proposal text",
      label: "Draft",
      method: "POST",
      path: "/sal4/proposal",
      fieldsIn: "query",
      fields: [{
        key: "plan",
        label: "Plan",
        type: "select",
        options: ["Core", "Growth", "Enterprise"],
        default: "Growth"
      }, {key: "seats", label: "Seats", type: "number", default: 20}, {
        key: "discount",
        label: "Discount %",
        type: "number",
        default: 10
      }, {key: "account", label: "Account", type: "text", required: true}]
    },
  ],
  register(app) {
    const quote = async (plan: string, seats: number, disc: number, years: number) => {
      const hub = await data();
      const doc = hub.doc("pricing_and_packaging.md");
      const info = planInfo(hub, plan);
      const list = info?.per_seat_year ?? 0;
      const issues: string[] = [];
      if (!info) issues.push(`${plan} is not on the price list (${priceList(doc).map((p) => p.plan).join(", ") || "no price list found"})`);
      if (info && seats < info.min_seats) issues.push(`${info.plan} has a minimum of ${info.min_seats} seats`);
      // Real price list: "Multi-year discounts are not offered". Practice list: 5% extra for 2 years prepaid.
      const noMultiYear = /multi-year discounts are not offered/i.test(doc);
      if (years >= 2 && noMultiYear) issues.push("Multi-year discounts are not offered: quoted at the one-year discount");
      const total = disc + (years >= 2 && !noMultiYear ? 5 : 0);
      const lowest = priceList(doc)[0]?.plan;
      // pricing_and_packaging.md (lib/policy.ts): "may discount up to 10%... Anything more needs the Head of Sales."
      // A COO tier applies only if the price list names one (an older list did, at 20%).
      const rule = discountRule();
      const approval = /COO/.test(doc)
        ? (plan === lowest && total > 20 ? `Not allowed: never over 20% on ${lowest}` : total > 20 ? "COO approval" : total > rule.aeMaxPct ? `${rule.approver} approval` : "Account executive")
        : (total > rule.aeMaxPct ? `${rule.approver} approval` : "Account executive");
      const fee = info?.platform_fee ?? 0;
      if (fee) issues.push(`Includes the ${info!.plan} platform fee of $${fee.toLocaleString("en-US")} a year`);
      const annual = money(seats * list * (1 - total / 100) + fee);
      // "Implementation fee for new customers: none on Core, $2,500 on Growth, $8,000 on Enterprise."
      const impl = new RegExp(`\\$([\\d,]+) on ${plan}`, "i").exec(/implementation fee[^\n]*/i.exec(doc)?.[0] ?? "");
      const implementation = impl ? Number(impl[1].replace(/,/g, "")) : 0;
      if (implementation) issues.push(`One-off implementation fee $${implementation.toLocaleString("en-US")} (new customers)`);
      return {
        plan,
        seats,
        list_price_per_seat: list,
        platform_fee: fee,
        discount_pct: total,
        approval_needed: approval,
        annual_total: annual,
        implementation_fee: implementation,
        first_year_total: money(annual + implementation),
        contract_total: money(annual * years + implementation),
        issues
      };
    };
    app.get("/sal4/quote", async (c) => c.json(await quote(String(c.req.query("plan") ?? "Growth"), Number(c.req.query("seats") ?? 20), Number(c.req.query("discount") ?? 0), Number(c.req.query("years") ?? 1))));
    app.get("/sal4/discounts", async (c) => {
      const hub = await data();
      const p = prices(hub);
      const won = hub.opportunities.filter((o) => newBiz(o) && isWon(o) && o.close_date >= addDays(hub.asOf, -365));
      // Implied discount vs the Growth list price where seats are unknown: use proposals' explicit discounts where present
      const proposals = hub.docs().filter((d) => /(^|\/)proposals\//.test(d)).map((d) => hub.doc(d));
      const explicit = proposals.map((t) => ({
        seg: /Enterprise/.test(t) ? "Enterprise" : "Mid-market",
        disc: Number(/Discount:\s*(\d+)/.exec(t)?.[1] ?? 0)
      }));
      return c.json([...groupBy(explicit, (e) => e.seg)].map(([segment, es]) => ({
        segment,
        deals: es.length,
        avg_discount: sum(es, (e) => e.disc) / es.length,
        max_discount: Math.max(...es.map((e) => e.disc)),
        over_policy: es.filter((e) => e.disc > 10).length
      })).concat([{
        segment: `All won deals (${won.length}, list prices ${Object.entries(p).map(([k, v]) => `${k} $${v}`).join(", ")})`,
        deals: won.length,
        avg_discount: 0,
        max_discount: 0,
        over_policy: 0
      }]));
    });
    app.post("/sal4/proposal", async (c) => {
      const hub = await data();
      const q = await quote(String(c.req.query("plan") ?? "Growth"), Number(c.req.query("seats") ?? 20), Number(c.req.query("discount") ?? 0), 1);
      const account = String(c.req.query("account") ?? "");
      // The house format is the one the 8 signed proposals use (sales/proposals/): the numbers and terms are filled by
      // rules, so they are always the price list's; AI only writes "What you asked for" from the deal and its notes.
      const deal = hub.opportunities.filter((o) => o.account_name.toLowerCase() === account.toLowerCase()).sort((a, b) => b.created_date.localeCompare(a.created_date))[0];
      const notes = deal ? hub.deal_notes.filter((n) => n.opportunity_id === deal.opportunity_id).map((n) => `${n.date} ${n.type}: ${n.text}`).join("\n").slice(0, 3000) : "";
      const example = hub.docs().filter((d) => /(^|\/)proposals\//.test(d)).map((d) => hub.doc(d)).find((t) => t.includes(`Ledgerline ${q.plan}`)) ?? "";
      const asked = await aiJson({
        process: "SAL-4",
        user: c.get("user"),
        schema: z.object({asked: z.string()}),
        maxTokens: 300,
        system: "In one or two sentences, say what this prospect asked for, as the 'What you asked for' section of a Ledgerline proposal: firm type, size, how many people raise or approve invoices, and their main need. Use only the deal and notes given; no prices.",
        input: {
          account,
          industry: deal?.industry ?? "",
          employees: deal?.employees ?? null,
          seats: q.seats,
          notes: notes || "(no notes)",
          example: example.split("## What we propose")[0]
        },
        fallback: () => ({asked: `Billing and payments for ${deal?.industry ? `a ${deal.industry.toLowerCase()}` : "a professional services firm"}${deal?.employees ? ` of about ${deal.employees} people` : ""}, with ${q.seats} people who raise or approve invoices.`})
      });
      const usd0 = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
      const perMonth = Math.round(((q.list_price_per_seat ?? 0) / 12) * 100) / 100;
      const rows = [`| Ledgerline ${q.plan} | ${q.seats} seats at ${usd0(perMonth)} per seat per month${q.discount_pct ? `, less ${q.discount_pct}%` : ""} | ${usd0(q.annual_total - (q.platform_fee ?? 0))} |`,
        ...(q.platform_fee ? [`| Platform fee | Enterprise | ${usd0(q.platform_fee)} |`] : []),
        `| **Annual subscription** | | **${usd0(q.annual_total)}** |`,
        `| Implementation (one-off) | ${q.implementation_fee ? "Data import, configuration, training" : "Self-serve with guided setup"} | ${q.implementation_fee ? usd0(q.implementation_fee) : "Included"} |`];
      const body = [`# Proposal for ${account}`, "", `Prepared by ${c.get("user")?.name ?? "Ledgerline"}, Ledgerline · ${hub.asOf} · Valid for 30 days${deal ? ` · Opportunity ${deal.opportunity_id}` : ""}`, "",
        "## What you asked for", "", asked.data.asked, "", "## What we propose", "", "| Item | Detail | Annual cost |", "|---|---|---|", ...rows, "",
        "## Terms", "", "- 12-month term, renewing annually. Billed annually, quarterly or monthly in advance.", "- Payment due 30 days from invoice. Card payments are charged on the invoice date.", "- Seats can be added at any renewal. Prices are from the current price list and exclude sales tax.", "",
        "## Next steps", "", "1. Sign the order form.", "2. Kick-off call with your implementation specialist within five working days.", "3. Go live in about six weeks."].join("\n");
      return c.json({
        title: `Proposal for ${account}`,
        body,
        issues: q.issues,
        approval_needed: q.approval_needed,
        written_by: written(asked)
      });
    });
  },
};

export const sal5: ProcessDef = {
  id: "SAL-5", title: "Pipeline review",
  description: "Open new-business deals flagged by rules (close date passed, slipped, open much longer than won deals usually take, no logged activity), weighted by the historical win rate for that firm size instead of judgment. Renewals are in CS-2. AI summarises each deal's notes into status, next step and risk.",
  config: [{
    key: "sal5_stale_days",
    label: "SAL-5: deal is stale after (days without activity)",
    type: "number",
    default: 21,
    min: 7
  }, {
    key: "sal5_nudge_at",
    label: "SAL-5: Monday reminder to reps at (HH:MM, Central; empty = off)",
    type: "text",
    default: "08:00"
  }],
  workspace: SAL5_WORKSPACE,
  policies: [{method: "POST", path: "/sal5/commit", roles: ["admin", "lead"]}, {
    method: "POST",
    path: "/sal5/nudge",
    roles: ["admin", "lead"]
  }],
  sections: [
    {
      type: "kpis",
      source: "/sal5/summary",
      items: [{key: "open", label: "Open deals"}, {
        key: "pipeline",
        label: "Pipeline",
        format: "currency"
      }, {
        key: "weighted",
        label: "Weighted by history",
        format: "currency",
        tone: "green"
      }, {key: "at_risk", label: "At risk", tone: "red"}, {
        key: "past_close",
        label: "Close date passed"
      }]
    },
    {
      type: "table",
      title: "Open deals",
      source: "/sal5/deals",
      rowKey: "opportunity_id",
      filters: [{
        param: "health",
        label: "Health",
        options: ["at risk", "check", "ok"]
      }, {param: "type", label: "Type", options: ["new", "renewal", "expansion"]}],
      columns: [{key: "account_name", label: "Account", truncate: true}, {
        key: "type",
        label: "Type"
      }, {key: "stage", label: "Stage"}, {key: "owner", label: "Rep"}, {
        key: "amount",
        label: "Amount",
        format: "currency"
      }, {key: "close_date", label: "Close", format: "date"}, {
        key: "win_rate",
        label: "Hist. win rate",
        format: "percent"
      }, {key: "health", label: "Health", badge: {"at risk": "red", check: "yellow", ok: "green"}}],
      detail: {
        title: "{account_name}",
        blocks: [{
          path: "",
          fields: ["type", "stage", "owner", "amount", "close_date", "segment", "win_rate", "weighted"]
        }, {title: "Flags", path: "flags"}, {title: "Notes", path: "notes"}]
      },
      rowActions: [{
        label: "Summarise (AI)",
        method: "POST",
        path: "/sal5/summary/{opportunity_id}",
        result: "text",
        resultTitle: "Deal summary"
      }]
    },
  ],
  register(app) {
    registerHygiene(app, pipeline);
    app.get("/sal5/deals", async (c) => {
      const h = c.req.query("health"), t = c.req.query("type"), f = c.req.query("flagged");
      return c.json((await pipeline()).filter((d) => (!h || d.health === h) && (!t || d.type === t) && (!f || d.flags.length)));
    });
    app.get("/sal5/summary", async (c) => {
      const d = await pipeline();
      return c.json({
        open: d.length,
        pipeline: money(sum(d, (x) => x.amount)),
        weighted: money(sum(d, (x) => x.weighted)),
        at_risk: d.filter((x) => x.health === "at risk").length,
        needs_update: d.filter((x) => x.flags.length).length,
        past_close: d.filter((x) => x.flags.some((f) => f.startsWith("close date"))).length
      });
    });
    app.post("/sal5/summary/:id", async (c) => {
      const d = (await pipeline()).find((x) => x.opportunity_id === c.req.param("id"));
      if (!d) return c.json({error: "not found"}, 404);
      const res = await aiJson({
        process: "SAL-5",
        user: c.get("user"),
        schema: DealSummary,
        system: "Summarise a B2B deal for a pipeline review from its notes and flags only. Return status (one line), next_step (one line), risk (one line). If notes are empty, say so.",
        input: d,
        fallback: () => ({
          status: `${d.stage}, ${d.notes.length} notes on file`,
          next_step: d.notes.length ? d.notes.at(-1)! : "No notes: ask the rep",
          risk: d.flags.join("; ") || "No rule flags"
        })
      });
      return c.json({...res.data, written_by: written(res)});
    });
  },
};

export const sal6: ProcessDef = {
  id: "SAL-6", title: "Win / loss",
  description: "Win rates by rep, source and firm size for the last 12 months, and, for deals with notes, the reason the notes give next to the dropdown reason. AI reads the notes; the patterns are counted by code.",
  sections: [
    {
      type: "kpis",
      source: "/sal6/winloss",
      path: "overall",
      items: [{key: "deals", label: "Closed new deals (12m)"}, {
        key: "won",
        label: "Won"
      }, {key: "win_rate", label: "Win rate", format: "percent"}, {
        key: "won_amount",
        label: "Won amount",
        format: "currency"
      }]
    },
    {
      type: "table",
      title: "Win rate by rep, source and firm size",
      source: "/sal6/winloss",
      path: "by",
      filters: [],
      pageSize: 30,
      columns: [{key: "dimension", label: "By"}, {key: "value", label: "Value"}, {
        key: "deals",
        label: "Deals",
        format: "number"
      }, {key: "won", label: "Won", format: "number"}, {
        key: "win_rate",
        label: "Win rate",
        format: "percent"
      }, {key: "won_amount", label: "Won amount", format: "currency"}]
    },
    {
      type: "chart",
      title: "Loss reasons (dropdown)",
      source: "/sal6/winloss",
      path: "reasons",
      chart: "bar",
      x: "reason",
      series: [{key: "deals", label: "Lost deals"}]
    },
    {
      type: "table",
      title: "Dropdown vs what the notes say",
      source: "/sal6/winloss",
      path: "notes_vs_dropdown",
      columns: [{key: "account_name", label: "Account", truncate: true}, {
        key: "owner",
        label: "Rep"
      }, {key: "dropdown_reason", label: "Dropdown"}, {
        key: "notes_say",
        label: "Notes say"
      }, {key: "agrees", label: "Agree", format: "bool"}],
      detail: {
        title: "{account_name}",
        blocks: [{path: "", fields: ["dropdown_reason", "notes_say", "agrees"]}, {
          title: "Notes",
          path: "text",
          format: "text"
        }]
      }
    },
    {
      type: "action",
      title: "Read all loss notes with AI",
      label: "Analyse",
      description: "Extracts the real reason per lost deal with a quote as evidence, and the patterns across them.",
      method: "POST",
      path: "/sal6/analyse"
    },
  ],
  register(app) {
    app.get("/sal6/winloss", async (c) => c.json(await memo("sal6", winLoss)));
    app.post("/sal6/analyse", async (c) => {
      const w = await memo("sal6", winLoss);
      const res = await aiJson({
        process: "SAL-6",
        user: c.get("user"),
        schema: Reasons,
        maxTokens: 6000,
        system: "For each lost deal, state the real loss reason from its notes in under 15 words, with a quote of under 15 words as evidence. Then list up to 4 patterns across deals. Never invent reasons not in the notes.",
        input: w.notes_vs_dropdown.slice(0, 20).map(({
                                                       opportunity_id,
                                                       dropdown_reason,
                                                       text
                                                     }) => ({
          opportunity_id,
          dropdown_reason,
          notes: text
        })),
        fallback: () => ({
          items: w.notes_vs_dropdown.map((n) => ({
            opportunity_id: n.opportunity_id,
            reason: n.notes_say,
            evidence: n.text.slice(0, 120)
          })),
          patterns: [...groupBy(w.notes_vs_dropdown, (n) => n.notes_say)].map(([k, v]) => `${k}: ${v.length} deals`)
        })
      });
      return c.json({...res.data, written_by: written(res)});
    });
  },
};

export {customerContext};
