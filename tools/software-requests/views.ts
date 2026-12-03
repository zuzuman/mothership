// Software requests on the shared views: pending requests land on Finance's Today.
import type { ViewsOf } from "../lib/tool.js";
import { cfg } from "../lib/platform.js";
import { plural, usd } from "../lib/views/format.js";
import { daysBetween, now, num, visuals, when } from "../lib/views/visual.js";
import { act, fact, seen, type WorkDef } from "../lib/views/work.js";
import { sendPlan } from "./people.js";

const requests: WorkDef = {
  process: "REQ-2",
  kind: { kind: "software-request", label: "Software request", plural: "Software requests", team: "finance", icon: "cart", help: "Requests the automatic check could not decide: similar tools, cost above the limit, or sensitive categories." },
  source: "/requests",
  include: (r) => r.status === "pending",
  key: (r) => r.id,
  map: (r) => ({
    title: `${r.requester_name} wants ${r.tool_name}`, summary: `${r.team} · ${r.seats} seats · ${r.est_monthly_cost ? `${usd(r.est_monthly_cost)}/month` : "cost unknown"}`,
    priority: r.needed_by ? "high" : "normal", due: r.needed_by || "", amount: r.est_monthly_cost ? r.est_monthly_cost * 12 : null, tags: [r.team, r.check?.function].filter(Boolean),
    reasons: [...(r.check?.flags ?? []), r.check?.similar?.length ? `Similar to what we pay for: ${r.check.similar.join(", ")}` : "", r.check?.ai_reason ? `Check: ${r.check.ai_reason}` : ""].filter(Boolean),
    quote: r.reason, quoteLabel: "Why they want it",
    // Cost against the auto-approve limit (Von Restorff), and what we already pay for that does the job.
    visual: visuals(
      r.est_monthly_cost ? { type: "meter", title: "Cost a month", value: num(r.est_monthly_cost), max: Math.max(num(r.est_monthly_cost), num(cfg("auto_approve_max_monthly"), 50)) * 1.2, format: "currency",
        label: usd(r.est_monthly_cost), caption: `a month · ${usd(num(r.est_monthly_cost) * 12)} a year`, tone: num(r.est_monthly_cost) > num(cfg("auto_approve_max_monthly"), 50) ? "yellow" : "primary",
        mark: { value: num(cfg("auto_approve_max_monthly"), 50), label: `${usd(num(cfg("auto_approve_max_monthly"), 50))}: approved by itself` } } : null,
      { type: "checks", title: "The check", items: [
        ...((r.check?.flags ?? []) as string[]).slice(0, 6).map((f) => ({ label: f, state: "bad" as const })),
        ...((r.check?.similar ?? []) as string[]).slice(0, 4).map((v) => ({ label: `We pay for ${v}`, state: "bad" as const })),
        ...((r.check?.flags ?? []).length || (r.check?.similar ?? []).length ? [] : [{ label: "Nothing flagged", state: "ok" as const }])] }),
    facts: [fact("Tool", r.tool_name), fact("Website", r.url), fact("Seats", r.seats, "number"), seen(fact("Monthly cost", r.est_monthly_cost, "currency")), fact("Needed by", r.needed_by || "not given", "date"), fact("Requested by", `${r.requester_name} (${r.team})`)],
    actions: [act.approve("Approve purchase"), act.reject("Decline")],
  }),
  onDecide: async (r, d, call) => { await call(`/requests/${encodeURIComponent(r.id)}`, { method: "PATCH", body: { status: d.status === "approved" ? "approved" : "declined", note: d.note } }); },
};

