// Runtime for the view contract (contract.ts). A process describes, in data,
// how its existing engine output becomes work items, insights and profile
// panels; this file turns those descriptions into endpoints:
//
//   GET  /views/kinds                          kinds this tool produces
//   GET  /work/items?kind&lane&customer&open&q  work items (decisions merged)
//   GET  /work/items/:id                        one item
//   POST /work/items/:id/ai/:aiId               run an AI action (draft, explain...)
//   POST /work/items/:id/decide                 { action, note?, text?, override? }
//   POST /work/bulk                             { ids[], action, note? }
//   GET  /insights                              insight cards
//   GET  /customers/:id/panels                  panels for the customer profile
//
// Engines stay untouched: a WorkDef points at an engine endpoint (`source`)
// and maps each row. Adding a process = one WorkDef; no screen code.
import type { Context, Hono } from "hono";
import { data } from "../data/hub.js";
import type { ToolEnv, ToolUser } from "../platform.js";
import { decide, decisions, decisionsVersion, getRecords, putRecord } from "../store.js";
import { actorFor } from "../owners.js";
import { cfg } from "../platform.js";
import { localNow } from "../schedule.js";
import { CATALOG } from "./catalog.js";
import { Action, Insight, KindMeta, Panel, PRIORITY_RANK, WorkItem, type Draft, type Fact, type Priority, type WorkItemIn } from "./contract.js";
import { checkFacts, placeholderCheck, type FactCheck } from "./factcheck.js";
import { setNow } from "./visual.js";
import { runSkill, skills, skillsFor, SkillInput } from "../skills.js";
import { z } from "zod";
import { aiJson, writtenBy } from "../llm.js";
import { sendMail, type SendResult } from "../actions/index.js";

const Explain = z.object({
  correction: z.string().default(""), what: z.string(), why_now: z.string(),
  next_steps: z.array(z.string()).max(3), watch_out: z.array(z.string()).max(2).default([]),
});
const EXPLAIN_SYSTEM = `You help an employee at a small B2B software company deal with one item from their work queue. You get the item (title, facts, reasons, the customer's words, the buttons the person can press), today's date, any draft already written, and evidence from the company's systems.
1. Check the item's own labels against the evidence before repeating them. When they disagree, trust the evidence and put one sentence in "correction" (for example: a customer asks for a feature that a current help article shows the product already has: it is a how-to question, not a feature request). Empty when nothing is wrong.
2. Compare every date with today. A deadline that has passed is overdue, not "close"; something already done (a reply sent, a payment received) needs no step.
3. what: one or two sentences on what this really is. why_now: what is due or at risk today, or "Nothing is due" when that is the truth.
4. next_steps: the one step that settles the item first, named like the button that does it when one fits, then at most two more. Who does what. No generic advice (log feedback, check with product, monitor) unless the evidence calls for it.
5. watch_out: at most two specific risks taken from the evidence; none is better than filler.
Plain words. Never invent facts that are not in the input.`;

