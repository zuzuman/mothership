// Step coverage measured from what actually ran in the last `coverage_days` (default 30): decisions people made,
// messages sent, changes written to other systems, background jobs, AI calls, and where each dataset came from.
// The catalog (lib/views/catalog.ts) says what each step was built to do ("designed"); this says what happened
// ("measured"). Shown on the Processes page next to each other, and written by `npm run coverage`.
//
//   auto    the tool did it by itself in the window (a job ran, an automatic send or write succeeded, live data read,
//           the process's logic found work)
//   assist  the tool prepared it and a person approved it (an approved send or write, a decision)
//   person  stays with a person by design, or only people acted
//   gap     nothing ran: not built, or built but switched off or not connected (e.g. only written to the outbox)
import { actionLog, type ActionLog } from "./actions/log.js";
import { data } from "./data/hub.js";
import { docSource } from "./data/files.js";
import { filesFor, ROOM_FILES } from "./data/room-map.js";
import { aiLog } from "./llm.js";
import { cfg } from "./platform.js";
import { jobRuns } from "./schedule.js";
import { decisions } from "./store.js";
import { CATALOG } from "./views/catalog.js";

export type Status = "auto" | "assist" | "person" | "gap";
export type StepKind = "data" | "engine" | "send" | "write" | "person";
export interface StepCoverage { step: string; designed: Status; measured: Status; kind: StepKind; evidence: string; last: string }
export interface ProcessCoverage { process: string; window_days: number; steps: StepCoverage[]; counts: Record<Status, number> }

const SEND = new Set(["email", "slack", "sms"]);
const WRITE = new Set(["hubspot", "zendesk", "quickbooks", "stripe", "hubspot-cms", "jira", "docusign", "app"]);

/** What kind of evidence would show a step ran, from the step's own words. */
export function kindOf(step: string, designed: Status): StepKind {
  const s = step.toLowerCase();
  if (designed === "person" || /^(phone|interview|kick-off|train|listen|agree|decide the renewal|review red|raise it on|present)/.test(s) || /on a call/.test(s)) return "person";
  if (/(in quickbooks|in stripe|in hubspot|jira|fix the others|^publish|update the battlecards|pay and file|configure|connect the accounting|send for signature|raise the invoice|^update seats|^import clients)/.test(s)) return "write";
  if (/^(write .*email|write reminder|write follow|write the reply|write a first email|reply|send|email the|chase|tell |pass |hand |escalate|share|report |get approval|get discount|update affected)/.test(s)) return "send";
  if (/^(export|download|pull|open |read each|read the lead|read new|read low|import the|list renewals|collect bills)/.test(s)) return "data";
  return "engine";
}

const since = (days: number) => new Date(Date.now() - days * 864e5).toISOString();
const latest = (xs: string[]) => xs.filter(Boolean).sort().at(-1) ?? "";
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

function fromActions(rows: ActionLog[], channels: Set<string>) {
  const mine = rows.filter((r) => channels.has(r.channel));
  const sentAuto = mine.filter((r) => r.status === "sent" && r.mode === "auto");
  const sentApproved = mine.filter((r) => r.status === "sent" && r.mode !== "auto");
  const dry = mine.filter((r) => r.status === "dry-run");
  return { sentAuto, sentApproved, dry, last: latest(mine.map((r) => r.at)) };
}

/**
 * Measure one process. `itemsNow` = open work items its logic produces right now (the caller counts them, so the
 * measurement does not rebuild every queue).
 */
