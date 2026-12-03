// The view contract: what a tool gives the mothership's work-centred screens.
//
// A tool no longer ships one screen per process. Each process instead
// contributes to four shared views:
//
//   Work items  -> Today (inbox), Boards (kanban), the customer profile
//   Panels      -> the customer profile (Customers > one customer)
//   Insights    -> Insights (metrics, reports, model quality)
//   Knowledge   -> Knowledge (work items whose kind is marked `knowledge`)
//
// Everything here is plain data (zod schemas) so the mothership can validate
// it and the tests can check every producer against it.
import { z } from "zod";

export const Priority = z.enum(["urgent", "high", "normal", "low"]);
export type Priority = z.infer<typeof Priority>;
export const PRIORITY_RANK: Record<Priority, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

export const Tone = z.enum(["", "green", "red", "yellow", "blue", "purple", "primary", "muted"]);

/** One labelled value shown on a card or in the reader. */
export const Fact = z.object({
  label: z.string(),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  format: z.enum(["text", "currency", "number", "percent", "date", "datetime", "relative", "code", "url"]).default("text"),
  tone: Tone.default(""),
  /** The item's visual already shows it: the reader folds it under the other facts (it stays in the data and for AI). */
  covered: z.boolean().default(false),
});
export type Fact = z.input<typeof Fact>;

// ---------- Visuals ----------
// One picture per item, chosen by the decision its buttons make: a path for "where is it", a meter for "is it over
// the line", parts for "what is it made of", a side-by-side for "do these two agree", a timeline for "when". Plain
// data: a tool says what to draw; the mothership draws it with the Gentelella v4 components of Assets/template
// (stepper, ips-step timeline, version-bar, storage-bar, rating-bars, avatar-stack, stat-spark). Unknown types are
// skipped by the mothership, so a tool can add one before the screens know it.
const VFormat = z.enum(["number", "currency", "percent", "days", "text"]).default("number");
const head = { title: z.string().default(""), sub: z.string().default(""), note: z.string().default("") };
const mark = z.object({ value: z.number(), label: z.string() });

