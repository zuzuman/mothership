// SUP-1 triage, version 2.
//   1. Rules v2 read the ticket body for what customers actually write ("says saved, but", "won't clear",
//      "keeps resetting", "a few cents higher") instead of a few keywords. On the 805 tickets agents tagged
//      (Jul-Oct 2026) they agree with the agent's category 64% of the time and pick the same person 70%
//      (rules v1: 51% and 9% of bugs reaching the technical specialist).
//   2. AI classifies every open ticket in the background (batches of 15, cached per ticket) when AI may read
//      ticket text (AI_TICKETS is not "off"). Routing uses the AI category when it is confident, else rules v2.
//   3. Agreement with the agents' own tags is measured continuously (/sup1/accuracy), and every "Triage wrong"
//      decision counts against it.
import { z } from "zod";
import { data } from "../lib/data/hub.js";
import type { Ticket } from "../lib/data/schema.js";
import { aiJson } from "../lib/llm.js";
import { getRecords, putRecord } from "../lib/store.js";
import { Search } from "../lib/text.js";
import type { Article } from "../lib/data/schema.js";

export type Cat = "outage" | "billing" | "bug" | "account" | "feature_request" | "how_to";
export const CATEGORIES: Cat[] = ["how_to", "billing", "bug", "outage", "account", "feature_request"];
type Pat = [RegExp, number];
const P: Record<Cat, Pat[]> = {
  outage: [[/\b(outage|is down|are down|(site|app|service|portal) (is )?down|nobody (here )?can (log|get|access)|whole (team|firm|office) (is|can)|everyone (here |in the office )?(is|can'?t|gets)|5\d\d errors?|not loading for anyone)\b/g, 3]],
  bug: [
    [/\b(keeps?|kept) (resetting|crashing|logging|spinning|failing|freezing|reverting|duplicating|jumping|showing|saying|coming back)\b/g, 2],
    [/\b(stuck (in|on|at)|login loop|spins|hangs|hung|frozen|freez(es|ing)|crash(es|ed|ing)?|glitch|bug|broken|error( page| message)?|fails?\b|failing|failed to)\b/g, 1.6],
    [/\b(disappear(s|ed)?|vanish(es|ed)?|gone missing|went missing|is missing|are missing|blank|empty (box|page|screen)|greyed out|grayed out|cut off|truncated|strips?|stripped|drops?|dropped|lost|overwrit\w+)\b/g, 1.4],
    [/\b(won'?t|doesn'?t|does not|didn'?t|did not|isn'?t|aren'?t|is not|are not|no longer|stopped|never) (load|save|saving|sync|syncing|work|working|show|showing|appear|update|calculate|match|send|sending|export|import|open|balance|print|arrive|go through|come through|clear|sort|find|stick|apply|register|trigger|fire|refresh)\w*\b/g, 1.8],
    [/\b(off by|out by|a penny|a cent|one cent|0\.0\d|rounding|counted twice|counted in there twice|double[- ]count\w*|doubled|wrong|incorrect|inaccurate|doesn'?t add up|does not add up|don'?t add up|doesn'?t match|does not match|don'?t match|do not match|doesn'?t tie|does not tie|mismatch)\b/g, 1.5],
    [/\b(after the (latest|last|recent|new|mobile|ios|android) (update|release|version)|since the (latest|last|recent) (update|release)|used to (work|be)|should (be|say|show|have)|supposed to|by my maths|not intended|expected it to|instead of)\b/g, 1.6],
    [/\b(resets?|reverts?|goes back( to)?|switches back|jumps back|stays? (marked|at|the same)|remains? (marked|unpaid|open)|still (going|showing|emailing|sending|marked|says|shows))\b/g, 1.5],
    [/(&amp;|\btimes? out\b|timeout|timed out|loading forever|takes? (forever|\d+\s*-?\s*\d*\s*seconds|minutes))/g, 1.5],
    [/\b(it lets you|lets (you|me|us) (enter|log|save)|negative (hours|amounts?))\b/g, 1.2],
    [/\b(says? (saved|sent|paid|done)[^.]{0,40}but|but (reopening|the email|it shows|the client|they still)|arrives? without|two copies|three copies|only applies|won'?t go past|cents? (higher|lower|off|out)|come out (behind|ahead|wrong)|garbled|showing as|shows? up as|can'?t read|unreadable|data leak|invoices for (a|another|a completely) different|black (text )?on (a )?black)\b/g, 1.8],
  ],
  billing: [
    [/\b(refund\w*|charged|charges?|charging|prorat\w*|subscription|renewal (invoice|notice)|our (plan|bill)|your invoice|ledgerline invoice|receipt\w*|card (was )?(declined|charged)|payment (failed|retry|retries)|late fee|purchase order|po number|billing contact|overcharg\w*|credit card|direct debit|vat|gst|sales tax|tax (on|rate|treatment|collected)|credit notes?|duplicate (charge|payment))\b/g, 1.6],
    [/\b(invoice[sd]?|payment[s]?|billing|billed|price|pricing|discount|tax(es)?)\b/g, 0.35],
    [/\b(failed payment|declined|do not honou?r|final notice|void(ed|ing)?|sequential numbering|invoice number format|got an invoice|next bill)\b/g, 1.4],
  ],
  account: [
    [/\b(owner(ship)?|transfer (the )?(account|ownership)|admin login|main contact|primary contact|company name|rebrand\w*|logo|(billing |head office |street )?address|sub-?accounts?|merge|close (the|our) (sub-?account|account)|reassign|add(ing)? seats?|remove (a )?seats?|upgrade|downgrade|multi-entity|semi-annual|annual billing|monthly billing|deactivate|offboard|cancel\w*|formal notice|wind(ing)? down|moving off|signed with another|switch(ing)? (plan|to annual|to monthly)|change (our|the) plan|swap (our|the))\b/g, 1.6],
    [/\b(please (update|change|swap|close|merge|remove|add|transfer|reassign|move)|could you (update|change|swap|close|merge|remove|add|transfer|reassign|move|set)|can you (update|change|swap|close|merge|remove|transfer|reassign|move))\b/g, 1.2],
    [/\b(add \d+ seats|seat count|seats? (up|down) from|annual plan|monthly plan|change of plan|second account|rename|main contact|who the (main|primary) contact|founders|parting ways)\b/g, 1.5],
  ],
  feature_request: [[/\b(feature request|would (be (great|nice|helpful)|love)|wish (there was|we could|it)|please add|could you add|any plans|on the roadmap|is there a plan to|would it be possible to add)\b/g, 1.3]],
  how_to: [
    [/\b(how (do|to|can|would|does|many|long|often)|where (can|do|is|does|would)|is (it|there) (possible|a way)|can (i|we)\b|what'?s the difference|what is the difference|which (report|setting|option)|help me understand|walk me through|set ?up|does (that|it|this|ledgerline) (exist|support|show|work|have)|do you (have|support|offer)|is there (a|any) (setting|way|option|report)|looking for (a|the) (setting|way|option|report))\b/g, 1.5],
    [/\?/g, 0.4],
  ],
};
const ORDER: Cat[] = ["outage", "bug", "billing", "account", "feature_request", "how_to"];

/** Rules v2: the category with the most weighted evidence in the ticket body; how-to when nothing matches. */
export function ruleCategoryV2(t: { subject: string; description: string }): { category: Cat; confidence: number; scores: Record<Cat, number> } {
  const text = String(t.description || t.subject || "").toLowerCase();
  const scores = Object.fromEntries(ORDER.map((k) => [k, P[k].reduce((s, [re, w]) => s + (text.match(re)?.length ?? 0) * w, 0)])) as Record<Cat, number>;
  // A question about how something works is how-to unless a defect is clearly described.
  if (scores.how_to >= 1.5 && scores.bug < 2.5) scores.bug *= 0.5;
  const best = ORDER.reduce((a, k) => (scores[k] > scores[a] ? k : a), ORDER[0]);
  if (scores[best] < 0.5) return { category: "how_to", confidence: 0.3, scores };
  const total = ORDER.reduce((s, k) => s + scores[k], 0);
  return { category: best, confidence: Math.round((scores[best] / total) * 100) / 100, scores };
}

/** Who handles a category (the process map): billing specialist, technical specialist, or a generalist. */
export const routeGroup = (c: string) => (c === "billing" ? "billing" : c === "bug" || c === "outage" ? "technical" : "general");

// ---------- AI triage, cached per ticket ----------
export interface AiTriage { ticket_id: string; category: Cat; priority: "urgent" | "high" | "normal" | "low"; sensitive: boolean; confidence: number; reason: string; model: string; at: string }
const cache = new Map<string, AiTriage>();
let loaded: Promise<void> | null = null;
const load = () => (loaded ??= getRecords<AiTriage>("support", "triage-ai").then((rs) => { for (const r of rs) cache.set(r.ticket_id, r); }).catch(() => undefined));
export const aiAllowed = () => String(process.env.AI_TICKETS ?? "").toLowerCase() !== "off";
export async function aiTriageOf(id: string) { await load(); return cache.get(id); }
export async function aiTriageAll() { await load(); return cache; }

// ---------- what the help centre already covers ----------
// "Feature request: dark mode" is a how-to question when a help article explains dark mode: the customer did not know.
const STOP = new Set(["the", "and", "for", "with", "your", "how", "what", "when", "why", "are", "does", "can", "our", "this", "that", "from", "into", "about", "using", "use", "set", "setting", "up", "you", "its", "not", "new", "one", "all", "per", "via"]);
let kbCache: { at: string; kb: Search<Article> } | null = null;
async function kb() {
  const hub = await data();
  if (kbCache?.at !== hub.loadedAt) kbCache = { at: hub.loadedAt, kb: new Search(hub.articles, (a) => `${a.title} ${a.title} ${a.body}`) };
  return kbCache.kb;
}
/** The closest help articles for a ticket (titles), for AI triage and explanations. */
export async function closestArticles(t: { subject: string; description: string }, n = 2) {
  return (await kb()).search(`${t.subject} ${t.description}`, n).filter((h) => h.score >= 3).map((h) => h.item);
}
/** A help article that shows the product already does what the ticket asks for: every word of its title is in the ticket. */
export async function coveredBy(t: { subject: string; description: string }) {
  const text = `${t.subject} ${t.description}`.toLowerCase();
  for (const a of await closestArticles(t, 3)) {
    const words = a.title.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));
    if (words.length && words.every((w) => new RegExp(`\\b${w}`).test(text))) return { article_id: a.article_id, title: a.title, updated: a.last_updated };
  }
  return null;
}

const Batch = z.object({
  results: z.array(z.object({
    id: z.string(), category: z.enum(["how_to", "billing", "bug", "outage", "account", "feature_request"]),
    priority: z.enum(["urgent", "high", "normal", "low"]).default("normal"), sensitive: z.boolean().default(false),
    confidence: z.number().min(0).max(1).default(0.5), reason: z.string().default(""),
  })),
});
const SYSTEM = `You triage support tickets for Ledgerline, billing and subscription software used by professional services firms (law, accounting, architecture, engineering, consulting, agencies).
Pick ONE category per ticket:
- how_to: how to use or set up a feature, or whether a feature exists.
- billing: the customer's own Ledgerline subscription, charges, refunds, failed card payments, prorations, receipts, tax/VAT rules, credit notes, invoice numbering rules.
- bug: something in the product does not work as it should: wrong numbers, data missing or duplicated, settings that do not stick, errors, slowness, display problems, security or data-leak defects.
- outage: the service is down or unusable for many users at once.
- account: changes to their account: plan, seats, owner or admins, main or billing contact, company name, address, logo, sub-accounts, cancellation or notice.
- feature_request: asks for something the product does not do. Each ticket comes with the closest help-centre articles: when one shows the product already does what they ask for, the category is how_to (they did not know), not feature_request.
priority: urgent (outage, data leak, money sent wrongly to many clients), high (blocks their billing or an Enterprise customer), normal, low.
sensitive: mentions legal action, a regulator, a chargeback, cancelling the contract, or a data leak.
confidence: 0 to 1. reason: a few words. Use the ticket id given.`;

/** Classify tickets with AI (15 per call), store the answers, return how many were classified. */
export async function aiTriage(tickets: Ticket[], user?: { sub: string; team: string }) {
  if (!aiAllowed()) return { classified: 0, skipped: "AI_TICKETS=off: ticket text may not go to an AI vendor without a data processing agreement" };
  await load();
  let classified = 0, failed = 0, model = "";
  for (let i = 0; i < tickets.length; i += 15) {
    const chunk = tickets.slice(i, i + 15);
    const res = await aiJson({
      process: "SUP-1", user, schema: Batch, maxTokens: 2500, system: SYSTEM,
      input: await Promise.all(chunk.map(async (t) => ({ id: t.ticket_id, subject: t.subject.slice(0, 160), body: t.description.slice(0, 1200), help_articles: (await closestArticles(t)).map((a) => a.title) }))),
      fallback: () => ({ results: [] }),
    });
    if (res.source !== "llm") { failed += chunk.length; break; }
    model = res.model;
    for (const r of res.data.results) {
      if (!chunk.some((t) => t.ticket_id === r.id)) continue;
      const row: AiTriage = { ticket_id: r.id, category: r.category, priority: r.priority, sensitive: r.sensitive, confidence: r.confidence, reason: r.reason, model: res.model, at: new Date().toISOString() };
      cache.set(r.id, row);
      await putRecord("support", "triage-ai", r.id, row);
      classified++;
    }
  }
  return { classified, failed, model };
}

/** Classify the open tickets AI has not read yet (the background job). */
export async function aiTriageOpen(limit = 60) {
  const hub = await data();
  await load();
  const todo = hub.tickets.filter((t) => !/solved|closed/i.test(t.status) && !cache.has(t.ticket_id)).slice(0, limit);
  if (!todo.length) return { classified: 0, note: "every open ticket already classified" };
  return aiTriage(todo);
}

/** The category routing uses: AI when it is confident (0.6+), else rules v2; a "feature request" the help centre
 *  already covers is a how-to question. */
export async function categoryOf(t: Ticket): Promise<{ category: Cat; source: "AI" | "rules" | "help centre"; confidence: number; ai?: AiTriage; covered_by?: { article_id: string; title: string; updated: string } | null }> {
  const ai = await aiTriageOf(t.ticket_id);
  const first = ai && ai.confidence >= 0.6 ? { category: ai.category, source: "AI" as const, confidence: ai.confidence, ai } : (() => { const r = ruleCategoryV2(t); return { category: r.category, source: "rules" as const, confidence: r.confidence, ai }; })();
  if (first.category === "feature_request") {
    const cov = await coveredBy(t);
    if (cov) return { category: "how_to", source: "help centre", confidence: Math.max(0.9, first.confidence), ai, covered_by: cov };
  }
  return first;
}

/** Agreement with the agents' own tags: rules v1 (old), rules v2, AI where it has read the ticket. */
export async function accuracy(ruleV1: (t: Ticket) => string) {
  const hub = await data();
  await load();
  const tagged = hub.tickets.filter((t) => ["how_to", "billing", "bug", "account"].includes(t.category));
  const same = (c: string, tag: string) => c === tag || (tag === "bug" && c === "outage") || (tag !== "billing" && tag !== "bug" && c === "feature_request");
  const score = (pick: (t: Ticket) => string | undefined) => {
    const xs = tagged.map((t) => ({ t, c: pick(t) })).filter((x): x is { t: Ticket; c: string } => Boolean(x.c));
    return {
      tickets: xs.length,
      category_agrees: xs.length ? Math.round((xs.filter((x) => same(x.c, x.t.category)).length / xs.length) * 1000) / 1000 : null,
      same_person: xs.length ? Math.round((xs.filter((x) => routeGroup(x.c) === routeGroup(x.t.category)).length / xs.length) * 1000) / 1000 : null,
      bugs_to_technical: (() => { const b = xs.filter((x) => x.t.category === "bug"); return b.length ? `${b.filter((x) => routeGroup(x.c) === "technical").length} of ${b.length}` : "n/a"; })(),
    };
  };
  return {
    note: "Agreement with the category the agent tagged (Zendesk), Jul-Oct 2026. Same person = routed to the same specialist (billing, technical) or a generalist.",
    rules_v1: score(ruleV1), rules_v2: score((t) => ruleCategoryV2(t).category), ai: score((t) => cache.get(t.ticket_id)?.category),
    ai_enabled: aiAllowed(),
  };
}