// PPL-1: onboarding and offboarding plans waiting to be sent.
const plans: WorkDef = {
  process: "PPL-1",
  kind: { kind: "access-plan", label: "Access plan to send", plural: "Access plans to send", team: "finance", icon: "users",
    help: "New starters and leavers: one email to the manager, copying everyone who grants or removes access, finance and people ops." },
  source: "/people/plans?status=draft",
  key: (r) => r.id,
  map: (r) => ({
    title: `${r.type === "onboarding" ? "New starter" : "Leaver"}: ${r.person.name}`,
    summary: `${r.person.title ? `${r.person.title}, ` : ""}${r.person.department} · ${r.type === "onboarding" ? "starts" : "last day"} ${r.person.date} · ${r.software.length} tools · ${usd(r.monthly)} a month`,
    priority: r.person.date <= new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10) ? "high" : "normal", due: r.person.date, amount: r.annual, tags: [r.type, r.person.department],
    reasons: r.software.map((t: any) => `${t.vendor}: ${t.per_person_month ? `${usd(t.per_person_month)} a month` : "no per-person cost"} · ${r.type === "onboarding" ? "set up by" : "removed by"} ${t.admin || "IT"}`),
    draft: { to: r.email.to, subject: r.email.subject, body: r.email.body, by: "rules (template)" },
    // The tools as one list with cost a month and who grants or removes each (Mental Model: one row per admin's task).
    visual: visuals((r.software ?? []).length ? { type: "bars", title: `${r.type === "onboarding" ? "Set up" : "Remove"}: ${plural(r.software.length, "tool")}`, sub: `${usd(r.monthly)} a month`, format: "currency",
      rows: (r.software as any[]).slice(0, 40).map((t) => ({ label: t.vendor, value: num(t.per_person_month), note: t.admin || "IT" })) } : null),
    facts: [fact("Person", r.person.name), fact("Email", r.person.email), fact("Manager", r.person.manager || "not given"), fact("Date", r.person.date, "date"), seen(fact("Per month", r.monthly, "currency")), fact("Per year", r.annual, "currency"), fact("CC", r.email.cc)],
    actions: [act.send("Send to everyone", "Emails the manager with everyone who grants access, finance and people ops in CC, and tells each of them on Slack."), act.hold("Not yet"), act.reject("Cancel")],
  }),
  deliver: (r, d, ctx) => sendPlan(r.id, { ...d, cc: r.email.cc }, ctx.user.sub),
};

// PPL-2: seat changes to approve, admins' tasks, and seats that cost money for nothing.
const seatChanges: WorkDef = {
  process: "PPL-2",
  kind: { kind: "seat-change", label: "Seat change to approve", plural: "Seat changes to approve", team: "finance", icon: "users", help: "Someone asked to add or remove a person's seat in a tool. Approving it changes Zendesk and HubSpot directly; for other tools their admin gets the task." },
  source: "/seats/changes?status=to approve",
  key: (r) => r.id,
  map: (r) => ({
    title: `${r.action === "add" ? "Give" : "Remove"} ${r.name} ${r.action === "add" ? "a" : "their"} ${r.product} seat`, summary: `${r.reason || "no reason given"} · asked by ${r.requested_by}`,
    priority: "normal", due: String(r.requested_at).slice(0, 10), owner: r.admin, tags: [r.product, r.action],
    reasons: [r.how === "admin" ? `${r.admin || "The tool's admin"} does it in ${r.product} and marks it done` : `The app ${r.action === "add" ? "adds" : "removes"} it in ${r.product} (${r.how.toUpperCase()}_WRITE=on; a file until then)`],
    facts: [fact("Person", `${r.name} <${r.email}>`), fact("Tool", r.product), fact("Level", r.level || "default"), fact("Asked by", r.requested_by)],
    actions: [act.approve("Approve"), { ...act.reject("Decline"), needsNote: false }],
  }),
  onDecide: async (r, d, call) => { await call(`/seats/changes/${encodeURIComponent(r.id)}/${d.status === "approved" ? "approve" : "decline"}`, { method: "POST", body: {} }); },
};
const seatTasks: WorkDef = {
  process: "PPL-2",
  kind: { kind: "seat-task", label: "Seat to set up or remove", plural: "Seats to set up or remove", team: "operations", icon: "users", help: "Approved seat changes in tools the app cannot change itself: do it in the tool, then mark it done." },
  source: "/seats/changes?status=with admin",
  key: (r) => `task:${r.id}`,
  map: (r) => ({
    title: `${r.action === "add" ? "Set up" : "Remove"} ${r.name} in ${r.product}`, summary: `${r.email}${r.level ? ` · ${r.level}` : ""} · approved by ${r.decided_by || "the access plan"}`,
    priority: r.action === "remove" ? "high" : "normal", due: String(r.requested_at).slice(0, 10), owner: r.admin, tags: [r.product],
    reasons: [r.reason || "Approved seat change"],
    facts: [fact("Person", `${r.name} <${r.email}>`), fact("Tool", r.product), fact("Admin", r.admin)],
    actions: [act.done(`Done in ${r.product}`), { ...act.reject("Could not do it"), needsNote: true }],
  }),
  onDecide: async (r, d, call) => { await call(`/seats/changes/${encodeURIComponent(r.id)}/done`, { method: "POST", body: { done: d.status === "done", note: d.note } }); },
};
function seatClock(r: any) {
  const left = /left on (\d{4}-\d{2}-\d{2})/.exec(r.detail ?? "")?.[1];
  if (!left) return null;
  const months = Math.max(0, Math.round(daysBetween(now().slice(0, 10) || left, left) / 30.4));
  return { type: "timeline" as const, title: "Since they left", events: [
    { label: "Last day", at: when(left), detail: "", state: "done" as const },
    { label: "Seats still on, as far as we know", at: r.cost_month ? `${usd(r.cost_month)} a month` : "", detail: `${plural(months, "month")} since`, state: "late" as const },
    { label: "Removed", at: "when you approve", detail: "", state: "next" as const }] };
}