/** Where an item is on a path: the collections policy, a deal's stages, an onboarding. */
export const VPath = z.object({
  type: z.literal("path"), ...head,
  steps: z.array(z.object({ label: z.string(), sub: z.string().default(""), state: z.enum(["done", "active", "next", "late", "skipped"]).default("next") })).min(2).max(10),
  /** How far along the line after the active step (0..1), e.g. day 66 of the 45 → 90 stretch. */
  progress: z.number().min(0).max(1).optional(),
});
/** One number against its rule: match confidence against the 85% line, an ICP score against the hot score. */
export const VMeter = z.object({
  type: z.literal("meter"), ...head,
  value: z.number(), max: z.number().positive(), format: VFormat,
  /** The big number above the bar (default: the value) and a few words after it. */
  label: z.string().default(""), caption: z.string().default(""),
  tone: Tone.default("primary"),
  mark: mark.nullable().default(null),
  /** Bands under the bar, left to right: each ends at `to` (same unit as value). */
  zones: z.array(z.object({ label: z.string(), to: z.number() })).max(5).default([]),
  /** Also draw it, small, on the item's board card. */
  card: z.boolean().default(false),
});
/** Parts of a whole: today's batch by policy step, seats used against seats paid. */
export const VParts = z.object({
  type: z.literal("parts"), ...head,
  segments: z.array(z.object({ label: z.string(), value: z.number().min(0), tone: Tone.default(""), count: z.string().default("") })).min(1).max(12),
  format: VFormat, label: z.string().default(""), caption: z.string().default(""),
});
/** Two records field by field: a receipt and its invoice, an invoice now and at renewal. */
export const VCompare = z.object({
  type: z.literal("compare"), ...head,
  left: z.string(), right: z.string(),
  rows: z.array(z.object({ label: z.string(), left: z.string(), right: z.string(), state: z.enum(["ok", "bad", "info", ""]).default(""), check: z.string().default("") })).min(1).max(14),
});
/** Dated events: an SLA clock (steps) or what happened (list). */
export const VTimeline = z.object({
  type: z.literal("timeline"), ...head,
  events: z.array(z.object({ label: z.string(), at: z.string().default(""), detail: z.string().default(""), state: z.enum(["done", "active", "late", "next", ""]).default("") })).min(1).max(14),
  layout: z.enum(["steps", "list"]).default("steps"),
});
/** Who acts and who hears: a hand-off (→), a disagreement (≠) or a group. */
export const VPeople = z.object({
  type: z.literal("people"), ...head,
  people: z.array(z.object({ name: z.string(), role: z.string().default(""), count: z.number().optional(), off: z.boolean().default(false) })).min(1).max(12),
  link: z.enum(["→", "≠", ""]).default(""),
});
/** This against that: bars on one scale, or signed bars around zero for changes and drivers. */
export const VBars = z.object({
  type: z.literal("bars"), ...head,
  rows: z.array(z.object({ label: z.string(), value: z.number(), tone: Tone.default(""), note: z.string().default("") })).min(1).max(40),
  format: VFormat, max: z.number().positive().optional(),
  ref: mark.nullable().default(null),
  signed: z.boolean().default(false),
});
/** How a score or a total is built: a start, the steps up or down, the end. */
export const VWaterfall = z.object({
  type: z.literal("waterfall"), ...head,
  start: z.object({ label: z.string(), value: z.number() }),
  steps: z.array(z.object({ label: z.string(), value: z.number(), note: z.string().default("") })).min(1).max(12),
  end: z.string().default("Now"), format: VFormat, max: z.number().positive().optional(),
  /** Shaded bands behind the bars, from 0: e.g. red under 50, amber under 70. */
  bands: z.array(z.object({ label: z.string(), to: z.number(), tone: Tone.default("") })).max(4).default([]),
});
/** A journal: debit and credit lines that must balance. */
export const VLedger = z.object({
  type: z.literal("ledger"), ...head,
  lines: z.array(z.object({ account: z.string(), memo: z.string().default(""), debit: z.number().default(0), credit: z.number().default(0) })).min(1).max(40),
});
/** Checks before a decision: passed, failed, or why a person reads it. */
export const VChecks = z.object({
  type: z.literal("checks"), ...head,
  items: z.array(z.object({ label: z.string(), state: z.enum(["ok", "bad", "info"]) })).min(1).max(12),
});
/** A level over time (line) or counts per period (bars). */
export const VSpark = z.object({
  type: z.literal("spark"), ...head,
  points: z.array(z.object({ label: z.string(), value: z.number(), tone: Tone.default("") })).min(2).max(36),
  format: VFormat, min: z.number().optional(), max: z.number().optional(),
  ref: mark.nullable().default(null),
  kind: z.enum(["line", "bars"]).default("line"),
});
/** A long list folded by group: the batch's 46 emails by policy step. */
export const VGroups = z.object({
  type: z.literal("groups"), ...head,
  groups: z.array(z.object({
    label: z.string(), tone: Tone.default(""), value: z.number().optional(), count: z.number().optional(),
    rows: z.array(z.array(z.string()).max(4)).max(300), open: z.boolean().default(false),
  })).min(1).max(12),
  format: VFormat,
});
/** A few headline numbers, each with its last months as small bars. */
export const VStats = z.object({
  type: z.literal("stats"), ...head,
  stats: z.array(z.object({
    label: z.string(), value: z.number().nullable(), format: VFormat, sub: z.string().default(""),
    series: z.array(z.number()).max(36).default([]), prev: z.number().nullable().default(null),
    target: z.number().nullable().default(null), better: z.enum(["higher", "lower"]).default("higher"),
  })).min(1).max(12),
});
export const Visual = z.discriminatedUnion("type", [VPath, VMeter, VParts, VCompare, VTimeline, VPeople, VBars, VWaterfall, VLedger, VChecks, VSpark, VGroups, VStats]);
export type Visual = z.input<typeof Visual>;

/** A decision button. `status` is stored with the item (approved, held, ...). */
export const Action = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(["approved", "rejected", "held", "escalated", "done", "pending"]),
  variant: z.enum(["primary", "danger", "default"]).default("default"),
  /** Ask for a reason before recording (rejections, holds). */
  needsNote: z.boolean().default(false),
  /** The draft text the person may edit is saved with the decision. */
  sendsDraft: z.boolean().default(false),
  /** Allowed for these roles only (empty = everyone who can see the item). */
  roles: z.array(z.string()).default([]),
  /** What happens, in plain words, shown under the button. */
  hint: z.string().default(""),
});
export type Action = z.input<typeof Action>;

/** An AI action on one item, e.g. "Write the reminder". drafts: it writes the item's draft, so the reader offers it
 *  next to the draft (not among the other AI help, and never an action that only reads or explains). */
export const AiAction = z.object({ id: z.string(), label: z.string(), hint: z.string().default(""), drafts: z.boolean().default(false) });

export const Draft = z.object({
  to: z.string().default(""),
  subject: z.string().default(""),
  body: z.string(),
  /** "rules", "company template", "AI (model)" ... */
  by: z.string().default("rules"),
  /** Character limit (social posts): the reader shows a counter. 0 = none. */
  limit: z.number().default(0),
});
export type Draft = z.input<typeof Draft>;

