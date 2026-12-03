// Software requests. Anyone can ask for a tool (name + URL + why). The tool
// checks it against what the company already pays for (Finance's software
// list, fetched through the mothership), against similar tools and earlier
// requests, then approves, declines or leaves it pending for finance.
// Guardrails in code bound what the AI may decide; finance can override.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { aiJson } from "../lib/llm.js";
import { callTool, cfg, type ToolUser } from "../lib/platform.js";
import { saasFunction } from "../lib/saas.js";
import { getRecord, getRecords, putRecord } from "../lib/store.js";
import { nameSimilarity, normName } from "../lib/text.js";
import { createTool, withViews, type ProcessDef } from "../lib/tool.js";
import { views } from "./views.js";
import { catalogue as localCatalogue } from "../finance/fin5-software.js";
import { PEOPLE_PROCESS, registerPeople, sendPlan } from "./people.js";
import { PUBLIC_CONFIG, PUBLIC_PATHS, registerPublic } from "./public.js";
import { registerSeats, SEATS_PROCESS } from "./seats.js";

const TOOL = "software-requests";
type Verdict = "approved" | "declined" | "pending";
interface CatalogueItem { vendor: string; function?: string; functions?: string[]; category: string; status: string; owner: string; annual_cost: number; seats?: number | null }
interface SoftwareRequest {
  id: string; created_at: string; tool_name: string; url: string; reason: string; seats: number; est_monthly_cost: number | null; needed_by: string;
  requested_by: string; requester_name: string; team: string;
  status: Verdict; decided_by: string; decided_at: string; decision_reason: string;
  check: { function: string; already_paid: string; similar: string[]; earlier_requests: string[]; flags: string[]; ai_verdict: string; ai_reason: string; checked_by: string; catalogue_source: string };
  history: { at: string; by: string; status: Verdict; note: string }[];
}

async function getCatalogue(): Promise<{ items: CatalogueItem[]; source: string }> {
  try { return { items: await callTool<CatalogueItem[]>("finance", "/software/catalogue"), source: "Finance software list (via mothership)" }; }
  catch (e) {
    // Fallback: rebuild from vendor bills (same rules Finance uses), without finance's owner edits
    return { items: await localCatalogue("finance"), source: `vendor bills (Finance not reachable: ${String((e as Error).message).slice(0, 80)})` };
  }
}