export async function measure(processId: string, opts: { tool: string; itemsNow: number; ranNow?: boolean; days?: number }): Promise<ProcessCoverage> {
  const days = Number(opts.days ?? cfg("coverage_days") ?? 30);
  const from = since(days);
  const hub = await data();
  const acts = (await actionLog({ process: processId, limit: 5000 })).filter((r) => r.at >= from);
  const sends = fromActions(acts, SEND), writes = fromActions(acts, WRITE);
  const decided = [...(await decisions(opts.tool, processId)).values()].filter((d) => String(d.decided_at) >= from && d.status !== "pending");
  const people = new Set(decided.map((d) => d.decided_by));
  const runs = (await jobRuns(processId)).filter((r) => r.last_at >= from);
  const ai = aiLog().filter((a) => a.process === processId && a.at >= from);
  const aiByModel = ai.filter((a) => a.source === "llm").length;
  // Datasets this process reads, and where each came from on the last load.
  const used = filesFor(processId).filter((f) => f.used).map((f) => ROOM_FILES.find((r) => r.path === f.path)).filter(Boolean);
  const sources = used.map((f) => (f!.dataset ? hub.reports.find((r) => r.entity === f!.dataset)?.source ?? "missing" : docSource(f!.doc ?? "")));
  const live = sources.filter((s) => s === "api").length, files = sources.filter((s) => s === "room").length;

  const steps = (CATALOG[processId]?.steps ?? []).map(([step, designed]): StepCoverage => {
    const kind = kindOf(step, designed);
    const out = (measured: Status, evidence: string, last = ""): StepCoverage => ({ step, designed, measured, kind, evidence, last });
    if (kind === "data") {
      if (live && !files) return out("auto", `read live from the connected system (${plural(live, "source")})`);
      if (live) return out("auto", `${live} live, ${files} still from placeholder files`);
      if (files) return out("gap", "only the placeholder export in platform/data/room: no live connection, nobody exports it daily");
      return out("gap", "no data for this step");
    }
    if (kind === "send") {
      if (sends.sentAuto.length) return out("auto", `${plural(sends.sentAuto.length, "message")} sent by itself`, sends.last);
      if (sends.sentApproved.length) return out("assist", `${plural(sends.sentApproved.length, "message")} sent after a person approved`, sends.last);
      if (sends.dry.length) return out("gap", `${plural(sends.dry.length, "message")} prepared, but only written to the outbox (no email or Slack connected)`, sends.last);
      return out(designed === "person" ? "person" : "gap", designed === "person" ? "with a person by design" : `nothing sent in ${days} days`);
    }
    if (kind === "write") {
      if (writes.sentAuto.length) return out("auto", `${plural(writes.sentAuto.length, "change")} written by itself`, writes.last);
      if (writes.sentApproved.length) return out("assist", `${plural(writes.sentApproved.length, "change")} written after a person approved`, writes.last);
      if (writes.dry.length) return out("gap", `${plural(writes.dry.length, "change")} prepared, but only written to the outbox (write-back switched off)`, writes.last);
      return out(designed === "person" ? "person" : "gap", designed === "person" ? "with a person by design" : `nothing written to another system in ${days} days`);
    }
    if (kind === "person") {
      if (decided.length) return out(designed === "person" ? "person" : "assist", `${plural(decided.length, "decision")} by ${plural(people.size, "person")}`, latest(decided.map((d) => String(d.decided_at))));
      return out("person", designed === "person" ? "with a person by design" : "done outside the app");
    }
    // engine: the process's logic ran (it found work now, a job ran, or AI read or drafted for it)
    const bits = [opts.itemsNow ? `${plural(opts.itemsNow, "item")} found now` : opts.ranNow ? "checked now: nothing needs a person" : "", runs.length ? `job ran ${plural(runs.reduce((n, r) => n + r.runs, 0), "time")}` : "", aiByModel ? `${plural(aiByModel, "AI answer")}` : ""].filter(Boolean);
    if (bits.length) return out(designed === "assist" && decided.length ? "assist" : "auto", bits.join(", "), latest([...runs.map((r) => r.last_at), ...ai.map((a) => a.at)]));
    return out("gap", `did not run in ${days} days`);
  });
  const counts: Record<Status, number> = { auto: 0, assist: 0, person: 0, gap: 0 };
  for (const s of steps) counts[s.measured]++;
  return { process: processId, window_days: days, steps, counts };
}

export const COVERAGE_FIELDS = [
  { key: "coverage_days", label: "Processes page: measure what ran over the last (days)", type: "number", default: 30, min: 1, max: 365 },
];