export const Decision = z.object({ status: z.string(), note: z.string(), by: z.string(), at: z.string() });

export const WorkItem = z.object({
  /** Unique within the tool: "<process>:<key>". */
  id: z.string(),
  key: z.string(),
  process: z.string(),
  kind: z.string(),
  title: z.string(),
  summary: z.string().default(""),
  team: z.string(),
  customer: z.object({ id: z.string(), name: z.string() }).nullable().default(null),
  priority: Priority,
  /** Order within the same priority: higher first. */
  score: z.number().default(0),
  /** Deadline: "YYYY-MM-DD" or "YYYY-MM-DD HH:MM" (US Central wall clock). */
  due: z.string().default(""),
  amount: z.number().nullable().default(null),
  /** Board column. */
  lane: z.string().default(""),
  owner: z.string().default(""),
  tags: z.array(z.string()).default([]),
  /** Why the item is here: evidence, in plain sentences. */
  reasons: z.array(z.string()).default([]),
  facts: z.array(Fact).default([]),
  /** Source text the person should read (ticket body, lead message, review...). */
  quote: z.string().default(""),
  /** What the quote is, when it is not the customer's words: "Bank reference", "Latest notes". */
  quoteLabel: z.string().default(""),
  /** The quote starts folded: a picture above already shows it in short (a deal's notes as a timeline). */
  quoteFold: z.boolean().default(false),
  /** The pictures that answer the item's decision, drawn above the evidence (see Visual). */
  visual: z.array(Visual).max(6).default([]),
  /** Weighted or expected value (a deal's amount at its win rate): boards add it up per lane. */
  expected: z.number().nullable().default(null),
  /** Shown first in its owner's "Next up" while open (the daily batch: one click clears dozens). */
  pin: z.boolean().default(false),
  draft: Draft.nullable().default(null),
  ai: z.array(AiAction).default([]),
  actions: z.array(Action).default([]),
  decision: Decision.nullable().default(null),
  /** True while a person still has to act. */
  open: z.boolean().default(true),
});
export type WorkItem = z.output<typeof WorkItem>;
export type WorkItemIn = z.input<typeof WorkItem>;

/** How a kind of item looks and where it shows. */
export const KindMeta = z.object({
  kind: z.string(),
  label: z.string(),
  plural: z.string(),
  team: z.string(),
  icon: z.string().default("tool"),
  /** Show on Knowledge instead of Today. */
  knowledge: z.boolean().default(false),
  board: z.object({
    id: z.string(),
    title: z.string(),
    /** fold: the lane shows as a count until opened (spam, students, vendors on the Leads board). */
    lanes: z.array(z.object({ id: z.string(), label: z.string(), tone: Tone.default(""), fold: z.boolean().default(false) })),
    /** A picture over the lanes: funnel = count, amount and expected value per lane (Pipeline);
     *  weeks = amount due per week for the next 13 weeks, split by lane (Renewals). */
    header: z.enum(["", "funnel", "weeks"]).default(""),
  }).nullable().default(null),
  /** One line shown on the empty state and in help. */
  help: z.string().default(""),
});
export type KindMeta = z.input<typeof KindMeta>;

/** A block on the customer profile. */
export const Panel = z.object({
  id: z.string(),
  title: z.string(),
  team: z.string(),
  /** facts: label/value grid; list: lines; table: rows+columns; series: chart; score: one big number with reasons;
   *  timeline: dated events, newest first ([{ at, label, detail?, tone? }]); visual: one Visual block */
  kind: z.enum(["facts", "list", "table", "series", "score", "timeline", "visual"]),
  tone: Tone.default(""),
  /** Lower = higher on the page. */
  order: z.number().default(50),
  data: z.any(),
}).transform((p) => (p.kind === "visual" ? { ...p, data: Visual.parse(p.data) } : p));
export type Panel = z.input<typeof Panel>;

/** A card on Insights. */
export const Insight = z.object({
  id: z.string(),
  title: z.string(),
  topic: z.enum(["Cash & revenue", "Growth & pipeline", "Customers", "Support", "Spend", "Quality of the tools"]),
  team: z.string(),
  description: z.string().default(""),
  /** visual: data is one Visual block (a bridge, headline stats with their months, bars). */
  kind: z.enum(["kpis", "chart", "table", "list", "text", "visual"]),
  data: z.any(),
  /** POST path (tool-relative) that writes a narrative with AI. */
  narrate: z.string().default(""),
  order: z.number().default(50),
  /** Roles that may see it (empty = everyone with access to the tool). */
  roles: z.array(z.string()).default([]),
}).transform((i) => (i.kind === "visual" ? { ...i, data: Visual.parse(i.data) } : i));
export type Insight = z.input<typeof Insight>;