const domain = (u: string) => String(u ?? "").toLowerCase().replace(/^https?:\/\/(www\.)?/, "").split(/[/?#]/)[0];
const SENSITIVE_FN = /password manager|ai assistant|file sharing|remote access|crm|accounting|payments|payroll/i;

const Judgement = z.object({
  function: z.string(), same_as_paid: z.string().default(""), similar_paid: z.array(z.string()).default([]),
  verdict: z.enum(["approved", "declined", "pending"]), reason: z.string(),
});

async function evaluate(req: Pick<SoftwareRequest, "tool_name" | "url" | "reason" | "seats" | "est_monthly_cost">, user: ToolUser, others: SoftwareRequest[]) {
  const { items, source } = await getCatalogue();
  const active = items.filter((i) => !/cancel|stopped/i.test(i.status));
  const known = saasFunction(req.tool_name) ?? saasFunction(req.url);
  const fnOf = (i: CatalogueItem) => i.function ?? saasFunction(i.vendor)?.fn ?? i.category.toLowerCase();
  const fnsOf = (i: CatalogueItem) => i.functions ?? saasFunction(i.vendor)?.fns ?? [fnOf(i)];
  // 1. Already paid? (same product by name, alias or domain)
  const same = active.find((i) => nameSimilarity(i.vendor, req.tool_name) >= 0.8 || normName(i.vendor) === normName(req.tool_name) || (known && saasFunction(i.vendor)?.key === known.key) || (domain(req.url) && domain(req.url).includes(normName(i.vendor).replace(/\s/g, ""))));
  // 2. Similar tools already paid for (same function)
  // Similar = a paid tool whose main or secondary job is the requested tool's main job (Mailchimp vs HubSpot's email marketing)
  const fn = known?.fn ?? "";
  const similar = fn ? active.filter((i) => i !== same && fnsOf(i).includes(fn)) : [];
  // 3. Asked before?
  const earlier = others.filter((o) => normName(o.tool_name) === normName(req.tool_name) || (known && saasFunction(o.tool_name)?.key === known.key));
  // 4. AI: classify unknown products and judge similarity against the whole list
  const ai = await aiJson({
    process: "SOFTWARE-REQUEST", user, schema: Judgement, maxTokens: 400,
    system: "You review a staff request for a new SaaS tool. Decide what it is for (function), whether the company already pays for the same product (same_as_paid = vendor name or empty), which paid tools do the same job (similar_paid), and a verdict: declined if already paid or clearly duplicated by a paid tool; pending if a similar tool exists but the reason may justify it, or if cost/risk needs finance; approved if it fills a gap. One-sentence reason addressed to the requester.",
    input: { request: req, paid_software: active.map((i) => ({ vendor: i.vendor, function: fnOf(i), owner: i.owner })) },
    fallback: () => ({ function: fn || "unknown", same_as_paid: same?.vendor ?? "", similar_paid: similar.map((s) => s.vendor), verdict: (same ? "declined" : similar.length ? "pending" : fn ? "approved" : "pending") as Verdict, reason: same ? `We already pay for ${same.vendor}.` : similar.length ? `We already pay for ${similar.map((s) => s.vendor).join(", ")}, which do the same job.` : fn ? `Nothing on the list does ${fn}.` : "Unknown product: finance will check what it is." }),
  });
  const finalFn = fn || ai.data.function;
  const aiSimilar = ai.data.similar_paid.filter((v) => active.some((i) => i.vendor === v));
  const allSimilar = [...new Set([...similar.map((s) => s.vendor), ...aiSimilar])].filter((v) => v !== same?.vendor);
  const aiSame = !same && ai.data.same_as_paid ? active.find((i) => i.vendor === ai.data.same_as_paid) : undefined;
  const paid = same ?? aiSame;

  // ---- Guardrails: rules bound what the AI may decide ----
  const flags: string[] = [];
  const maxAuto = Number(cfg("auto_approve_max_monthly") ?? 50);
  const cost = req.est_monthly_cost ?? null;
  if (cost === null) flags.push("no cost given");
  else if (cost > maxAuto) flags.push(`costs $${cost}/month, above the $${maxAuto} auto-approve limit`);
  if (SENSITIVE_FN.test(finalFn)) flags.push(`${finalFn}: needs a security / data review`);
  if (!req.url) flags.push("no URL");
  const earlierApproved = earlier.find((e) => e.status === "approved");

  let verdict: Verdict, reason: string;
  if (paid) {
    verdict = "declined";
    reason = `We already pay for ${paid.vendor}${paid.owner ? ` (owner: ${paid.owner})` : ""}. Ask ${paid.owner || "finance"} for a seat instead of a new subscription.`;
  } else if (earlierApproved) {
    verdict = "approved";
    reason = `${earlierApproved.tool_name} was already approved for ${earlierApproved.team} on ${earlierApproved.decided_at.slice(0, 10)}: ask for seats on that subscription.`;
  } else if (allSimilar.length) {
    verdict = cfg("similar_policy") === "decline" ? "declined" : "pending";
    reason = `We already pay for ${allSimilar.join(", ")}, which ${allSimilar.length > 1 ? "do" : "does"} the same job (${finalFn}). ${verdict === "pending" ? "Finance will decide; say why the existing tool does not work for you." : "Please use the existing tool."}`;
  } else if (flags.some((f) => !f.startsWith("no URL"))) {
    verdict = "pending";
    reason = `${finalFn && finalFn !== "unknown" ? `Nothing we pay for does ${finalFn}` : "We could not tell what this tool does"}, so finance will review it: ${flags.join("; ")}.`;
  } else {
    verdict = ai.data.verdict === "declined" ? "pending" : ai.data.verdict; // AI may not decline on its own when rules found no duplicate
    reason = verdict === "approved" ? `Approved: nothing on the paid list does ${finalFn}, and the cost is within the auto-approve limit.` : ai.data.reason;
  }
  if (cfg("auto_decide") === false && verdict !== "pending") { reason = `${reason} (Recommendation only: auto-decisions are switched off.)`; }
  return {
    verdict: cfg("auto_decide") === false ? "pending" as Verdict : verdict, reason,
    check: { function: finalFn, already_paid: paid?.vendor ?? "", similar: allSimilar, earlier_requests: earlier.map((e) => `${e.tool_name} by ${e.requester_name || e.requested_by} (${e.team}): ${e.status}`), flags, ai_verdict: ai.data.verdict, ai_reason: ai.data.reason, checked_by: ai.source === "llm" ? `AI (${ai.model}) + rules` : "rules (AI unavailable)", catalogue_source: source },
  };
}

const canDecide = (u: ToolUser) => u.role === "admin" || (u.team === "finance" && u.role === "lead");

const requestPage: ProcessDef = {
  id: "REQ-1", title: "Request software",
  description: "Ask for a tool you need. It is checked straight away against what the company already pays for and similar tools; you see the answer and the reason. Finance reviews anything left pending.",
  sections: [
    { type: "text", title: "The request form for people without an account", source: "/requests/public-link", path: "text" },
    { type: "action", title: "New request", label: "Submit request", method: "POST", path: "/requests", result: "toast", successMessage: "{tool_name}: {status}. {decision_reason}", refresh: "all",
      fields: [
        { key: "tool_name", label: "Tool name", required: true, placeholder: "Miro" },
        { key: "url", label: "Website", placeholder: "https://miro.com" },
        { key: "seats", label: "Seats needed", type: "number", default: 1, min: 1 },
        { key: "est_monthly_cost", label: "Estimated cost per month (USD)", type: "number", min: 0, help: "Total for all seats, if you know it" },
        { key: "needed_by", label: "Needed by", type: "date" },
        { key: "reason", label: "What will you use it for?", type: "textarea", required: true, full: true },
      ] },
    { type: "table", title: "My requests", source: "/requests", params: { mine: 1 }, rowKey: "id", search: false,
      columns: [{ key: "created_at", label: "Asked", format: "date" }, { key: "tool_name", label: "Tool" }, { key: "status", label: "Status", badge: { approved: "green", declined: "red", pending: "yellow" } }, { key: "decision_reason", label: "Why", truncate: true }],
      detail: { title: "{tool_name}", blocks: [{ path: "", fields: ["tool_name", "url", "seats", "est_monthly_cost", "needed_by", "status", "decision_reason", "decided_by", "decided_at"] }, { title: "What was checked", path: "check", fields: ["function", "already_paid", "similar", "earlier_requests", "flags", "checked_by", "catalogue_source"] }, { title: "Your reason", path: "reason", format: "text" }] },
      rowActions: [{ label: "Add a justification", method: "POST", path: "/requests/{id}/justify", when: { field: "status", in: ["pending", "declined"] }, fields: [{ key: "note", label: "Why the existing tool does not work for you", type: "textarea", required: true }], successMessage: "Sent to finance" }] },
  ],
  register() { /* routes below */ },
};
const reviewPage: ProcessDef = {
  id: "REQ-2", title: "Review (finance)", roles: ["admin", "lead"], teams: ["finance"],
  description: "Every request with the automatic decision and its evidence. Finance leads and admins can approve, decline or put any request back to pending; the requester sees the new status and reason.",
  config: [
    { key: "auto_decide", label: "REQ-2: apply decisions automatically (otherwise all requests wait for finance)", type: "boolean", default: true },
    { key: "auto_approve_max_monthly", label: "REQ-2: auto-approve up to (USD a month, per request)", type: "number", default: 50, min: 0,
      help: "Each request on its own, at the monthly cost the requester enters for all seats; 0 lets only free tools through. Requests above it, without a cost, or for sensitive tools (password managers, AI assistants, file sharing, remote access, CRM, accounting, payments, payroll) wait for finance. A tool approved before is approved again for anyone, whatever the cost." },
    ...PUBLIC_CONFIG,
    { key: "similar_policy", label: "REQ-2: when a similar paid tool exists", type: "select", default: "pending", options: [{ value: "pending", label: "Leave pending for finance" }, { value: "decline", label: "Decline automatically" }] },
  ],
  policies: [{ method: "PATCH", path: "/requests/*", roles: ["admin", "lead"] }, { method: "POST", path: "/requests/public-link", roles: ["admin", "lead"] }],
  sections: [
    { type: "row", sections: [
      { type: "text", title: "Public request form", source: "/requests/public-link", path: "text" },
      { type: "action", title: "Create or replace the secret link", label: "New link", description: "Only used when the setting 'Public request form' is 'Only with the link'. A new link stops the old one.", method: "POST", path: "/requests/public-link", body: { action: "create" }, result: "text", resultPath: "url", roles: ["admin", "lead"] },
      { type: "action", title: "Turn the secret link off", label: "Turn off", method: "POST", path: "/requests/public-link", body: { action: "disable" }, result: "toast", successMessage: "The secret link is off. To close the form itself, use the setting Public request form", variant: "danger", roles: ["admin", "lead"] },
    ] },
    { type: "kpis", source: "/requests/summary", items: [{ key: "total", label: "Requests" }, { key: "pending", label: "Pending", tone: "coral" }, { key: "approved", label: "Approved", tone: "green" }, { key: "declined", label: "Declined", tone: "red" }, { key: "avoided_duplicates", label: "Duplicates avoided" }, { key: "overridden", label: "Changed by finance" }] },
    { type: "table", title: "All requests", source: "/requests", rowKey: "id", filters: [{ param: "status", label: "Status", options: ["pending", "approved", "declined"] }],
      columns: [{ key: "created_at", label: "Asked", format: "date" }, { key: "tool_name", label: "Tool" }, { key: "requester_name", label: "By" }, { key: "team", label: "Team" }, { key: "est_monthly_cost", label: "$/month", format: "currency" }, { key: "check.function", label: "Function" }, { key: "check.already_paid", label: "Already paid" }, { key: "status", label: "Status", badge: { approved: "green", declined: "red", pending: "yellow" } }],
      detail: { title: "{tool_name} for {team}", blocks: [{ path: "", fields: ["tool_name", "url", "requester_name", "requested_by", "team", "seats", "est_monthly_cost", "needed_by", "status", "decision_reason", "decided_by", "decided_at", "via", "email_checked"] }, { title: "Checks", path: "check", fields: ["function", "already_paid", "similar", "earlier_requests", "flags", "ai_verdict", "ai_reason", "checked_by", "catalogue_source"] }, { title: "Reason given", path: "reason", format: "text" }, { title: "History", path: "history" }] },
      rowActions: [
        { label: "Approve", variant: "primary", method: "PATCH", path: "/requests/{id}", body: { status: "approved" }, roles: ["admin", "lead"], when: { field: "status", notIn: ["approved"] }, fields: [{ key: "note", label: "Note to requester", type: "text" }], successMessage: "Approved" },
        { label: "Decline", variant: "danger", method: "PATCH", path: "/requests/{id}", body: { status: "declined" }, roles: ["admin", "lead"], when: { field: "status", notIn: ["declined"] }, fields: [{ key: "note", label: "Reason for the requester", type: "textarea", required: true }], successMessage: "Declined" },
        { label: "Back to pending", method: "PATCH", path: "/requests/{id}", body: { status: "pending" }, roles: ["admin", "lead"], when: { field: "status", notIn: ["pending"] }, successMessage: "Pending" },
        { label: "Re-check", method: "POST", path: "/requests/{id}/recheck", roles: ["admin", "lead"], successMessage: "Re-checked" },
      ] },
    { type: "table", title: "Paid software it checks against", source: "/requests/catalogue", search: true, detail: false, pageSize: 15, columns: [{ key: "vendor", label: "Tool" }, { key: "function", label: "What it does" }, { key: "owner", label: "Owner" }, { key: "status", label: "Status" }, { key: "annual_cost", label: "Per year", format: "currency" }] },
  ],
  register(app) {
    const all = () => getRecords<SoftwareRequest>(TOOL, "request");
    const summaryText = (r: SoftwareRequest) => ({ status: r.status, decision: r.decision_reason, what_it_is: r.check.function, already_paid: r.check.already_paid || "no", similar_paid_tools: r.check.similar.join(", ") || "none", checked_by: r.check.checked_by });

    app.get("/requests", async (c) => {
      const u = c.get("user");
      const s = c.req.query("status");
      let rows = (await all()).sort((a, b) => b.created_at.localeCompare(a.created_at));
      if (c.req.query("mine") || !canDecide(u)) rows = rows.filter((r) => r.requested_by === u.sub);
      return c.json(rows.filter((r) => !s || r.status === s));
    });
    app.get("/requests/summary", async (c) => {
      const rows = await all();
      return c.json({ total: rows.length, pending: rows.filter((r) => r.status === "pending").length, approved: rows.filter((r) => r.status === "approved").length, declined: rows.filter((r) => r.status === "declined").length, avoided_duplicates: rows.filter((r) => r.check.already_paid || r.check.similar.length).length, overridden: rows.filter((r) => r.history.length > 1).length });
    });
    app.get("/requests/catalogue", async (c) => c.json((await getCatalogue()).items.map((i) => ({ ...i, function: i.function ?? saasFunction(i.vendor)?.fn ?? i.category }))));
    const submit = async (b: any, u: ToolUser) => {
      const tool_name = String(b.tool_name ?? "").trim(), url = String(b.url ?? "").trim(), reason = String(b.reason ?? "").trim();
      if (!tool_name || !reason) return { error: "Tool name and reason are required" };
      if (url && !/^https?:\/\/[^\s]+\.[a-z]{2,}/i.test(url)) return { error: "Website must be a full URL, e.g. https://miro.com" };
      const others = await all();
      const draft = { tool_name, url, reason, seats: Math.max(1, Number(b.seats ?? 1)), est_monthly_cost: b.est_monthly_cost === null || b.est_monthly_cost === undefined || b.est_monthly_cost === "" ? null : Number(b.est_monthly_cost) };
      const ev = await evaluate(draft, u, others);
      const now = new Date().toISOString();
      const rec: SoftwareRequest = { id: `SR-${randomUUID().slice(0, 8)}`, created_at: now, ...draft, needed_by: String(b.needed_by ?? ""), requested_by: u.sub, requester_name: u.name, team: u.team, status: ev.verdict, decided_by: ev.verdict === "pending" ? "" : "automatic check", decided_at: ev.verdict === "pending" ? "" : now, decision_reason: ev.reason, check: ev.check, history: [{ at: now, by: "automatic check", status: ev.verdict, note: ev.reason }] };
      if (b.via) (rec as any).via = b.via;
      if (b.email_checked !== undefined) (rec as any).email_checked = Boolean(b.email_checked);
      await putRecord(TOOL, "request", rec.id, rec);
      return { ...rec, summary: summaryText(rec) };
    };
    app.post("/requests", async (c) => {
      const r: any = await submit(await c.req.json().catch(() => ({})), c.get("user"));
      return r.error ? c.json(r, 400) : c.json(r, 201);
    });
    registerPublic(app, submit as any);
    app.post("/requests/:id/justify", async (c) => {
      const u = c.get("user");
      const r = await getRecord<SoftwareRequest>(TOOL, "request", c.req.param("id"));
      if (!r) return c.json({ error: "not found" }, 404);
      if (r.requested_by !== u.sub && !canDecide(u)) return c.json({ error: "only the requester can add a justification" }, 403);
      const { note } = await c.req.json().catch(() => ({ note: "" }));
      r.reason = `${r.reason}\n\nJustification (${new Date().toISOString().slice(0, 10)}): ${note}`;
      r.status = "pending";
      r.history.push({ at: new Date().toISOString(), by: u.sub, status: "pending", note: `Justification: ${note}` });
      return c.json(await putRecord(TOOL, "request", r.id, r));
    });
    app.patch("/requests/:id", async (c) => {
      const u = c.get("user");
      if (!canDecide(u)) return c.json({ error: "Only finance leads and admins decide software requests" }, 403);
      const r = await getRecord<SoftwareRequest>(TOOL, "request", c.req.param("id"));
      if (!r) return c.json({ error: "not found" }, 404);
      const b = await c.req.json().catch(() => ({}));
      if (!["approved", "declined", "pending"].includes(b.status)) return c.json({ error: "status must be approved, declined or pending" }, 400);
      const now = new Date().toISOString();
      r.status = b.status; r.decided_by = u.sub; r.decided_at = now;
      if (b.note) r.decision_reason = String(b.note);
      else if (b.status === "approved") r.decision_reason = `Approved by ${u.name}.`;
      r.history.push({ at: now, by: u.sub, status: b.status, note: String(b.note ?? "") });
      return c.json(await putRecord(TOOL, "request", r.id, r));
    });
    app.post("/requests/:id/recheck", async (c) => {
      const u = c.get("user");
      const r = await getRecord<SoftwareRequest>(TOOL, "request", c.req.param("id"));
      if (!r) return c.json({ error: "not found" }, 404);
      const ev = await evaluate(r, u, (await all()).filter((x) => x.id !== r.id));
      r.check = ev.check;
      r.history.push({ at: new Date().toISOString(), by: `re-check by ${u.sub}`, status: r.status, note: `Check now says ${ev.verdict}: ${ev.reason}` });
      return c.json(await putRecord(TOOL, "request", r.id, r));
    });
  },
};

export const app = createTool({
  id: TOOL, name: "Software Requests", team: "finance", icon: "tag", owner: "{VP Finance}", port: 4270, openToAllTeams: true, hideDataPage: true, plainTitles: true,
  description: "Anyone can request software (also without an account, at /production/request.html). Each request is checked against what we already pay for, similar tools and earlier requests, then approved, declined or left for finance. Onboarding and offboarding, and who has a seat in which tool.",
  summary: { source: "/requests/summary", items: [{ key: "pending", label: "Pending" }, { key: "approved", label: "Approved" }, { key: "avoided_duplicates", label: "Duplicates avoided" }] },
  public: PUBLIC_PATHS,
  processes: withViews([requestPage, { ...reviewPage, ...views.SOFTWARE }, { ...PEOPLE_PROCESS, register: registerPeople as any, ...views.PEOPLE }, { ...SEATS_PROCESS, register: registerSeats as any, ...views.SEATS }], {}),
});