/** Built into every item: what it is, what to do, from the item's evidence, today's date and the process's own checks. */
async function explain(item: WorkItem, user: ToolUser, extra: { today: string; context?: Record<string, unknown>; rulesOnly?: boolean }) {
  const ctx = (extra.context ?? {}) as Record<string, any>;
  const rules = () => ({
    correction: String(ctx.correction ?? ""), what: `${item.title}. ${item.summary}`, why_now: String(ctx.why_now ?? item.reasons[0] ?? ""),
    next_steps: [...(ctx.suggested_step ? [String(ctx.suggested_step)] : []), ...item.actions.slice(0, 2).map((a) => a.label)].slice(0, 3),
    watch_out: item.reasons.slice(1, 3).filter((r) => !overlaps(r, String(ctx.correction ?? ""))),
  });
  // Some items may not be read by AI at all (ticket text without a data processing agreement): rules only.
  if (extra.rulesOnly) return render(rules(), "rules (AI may not read this item)", false);
  const res = await aiJson({
    process: item.process, user, schema: Explain, maxTokens: 600, system: EXPLAIN_SYSTEM,
    input: { today: extra.today, kind: item.kind, title: item.title, summary: item.summary, priority: item.priority, due: item.due, reasons: item.reasons, facts: item.facts.map((f) => `${f.label}: ${f.value}`), customer_text: item.quote.slice(0, 1200), draft_already_written: item.draft ? { subject: item.draft.subject, body: String(item.draft.body ?? "").slice(0, 1200) } : null, evidence: extra.context ?? {}, buttons: item.actions.map((a) => a.label) },
    fallback: rules,
  });
  return render(res.data, writtenBy(res), res.source === "llm");
}
/** Most of a reason's words are already in the correction: saying it twice helps nobody. */
function overlaps(a: string, b: string) {
  const words = (x: string) => new Set(x.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
  const wa = words(a), wb = words(b);
  return wa.size > 0 && [...wa].filter((w) => wb.has(w)).length / wa.size >= 0.6;
}
function render(d: z.infer<typeof Explain>, by: string, ai: boolean) {
  return { blocks: [...(d.correction ? [{ title: "Correction", text: d.correction }] : []), { title: "What this is", text: d.what }, { title: "Why now", text: d.why_now }, { title: "Next steps", lines: d.next_steps }, ...(d.watch_out.length ? [{ title: "Watch out", lines: d.watch_out }] : [])], by, ai };
}

type Row = Record<string, any>;

export interface AiDef<R = Row> {
  id: string;
  label: string;
  hint?: string;
  /** Engine endpoint to call (tool-relative), usually POST. */
  path: (r: R) => string;
  method?: "GET" | "POST";
  body?: (r: R) => unknown;
  /** Turn the engine's answer into a draft (for messages) ... null when there is nothing to send (say why in toBlocks). */
  toDraft?: (resp: any, r: R) => Draft | null;
  /** ... or into readable blocks (for briefs, explanations, analyses). */
  toBlocks?: (resp: any, r: R) => { title: string; lines?: string[]; text?: string }[];
  /** Facts the text must contain before it may be approved (amounts, invoice ids). */
  checks?: (r: R) => { label: string; value: string }[];
  /** Show only for some rows. */
  when?: (r: R) => boolean;
}

export interface WorkDef<R = Row> {
  process: string;
  kind: KindMeta;
  /** Engine endpoint that lists the rows (tool-relative GET). */
  source: string;
  /** Pick the array out of the response (default: the response itself). */
  rows?: (body: any) => R[];
  /** Stable id of a row; also the decision key the engine already uses. */
  key: (r: R) => string;
  /** Only rows that need a person. Default: all. */
  include?: (r: R) => boolean;
  /** The item's amount is money the company may lose (an unpaid invoice it still chases, a renewal not yet safe):
   *  a large amount late or due within a week makes it urgent. Default: no (a journal total or a QBR is not at risk). */
  atRisk?: (r: R) => boolean;
  map: (r: R) => Omit<WorkItemIn, "id" | "key" | "process" | "kind" | "team" | "actions" | "ai" | "decision" | "open"> & { actions?: Action[] };
  /** Default decision buttons when map() gives none. */
  actions?: (r: R) => Action[];
  ai?: AiDef<R>[];
  /** Fact checks for the draft (used when a person approves an edited draft). */
  checks?: (r: R) => { label: string; value: string }[];
  /** Policy checks on the text (e.g. no threats without sign-off). A failure can be overridden only by a lead or an admin. */
  policy?: (text: string) => FactCheck[];
  /** Also tell the engine (e.g. update its own record). Runs after the decision is stored; an error undoes nothing but is reported. */
  onDecide?: (r: R, d: { action: string; status: string; note: string; draft?: { to?: string; subject?: string; body?: string } }, call: SelfCall) => Promise<void>;
  /**
   * How an approved draft leaves the company. Default (no onDecide): email to draft.to through lib/actions
   * (Gmail or SendGrid, the outbox until one is set up). Return the results; a failed one stops the decision.
   */
  deliver?: (r: R, draft: { to?: string; cc?: string; subject?: string; body?: string }, ctx: { user: ToolUser; process: string; key: string }) => Promise<SendResult[]>;
  /** From line for the default email delivery ("Name <email>"). */
  from?: (r: R) => string;
  /** Evidence for "Explain & suggest next step" beyond the item itself (help articles, what was already done...).
   *  correction / why_now / suggested_step, when given, are also what the rules say without AI. */
  context?: (r: R, call: SelfCall) => Promise<Record<string, unknown>>;
  /** AI may not read this item (e.g. ticket text without a data processing agreement): explanations use rules. */
  noAi?: (r: R) => boolean;
  /** Merge fields filled per recipient when the copy is sent (e.g. /\{\{\s*first_name\s*\}\}/g): not leftover placeholders. */
  tokens?: RegExp;
}

export interface InsightDef {
  id: string;
  title: string;
  topic: Insight["topic"];
  kind: Insight["kind"];
  description?: string;
  source: string;
  map: (body: any) => any;
  narrate?: string;
  order?: number;
  roles?: string[];
}

export type PanelsFn = (customerId: string, call: SelfCall) => Promise<Panel[]>;
export type SelfCall = <T = any>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>;

// ---------- decision buttons ----------
export const act = {
  approve: (label = "Approve", hint = "", extra: Partial<Action> = {}): Action => ({ id: "approve", label, status: "approved", variant: "primary", hint, ...extra }),
  send: (label = "Approve draft", hint = "Approved and sent (email through Gmail or SendGrid when set up; until then a file in the outbox)."): Action => ({ id: "approve", label, status: "approved", variant: "primary", sendsDraft: true, hint }),
  hold: (label = "Hold", hint = ""): Action => ({ id: "hold", label, status: "held", needsNote: true, hint }),
  reject: (label = "Not right", hint = "Tell us why: it is used to improve the rules."): Action => ({ id: "reject", label, status: "rejected", variant: "danger", needsNote: true, hint }),
  escalate: (label = "Escalate", hint = ""): Action => ({ id: "escalate", label, status: "escalated", needsNote: true, hint }),
  done: (label = "Done", hint = ""): Action => ({ id: "done", label, status: "done", hint }),
};
export const defaultActions = () => [act.approve(), act.hold(), act.reject()];

// ---------- helpers for map() ----------
export const fact = (label: string, value: Fact["value"] | undefined, format: Fact["format"] = "text", tone: Fact["tone"] = ""): Fact => ({ label, value: value ?? null, format, tone });
/** A fact the item's visual already shows: the reader folds it (it stays in the data and for AI). */
export const seen = (f: Fact): Fact => ({ ...f, covered: true });
export const customerOf = (id?: string, name?: string) => (id || name ? { id: id ?? "", name: name || id || "" } : null);
export function priorityFrom(score: number, cut: { urgent?: number; high?: number; normal?: number }): Priority {
  if (cut.urgent !== undefined && score >= cut.urgent) return "urgent";
  if (cut.high !== undefined && score >= cut.high) return "high";
  if (cut.normal !== undefined && score >= cut.normal) return "normal";
  return "low";
}

// ---------- urgency: one rule for every process ----------
// "Urgent" means act within the hour. An item is urgent only when (1) its SLA falls due within the next hour,
// (2) it is a sensitive ticket (legal action, a regulator, a chargeback, cancellation), or (3) at least
// urgent_amount_usd of money at risk (WorkDef.atRisk) is late or due within a week. A process may still rank its
// items high, normal or low.
export const URGENCY_FIELDS = [
  { key: "urgent_amount_usd", label: "Urgent: money at stake from (USD)", type: "number", default: 25000, help: "Items are urgent only by rule: an SLA due within the hour, a sensitive ticket, or this much money late or due within a week. Everything else a process called urgent shows as high." },
  { key: "urgent_sla_minutes", label: "Urgent: SLA falls due within (minutes)", type: "number", default: 60 },
];
const minutesOf = (stamp: string) => Date.parse(`${stamp.slice(0, 10)}T${(stamp.slice(11, 16) || "00:00")}:00Z`) / 60000;
export function urgencyByRule(item: { priority: Priority; due: string; amount: number | null; lane: string; tags: string[] }, now: string, atRisk = false): Priority {
  const sensitive = item.lane === "sensitive" || item.tags.some((t) => /^sensitive$/i.test(t));
  const window = Number(cfg("urgent_sla_minutes") ?? 60);
  const left = item.due.length > 10 ? minutesOf(item.due) - minutesOf(now) : NaN;
  const slaSoon = Number.isFinite(left) && left >= 0 && left <= window;
  const daysLeft = item.due ? (minutesOf(item.due.slice(0, 10)) - minutesOf(now.slice(0, 10))) / 1440 : Infinity;
  const money = atRisk && (item.amount ?? 0) >= Number(cfg("urgent_amount_usd") ?? 25000) && daysLeft <= 7;
  if (sensitive || slaSoon || money) return "urgent";
  return item.priority === "urgent" ? "high" : item.priority;
}

// ---------- runtime ----------
export function mountViews(app: Hono<ToolEnv>, opts: { tool: string; team: string; work: WorkDef[]; insights: InsightDef[]; panels: PanelsFn[] }) {
  const self = (c: Context<ToolEnv>): SelfCall => async (path, init = {}) => {
    const fresh = c.req.query("fresh") === "1" ? `${path.includes("?") ? "&" : "?"}fresh=1` : "";
    const r = await app.request(path + fresh, {
      method: init.method ?? "GET",
      headers: { Authorization: c.req.header("Authorization") ?? "", ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${path} → ${r.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };

  /** Engine rows per WorkDef, cached until data reload or a decision changes. */
  const rowCache = new Map<string, { at: string; rows: Row[] }>();
  async function rowsOf(def: WorkDef, call: SelfCall): Promise<Row[]> {
    const hub = await data();
    const stamp = `${hub.loadedAt}|${decisionsVersion()}`;
    const hit = rowCache.get(def.process + def.source);
    if (hit && hit.at === stamp) return hit.rows;
    const body = await call(def.source);
    const rows = (def.rows ? def.rows(body) : body) ?? [];
    const kept = (Array.isArray(rows) ? rows : []).filter((r) => (def.include ? def.include(r) : true));
    rowCache.set(def.process + def.source, { at: stamp, rows: kept });
    return kept;
  }

  /** "Now" in the data's world: the as-of day at the current company wall-clock time. */
  async function nowStamp() {
    const hub = await data();
    return `${hub.asOf} ${localNow().hm}`;
  }
  /** Reassignments a lead made on Today: item id -> person. */
  async function assignments() {
    return new Map((await getRecords<{ id: string; owner: string }>(opts.tool, "assign")).map((a) => [a.id, a.owner]));
  }

  async function build(def: WorkDef, r: Row, saved: Map<string, any>, assigned: Map<string, string> = new Map(), now = ""): Promise<WorkItem> {
    const key = def.key(r);
    // The clock a visual reads (a passed respond-by turns red); set right before the synchronous map().
    const at = now || (await nowStamp());
    setNow(at);
    const m = def.map(r);
    const d = saved.get(key);
    const decision = d && d.status !== "pending" ? { status: d.status, note: d.note ?? "", by: d.decided_by ?? "", at: d.decided_at ? String(d.decided_at) : "" } : null;
    const ai = [...(def.ai ?? []).filter((a) => !a.when || a.when(r)).map((a) => ({ id: a.id, label: a.label, hint: a.hint ?? "", drafts: Boolean(a.toDraft) })), { id: "explain", label: "Explain & suggest next step", hint: "AI reads this item's evidence." },
      // Team skills (lib/skills.ts) for this kind of item.
      ...(await skillsFor(def.kind.kind)).map((s) => ({ id: `skill-${s.id}`, label: s.name, hint: s.description || "A skill written by your team.", drafts: s.output === "draft" }))];
    const item = WorkItem.parse({
      ...m,
      id: `${def.process}:${key}`, key, process: def.process, kind: def.kind.kind, team: def.kind.team,
      actions: m.actions ?? (def.actions ? def.actions(r) : defaultActions()),
      ai, decision, open: !decision,
    });
    // An approved edited draft replaces the generated one.
    if (d?.payload?.draft) item.draft = { ...(item.draft ?? { to: "", subject: "", by: "" }), ...d.payload.draft, by: `edited by ${d.decided_by}` };
    // Owner = who works the item: a lead's reassignment, else the role that works this queue (from HR), else the
    // item's own owner (account manager, deal owner, assignee).
    const hub = await data();
    item.owner = assigned.get(item.id) ?? actorFor(hub, def.process, CATALOG[def.process]?.acts, key) ?? item.owner;
    item.priority = urgencyByRule(item, at, Boolean(def.atRisk?.(r)));
    return item;
  }

  async function allItems(call: SelfCall, filter: { kind?: string; process?: string } = {}) {
    const out: WorkItem[] = [];
    const assigned = await assignments(), now = await nowStamp();
    const errors: { process: string; error: string }[] = [];
    const ran = new Set<string>();
    for (const def of opts.work) {
      if (filter.kind && def.kind.kind !== filter.kind) continue;
      if (filter.process && def.process !== filter.process) continue;
      try {
        const rows = await rowsOf(def, call);
        const saved = await decisions(opts.tool, def.process);
        for (const r of rows) out.push(await build(def, r, saved, assigned, now));
        ran.add(def.process);
      } catch (e) {
        errors.push({ process: def.process, error: String((e as Error).message ?? e) });
      }
    }
    return { items: out, errors, ran };
  }

  async function findItem(call: SelfCall, id: string) {
    const [process, ...rest] = id.split(":");
    const key = rest.join(":");
    for (const def of opts.work.filter((d) => d.process === process)) {
      const rows = await rowsOf(def, call);
      const r = rows.find((x) => def.key(x) === key);
      if (r) return { def, row: r, item: await build(def, r, await decisions(opts.tool, def.process), await assignments()) };
    }
    return null;
  }

  app.get("/views/kinds", (c) => {
    const seen = new Map<string, any>();
    for (const d of opts.work) seen.set(d.kind.kind, KindMeta.parse(d.kind));
    return c.json([...seen.values()]);
  });

  app.get("/work/items", async (c) => {
    const q = (k: string) => c.req.query(k) ?? "";
    const { items, errors } = await allItems(self(c), { kind: q("kind") || undefined, process: q("process") || undefined });
    const text = q("q").toLowerCase();
    const list = items.filter((i) =>
      (!q("customer") || i.customer?.id === q("customer")) &&
      (!q("lane") || i.lane === q("lane")) &&
      (q("open") !== "1" || i.open) &&
      (!text || `${i.title} ${i.summary} ${i.customer?.name ?? ""} ${i.tags.join(" ")}`.toLowerCase().includes(text)));
    list.sort(byUrgency);
    if (errors.length) c.header("X-View-Errors", JSON.stringify(errors).slice(0, 1000));
    return c.json(list);
  });

  app.get("/work/items/:id", async (c) => {
    const hit = await findItem(self(c), c.req.param("id"));
    return hit ? c.json(hit.item) : c.json({ error: "not found" }, 404);
  });

  app.post("/work/items/:id/ai/:ai", async (c) => {
    const call = self(c);
    const hit = await findItem(call, c.req.param("id"));
    if (!hit) return c.json({ error: "not found" }, 404);
    if (c.req.param("ai") === "explain") {
      const context = hit.def.context ? await hit.def.context(hit.row, call).catch(() => ({})) : undefined;
      return c.json({ draft: null, checks: [], ...(await explain(hit.item, c.get("user"), { today: (await data()).asOf, context, rulesOnly: Boolean(hit.def.noAi?.(hit.row)) })) });
    }
    if (c.req.param("ai").startsWith("skill-")) {
      const s = (await skills()).find((x) => `skill-${x.id}` === c.req.param("ai") && x.enabled);
      if (!s) return c.json({ error: "no such skill" }, 404);
      const out = await runSkill(s, hit.item, c.get("user"));
      const wanted = hit.def.checks?.(hit.row) ?? [];
      const draftText = `${out.draft?.subject ?? ""}\n${out.draft?.body ?? ""}`;
      const checks: FactCheck[] = out.draft ? [...checkFacts(draftText, wanted), ...[placeholderCheck(hit.def.tokens ? draftText.replace(hit.def.tokens, "") : draftText)].filter((x): x is FactCheck => Boolean(x))] : [];
      return c.json({ ...out, checks });
    }
    const a = (hit.def.ai ?? []).find((x) => x.id === c.req.param("ai"));
    if (!a) return c.json({ error: "no such AI action" }, 404);
    const resp = await call(a.path(hit.row), { method: a.method ?? "POST", body: a.body ? a.body(hit.row) : a.method === "GET" ? undefined : {} });
    const by = String(resp?.written_by ?? resp?.source ?? resp?.by ?? "rules");
    const written = a.toDraft ? a.toDraft(resp, hit.row) : null;
    const draft = written ? { ...written, by } : null;
    const blocks = a.toBlocks ? a.toBlocks(resp, hit.row) : draft ? [] : [{ title: a.label, text: typeof resp === "string" ? resp : JSON.stringify(resp, null, 2) }];
    const wanted = (a.checks ?? hit.def.checks)?.(hit.row) ?? [];
    const checks: FactCheck[] = draft ? [...checkFacts(`${draft.subject}\n${draft.body}`, wanted), ...[placeholderCheck(`${draft.subject}\n${draft.body}`)].filter((x): x is FactCheck => Boolean(x)), ...(hit.def.policy?.(`${draft.subject}\n${draft.body}`) ?? [])] : [];
    return c.json({ draft, blocks, checks, by, ai: /^AI/i.test(by) });
  });

  // Try a skill (saved or still being written) on one item before switching it on.
  app.post("/skills/test", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const def = SkillInput.safeParse(b.skill ?? {});
    if (!def.success) return c.json({ error: def.error.issues.map((i) => i.message).join("; ") }, 400);
    const hit = await findItem(self(c), String(b.item_id ?? ""));
    if (!hit) return c.json({ error: "pick an item to test on" }, 404);
    return c.json({ item: { id: hit.item.id, title: hit.item.title }, ...(await runSkill(def.data, hit.item, c.get("user"))) });
  });

  async function record(c: Context<ToolEnv>, id: string, body: any, user: ToolUser) {
    const hit = await findItem(self(c), id);
    if (!hit) return { status: 404, json: { error: "not found" } };
    const actionId = String(body.action ?? "");
    if (actionId === "undo") {
      await decide({ tool: opts.tool, process: hit.def.process, item_key: hit.item.key, status: "pending", note: "", payload: {}, decided_by: user.sub });
      return { status: 200, json: { ok: true } };
    }
    const action = hit.item.actions.find((x) => x.id === actionId);
    if (!action) return { status: 400, json: { error: `unknown action '${actionId}'` } };
    if (action.roles.length && user.role !== "admin" && !action.roles.includes(user.role)) return { status: 403, json: { error: `your role may not ${action.label.toLowerCase()}` } };
    const note = String(body.note ?? "").trim();
    if (action.needsNote && !note) return { status: 400, json: { error: "please give a reason" } };
    let payload: any = {};
    if (action.sendsDraft) {
      const draft = { ...(hit.item.draft ?? {}), ...(body.draft ?? {}) };
      if (!String(draft.body ?? "").trim()) return { status: 400, json: { error: "the draft is empty" } };
      const text = `${draft.subject ?? ""}\n${draft.body}`;
      const policy = hit.def.policy?.(text) ?? [];
      const checks = [...checkFacts(text, hit.def.checks?.(hit.row) ?? []), ...[placeholderCheck(hit.def.tokens ? text.replace(hit.def.tokens, "") : text)].filter((x): x is FactCheck => Boolean(x)), ...policy];
      const failed = checks.filter((x) => !x.ok);
      if (failed.length && !body.override) return { status: 409, json: { error: policy.some((x) => !x.ok) ? "the draft breaks the policy" : "the draft is missing facts", checks } };
      if (policy.some((x) => !x.ok) && !["admin", "lead"].includes(user.role)) return { status: 403, json: { error: `${policy.find((x) => !x.ok)!.label}: only a lead can send this`, checks } };
      payload = { draft, checks, overridden: failed.length > 0 };
    }
    // Approved drafts go out (email by default, or the process's own channel); a failed send stops the decision.
    if (action.sendsDraft && action.status === "approved" && (hit.def.deliver || !hit.def.onDecide)) {
      const d = payload.draft ?? {};
      const sent: SendResult[] = hit.def.deliver
        ? await hit.def.deliver(hit.row, d, { user, process: hit.def.process, key: hit.item.key })
        : [await sendMail({ to: d.to ?? "", cc: d.cc, subject: d.subject ?? "", body: d.body ?? "", from: hit.def.from?.(hit.row) }, { process: hit.def.process, ref: hit.item.key, by: user.sub, mode: "approved" })];
      const bad = sent.find((x) => x.status === "failed");
      if (bad) return { status: 502, json: { error: `not sent (${bad.channel}): ${bad.error}`, sent } };
      payload = { ...payload, sent: sent.map((x) => ({ channel: x.channel, via: x.via, status: x.status, to: x.to, id: x.id, file: x.file })) };
    }
    // The engine's own record first (it may refuse, e.g. wrong role); then the decision.
    if (hit.def.onDecide) {
      try { await hit.def.onDecide(hit.row, { action: action.id, status: action.status, note, draft: payload.draft }, self(c)); } catch (e) {
        return { status: 502, json: { error: `the ${hit.def.process} engine refused: ${String((e as Error).message ?? e)}` } };
      }
    }
    await decide({ tool: opts.tool, process: hit.def.process, item_key: hit.item.key, status: action.status, note, payload, decided_by: user.sub });
    return { status: 200, json: { ok: true, status: action.status } };
  }

  // A lead (or admin) gives an item to someone else on their team. Empty owner = back to the default.
  app.post("/work/items/:id/assign", async (c) => {
    const user = c.get("user");
    if (!["admin", "lead"].includes(user.role)) return c.json({ error: "only a lead can reassign" }, 403);
    const hit = await findItem(self(c), c.req.param("id"));
    if (!hit) return c.json({ error: "not found" }, 404);
    if (user.role !== "admin" && hit.item.team !== user.team) return c.json({ error: "a lead reassigns work of their own team" }, 403);
    const owner = String((await c.req.json().catch(() => ({}))).owner ?? "").trim().slice(0, 120);
    await putRecord(opts.tool, "assign", hit.item.id, { id: hit.item.id, owner: owner || undefined, by: user.sub, at: new Date().toISOString() });
    return c.json({ ok: true, owner: owner || (await findItem(self(c), c.req.param("id")))?.item.owner || "" });
  });

  app.post("/work/items/:id/decide", async (c) => {
    const r = await record(c, c.req.param("id"), await c.req.json().catch(() => ({})), c.get("user"));
    return c.json(r.json, r.status as any);
  });

  app.post("/work/bulk", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const ids: string[] = Array.isArray(b.ids) ? b.ids.map(String).slice(0, 500) : [];
    const results = [];
    for (const id of ids) {
      const r = await record(c, id, { action: b.action, note: b.note }, c.get("user"));
      results.push({ id, status: r.status, ...(r.status === 200 ? {} : { error: (r.json as any).error }) });
    }
    return c.json({ done: results.filter((r) => r.status === 200).length, failed: results.filter((r) => r.status !== 200) });
  });

  app.get("/insights", async (c) => {
    const user = c.get("user");
    const call = self(c);
    const out = [];
    for (const d of opts.insights) {
      if (d.roles?.length && user.role !== "admin" && !d.roles.includes(user.role)) continue;
      try {
        out.push(Insight.parse({ id: d.id, title: d.title, topic: d.topic, team: opts.team, description: d.description ?? "", kind: d.kind, data: d.map(await call(d.source)), narrate: d.narrate ?? "", order: d.order ?? 50, roles: d.roles ?? [] }));
      } catch (e) {
        out.push({ id: d.id, title: d.title, topic: d.topic, team: opts.team, kind: "text", data: `Could not load: ${String((e as Error).message ?? e)}`, narrate: "", order: 99, description: "", roles: [] });
      }
    }
    return c.json(out);
  });

  app.get("/customers/:id/panels", async (c) => {
    const call = self(c);
    const out: any[] = [];
    for (const fn of opts.panels) {
      let panels: Panel[] = [];
      try { panels = await fn(c.req.param("id"), call); } catch (e) { console.warn("panel failed", e); }
      // One by one: a malformed picture drops its own panel, not its neighbours.
      for (const p of panels) { try { out.push(Panel.parse({ ...p, team: p.team || opts.team })); } catch (e) { console.warn(`panel ${p.id} failed`, e); } }
    }
    return c.json(out.sort((a, b) => a.order - b.order));
  });

  return { allItems, findItem };
}

export function byUrgency(a: WorkItem, b: WorkItem) {
  return Number(b.open) - Number(a.open)
    || Number(b.open && b.pin) - Number(a.open && a.pin)
    || PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
    || (a.due && b.due ? a.due.localeCompare(b.due) : a.due ? -1 : b.due ? 1 : 0)
    || b.score - a.score;
}