const seatProblems: WorkDef = {
  process: "PPL-2",
  kind: { kind: "seat-problem", label: "Seat to check", plural: "Seats to check", team: "finance", icon: "users", help: "Seats of people who left, seats HR cannot place, seats nobody used for 60 days, and leavers with no offboarding record." },
  source: "/seats/issues",
  key: (r) => r.key,
  map: (r) => ({
    title: `${r.person}: ${r.kind}`, summary: `${r.product}${r.cost_month ? ` · ${usd(r.cost_month)} a month` : ""}`,
    priority: /left/.test(r.kind) ? "high" : "normal", amount: r.cost_month ? r.cost_month * 12 : null, tags: [r.kind],
    reasons: [r.detail],
    // A leaver's last day against the seats still on, and the tools as chips.
    visual: visuals(seatClock(r),
      { type: "checks", title: `${plural(String(r.product).split(", ").filter(Boolean).length, "tool")}`, items: String(r.product).split(", ").filter(Boolean).slice(0, 12).map((p) => ({ label: p, state: "info" as const })) }),
    facts: [fact("Person", r.email ? `${r.person} <${r.email}>` : r.person), seen(fact("Tools", r.product)), seen(fact("Per month", r.cost_month, "currency"))],
    actions: r.kind === "left, no offboarding record"
      ? [act.approve("Remove their seats", "Asks to remove each of these seats: the app does Zendesk and HubSpot, the admins the rest.", { id: "remove" }), act.done("Already removed"), { ...act.reject("Not right"), needsNote: true }]
      : [act.approve("Remove the seat", "", { id: "remove" }), act.done("Keep it"), { ...act.reject("Not right"), needsNote: true }],
  }),
  onDecide: async (r, d, call) => {
    if (d.action !== "remove") return;
    for (const product of String(r.product).split(", ").filter(Boolean)) {
      const ch = await call<any>("/seats/changes", { method: "POST", body: { action: "remove", product, person: r.person_id || r.email || r.person, reason: `${r.kind}: ${r.detail}` } });
      if (ch?.id) await call(`/seats/changes/${encodeURIComponent(ch.id)}/approve`, { method: "POST", body: {} });
    }
  },
};

export const views: ViewsOf = { "SOFTWARE": { work: [requests] }, "PEOPLE": { work: [plans] }, "SEATS": { work: [seatChanges, seatTasks, seatProblems] } };
