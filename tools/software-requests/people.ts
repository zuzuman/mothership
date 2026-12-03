// PPL-1 People and access: onboarding and offboarding, with the software each person needs.
//   Directory   everyone in HR (Gusto or employees.csv) plus new hires added here (lib/people.ts); also the list
//               the mothership imports user accounts from (Administration > Users > Import team members).
//   Onboarding  name, role, team, manager, start date and the tools they need: each tool shows what a seat costs a
//               month and who grants access; the team's usual tools are ticked. Saving makes the access plan, the
//               cost, and one email to the manager with every person who grants access, finance and people ops in CC.
//   Offboarding the same in reverse: what to remove, by whom, by when, and the seats freed.
import type { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { companyDomain, emails, isEmail, notify, sendMail, type SendResult } from "../lib/actions/index.js";
import { addDays } from "../lib/clock.js";
import { data } from "../lib/data/hub.js";
import { emailFor, headOf, itAdmin, people, peopleOps, person, saveHire, setContact, teamOf, type Person } from "../lib/people.js";
import { callTool, type ToolEnv, type ToolUser } from "../lib/platform.js";
import { saasFunction } from "../lib/saas.js";
import { getRecord, getRecords, putRecord } from "../lib/store.js";
import { normName } from "../lib/text.js";
import { money } from "../lib/tool.js";
import { inventory } from "./inventory.js";
import { requestChange } from "./seats.js";

const TOOL = "software-requests";
interface Tool { vendor: string; function?: string; annual_cost: number; owner: string; status: string; seats?: number | null; admin?: string; monthly_per_seat?: number | null }
export interface PlanTool { vendor: string; function: string; per_person_month: number | null; basis: string; admin: string; admin_email: string }
export interface AccessPlan {
  id: string; type: "onboarding" | "offboarding"; status: "draft" | "sent" | "done";
  person: { name: string; email: string; title: string; department: string; team: string; manager: string; date: string; location: string };
  software: PlanTool[]; monthly: number; annual: number; reassign_to?: string;
  email: { to: string; cc: string; subject: string; body: string };
  created_by: string; created_at: string; sent_at?: string;
}

const INFRA = /hosting|cloud|monitoring|payments|webinar|error tracking/i;
const DEPARTMENTS = ["Finance", "Sales", "Marketing", "Customer Success", "Support", "Product & Engineering", "People & Operations", "Executive"];

/** Every tool a person could get (the whole software list, not only the bills): what a seat costs a month and who
 *  grants access; the tools of the person's team are ticked. */
export async function softwareOptions(department = "") {
  const team = department ? teamOf(department) : "";
  const est = (b: string) => /estimate/.test(b);
  return (await inventory()).filter((p) => p.status === "active").map((p) => ({
    value: p.name,
    label: `${p.name}: ${p.seat_price === null ? p.seat_price_basis : `${est(p.seat_price_basis) ? "≈" : ""}$${p.seat_price.toLocaleString("en-US")} per person a month${est(p.seat_price_basis) ? " (estimate)" : ""}`} · access: ${p.admin || "IT"}`,
    amount: p.seat_price ?? 0, function: p.function, basis: p.seat_price_basis, admin: p.admin, admin_email: p.admin_email, pricing: p.pricing,
    suggested: Boolean(team) && (p.everyone || p.teams.includes(team)),
  })).sort((a, b) => Number(b.suggested) - Number(a.suggested) || a.value.localeCompare(b.value));
}

function draftEmail(type: AccessPlan["type"], p: AccessPlan["person"], tools: PlanTool[], monthly: number, sender: string, reassign?: string) {
  const day = new Date(`${p.date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  const by = addDays(p.date, type === "onboarding" ? -2 : 0);
  const lines = tools.map((t) => `- ${t.vendor}${t.function ? ` (${t.function})` : ""}: ${t.admin || "IT"}`);
  if (type === "onboarding") return {
    subject: `New starter: ${p.name} joins ${p.department} on ${day}`,
    body: [`Hi all,`, "", `${p.name} joins ${p.department} as ${p.title} on ${day}, reporting to ${p.manager || "their manager"}. Work email: ${p.email}.`, "",
      `Please set up access by ${by} (two days before the start):`, ...lines, "",
      `Software for this role: ${tools.length} tools, about $${Math.round(monthly).toLocaleString("en-US")} a month ($${Math.round(monthly * 12).toLocaleString("en-US")} a year). Finance: add seats where the plan is per seat.`, "",
      `Thanks,`, sender].join("\n"),
  };
  return {
    subject: `Leaver: ${p.name} (${p.department}), last day ${day}`,
    body: [`Hi all,`, "", `${p.name} (${p.title}, ${p.department}) leaves on ${day}.${reassign ? ` Their accounts, files and open work go to ${reassign}.` : ""}`, "",
      `Please remove access at the end of ${by}:`, ...lines, "",
      `Seats freed: about $${Math.round(monthly).toLocaleString("en-US")} a month. Finance: reduce the seats at each tool's next renewal, and stop any card subscriptions in their name.`, "",
      `Thanks,`, sender].join("\n"),
  };
}

async function build(type: AccessPlan["type"], b: any, user: ToolUser, existing?: AccessPlan): Promise<AccessPlan | { error: string }> {
  const all = await people({ includeLeft: true });
  let who: AccessPlan["person"];
  if (type === "onboarding") {
    const name = String(b.name ?? existing?.person.name ?? "").trim();
    const department = String(b.department ?? existing?.person.department ?? "").trim();
    const date = String(b.start_date ?? existing?.person.date ?? "").slice(0, 10);
    if (!name || !department || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "name, team and start date are required" };
    const email = String(b.email ?? existing?.person.email ?? "").trim() || emailFor(name);
    if (!isEmail(email)) return { error: `not an email address: ${email}` };
    who = { name, email, title: String(b.title ?? existing?.person.title ?? ""), department, team: teamOf(department), manager: String(b.manager ?? existing?.person.manager ?? ""), date, location: String(b.location ?? existing?.person.location ?? "") };
  } else {
    const p = existing ? undefined : await person(String(b.person ?? ""), all);
    if (!existing && !p) return { error: `no one called "${b.person}" in the people directory` };
    const date = String(b.last_day ?? existing?.person.date ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "last day is required (YYYY-MM-DD)" };
    who = existing ? { ...existing.person, date } : { name: p!.name, email: p!.email, title: p!.title, department: p!.department, team: p!.team, manager: p!.manager, date, location: p!.location };
  }
  const options = await softwareOptions(who.department);
  const picked = Array.isArray(b.software) && b.software.length ? new Set(b.software.map(String)) : existing && !b.software ? new Set(existing.software.map((s) => s.vendor)) : new Set(options.filter((o) => o.suggested).map((o) => o.value));
  const software: PlanTool[] = options.filter((o) => picked.has(o.value)).map((o) => ({ vendor: o.value, function: o.function, per_person_month: o.amount || null, basis: o.basis, admin: o.admin, admin_email: o.admin_email }));
  const monthly = money(software.reduce((s, t) => s + (t.per_person_month ?? 0), 0));
  const finance = await headOf("finance", all), ops = await peopleOps(all), manager = who.manager ? await person(who.manager, all) : undefined;
  const reassign = String(b.reassign_to ?? existing?.reassign_to ?? (type === "offboarding" ? who.manager : "") ?? "");
  const mail = draftEmail(type, who, software, monthly, user.name || "People & Operations", reassign);
  const cc = [...new Set([...software.map((t) => t.admin_email), finance?.email, ops?.email].filter((e): e is string => Boolean(e) && e !== manager?.email))];
  return {
    id: existing?.id ?? `${type === "onboarding" ? "ON" : "OFF"}-${normName(who.name).replace(/\s+/g, "-")}-${randomUUID().slice(0, 4)}`, type, status: existing?.status ?? "draft", person: who, software, monthly, annual: money(monthly * 12), reassign_to: reassign,
    email: { to: manager ? `${manager.name} <${manager.email}>` : "", cc: cc.join(", "), ...mail }, created_by: existing?.created_by ?? user.sub, created_at: existing?.created_at ?? new Date().toISOString(),
  };
}

/** Send the plan's email (manager in To, everyone who grants or removes access, finance and people ops in CC) and tell each admin on Slack. */
export async function sendPlan(id: string, draft: { to?: string; cc?: string; subject?: string; body?: string }, by: string): Promise<SendResult[]> {
  const plan = await getRecord<AccessPlan>(TOOL, "plan", id);
  if (!plan) throw new Error("plan not found");
  const to = String(draft.to ?? plan.email.to), cc = String(draft.cc ?? plan.email.cc);
  const out = [await sendMail({ to: to || cc.split(",")[0], cc: to ? cc : emails(cc).slice(1), subject: String(draft.subject || plan.email.subject), body: String(draft.body || plan.email.body) }, { process: "PPL-1", ref: plan.id, by, mode: "approved" })];
  if (out[0].status === "failed") return out;
  const byAdmin = new Map<string, PlanTool[]>();
  for (const t of plan.software) if (t.admin_email) (byAdmin.get(t.admin_email) ?? byAdmin.set(t.admin_email, []).get(t.admin_email)!).push(t);
  for (const [email, tools] of byAdmin) {
    const r = await notify({ process: "PPL-1", title: plan.type === "onboarding" ? `Set up access for ${plan.person.name} by ${addDays(plan.person.date, -2)}` : `Remove access for ${plan.person.name} on ${plan.person.date}`, text: tools.map((t) => t.vendor).join(", "), to: [{ name: tools[0].admin, email }], once: `ppl1:${plan.id}:${email}`, ref: plan.id });
    out.push(...r);
  }
  // The plan is the approval: each tool becomes a seat change (the app does Zendesk and HubSpot; the admins already have the email).
  for (const t of plan.software) await requestChange({ action: plan.type === "onboarding" ? "add" : "remove", product: t.vendor, person: plan.type === "onboarding" ? plan.person.email : plan.person.name, reason: `${plan.type === "onboarding" ? "New starter" : "Leaver"} (${plan.id})`, plan_id: plan.id }, by, true).catch(() => null);
  plan.status = "sent"; plan.sent_at = new Date().toISOString();
  plan.email = { to, cc, subject: String(draft.subject || plan.email.subject), body: String(draft.body || plan.email.body) };
  await putRecord(TOOL, "plan", plan.id, plan);
  return out;
}

export function registerPeople(app: Hono<ToolEnv>) {
  app.get("/people/directory", async (c) => c.json(await people({ includeLeft: c.req.query("all") === "1" })));
  app.get("/people/departments", (c) => c.json(DEPARTMENTS));
  app.get("/people/managers", async (c) => c.json((await people()).filter((p) => p.status === "active").map((p) => ({ value: p.name, label: `${p.name} (${p.title})` }))));
  app.get("/people/software-options", async (c) => c.json(await softwareOptions(c.req.query("department") ?? "")));
  app.get("/people/plans", async (c) => { const t = c.req.query("type"), s = c.req.query("status"); return c.json((await getRecords<AccessPlan>(TOOL, "plan")).filter((p) => (!t || p.type === t) && (!s || p.status === s)).sort((a, b) => b.created_at.localeCompare(a.created_at)).map((p) => ({ ...p, name: p.person.name, department: p.person.department, date: p.person.date, tools: p.software.length, software_names: p.software.map((t) => t.vendor) }))); });
  app.post("/people/onboard", async (c) => {
    const u = c.get("user"), b = await c.req.json().catch(() => ({}));
    const plan = await build("onboarding", b, u);
    if ("error" in plan) return c.json(plan, 400);
    await saveHire({ id: plan.id, name: plan.person.name, title: plan.person.title, department: plan.person.department, manager: plan.person.manager, start_date: plan.person.date, email: plan.person.email, location: plan.person.location, created_by: u.sub, created_at: plan.created_at });
    await putRecord(TOOL, "plan", plan.id, plan);
    return c.json(plan, 201);
  });
  app.post("/people/offboard", async (c) => {
    const u = c.get("user"), b = await c.req.json().catch(() => ({}));
    const plan = await build("offboarding", b, u);
    if ("error" in plan) return c.json(plan, 400);
    await putRecord(TOOL, "plan", plan.id, plan);
    return c.json(plan, 201);
  });
  app.patch("/people/plans/:id", async (c) => {
    const u = c.get("user"), b = await c.req.json().catch(() => ({}));
    const cur = await getRecord<AccessPlan>(TOOL, "plan", c.req.param("id"));
    if (!cur) return c.json({ error: "not found" }, 404);
    const plan = await build(cur.type, b, u, cur);
    if ("error" in plan) return c.json(plan, 400);
    return c.json(await putRecord(TOOL, "plan", plan.id, plan));
  });
  app.post("/people/plans/:id/done", async (c) => {
    const p = await getRecord<AccessPlan>(TOOL, "plan", c.req.param("id"));
    if (!p) return c.json({ error: "not found" }, 404);
    p.status = "done";
    return c.json(await putRecord(TOOL, "plan", p.id, p));
  });
  // Mobile numbers (urgent texts) and work emails HR does not hold.
  app.patch("/people/:id/contact", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    if (b.email && !isEmail(String(b.email))) return c.json({ error: "not an email address" }, 400);
    return c.json(await setContact(c.req.param("id"), { email: b.email, phone: b.phone }, c.get("user").sub));
  });
}

export const PEOPLE_PROCESS = {
  id: "PPL-1", title: "People and access", roles: ["admin", "lead"],
  description: "Onboard and offboard people: the tools each person needs with what a seat costs and who grants access, and one email to everyone involved.",
  policies: [{ method: "POST", path: "/people/*", roles: ["admin", "lead"] }, { method: "PATCH", path: "/people/*", roles: ["admin", "lead"] }],
  exports: ["/people/directory"],
  sections: [
    { type: "row", sections: [
      { type: "action", title: "Onboard a new person", label: "Make the access plan", method: "POST", path: "/people/onboard", result: "toast", successMessage: "{person.name}: {software.length} tools, about ${monthly} a month. The email is on Today to approve.", refresh: "all",
        description: "Tick the tools they need: the team's usual tools are ticked when none are. The email to the manager copies everyone who grants access, finance and people ops.",
        fields: [
          { key: "name", label: "Full name", type: "text", required: true },
          { key: "title", label: "Job title", type: "text", required: true },
          { key: "department", label: "Team", type: "select", required: true, optionsSource: "/people/departments" },
          { key: "manager", label: "Manager", type: "select", optionsSource: "/people/managers" },
          { key: "start_date", label: "Start date", type: "date", required: true },
          { key: "email", label: "Work email (empty: first.last@" + companyDomain() + ")", type: "email" },
          { key: "software", label: "Software they need (cost per person a month · who grants access)", type: "multiselect", optionsSource: "/people/software-options", sum: { label: "Software per month", format: "currency" }, full: true },
        ] },
      { type: "action", title: "Offboard someone", label: "Make the removal plan", method: "POST", path: "/people/offboard", result: "toast", successMessage: "{person.name}: {software.length} tools to remove, about ${monthly} a month freed. The email is on Today to approve.", refresh: "all",
        fields: [
          { key: "person", label: "Who is leaving", type: "select", required: true, optionsSource: "/people/managers" },
          { key: "last_day", label: "Last day", type: "date", required: true },
          { key: "reassign_to", label: "Hand their work to", type: "select", optionsSource: "/people/managers" },
          { key: "software", label: "Tools to remove (empty: the team's usual tools)", type: "multiselect", optionsSource: "/people/software-options", sum: { label: "Freed per month", format: "currency" }, full: true },
        ] },
    ] },
    { type: "table", title: "Access plans", source: "/people/plans", rowKey: "id", filters: [{ param: "type", label: "Type", options: ["onboarding", "offboarding"] }, { param: "status", label: "Status", options: ["draft", "sent", "done"] }],
      columns: [{ key: "type", label: "Type", badge: { onboarding: "green", offboarding: "yellow" } }, { key: "name", label: "Person" }, { key: "department", label: "Team" }, { key: "date", label: "Date", format: "date" }, { key: "tools", label: "Tools", format: "number" }, { key: "monthly", label: "Per month", format: "currency" }, { key: "status", label: "Status", badge: { draft: "yellow", sent: "blue", done: "green" } }],
      detail: { title: "{name}", blocks: [{ path: "person", fields: ["name", "email", "title", "department", "manager", "date"] }, { title: "Software", path: "software", format: "json" }, { title: "Email", path: "email", fields: ["to", "cc", "subject", "body"] }] },
      rowActions: [
        { label: "Change the tools", method: "PATCH", path: "/people/plans/{id}", when: { field: "status", in: ["draft"] }, fields: [{ key: "software", label: "Software", type: "multiselect", optionsSource: "/people/software-options", from: "software_names", sum: { label: "Per month", format: "currency" } }], successMessage: "Updated", refresh: "all" },
        { label: "Access is done", method: "POST", path: "/people/plans/{id}/done", when: { field: "status", in: ["sent"] }, successMessage: "Done", refresh: "all" },
      ] },
    { type: "table", title: "Everyone (from HR, plus new starters)", source: "/people/directory", rowKey: "id", pageSize: 20,
      columns: [{ key: "name", label: "Name" }, { key: "title", label: "Title", truncate: true }, { key: "department", label: "Team" }, { key: "manager", label: "Manager" }, { key: "email", label: "Email" }, { key: "phone", label: "Mobile" }, { key: "status", label: "Status", badge: { active: "green", starting: "blue", left: "" } }],
      rowActions: [{ label: "Contact details", method: "PATCH", path: "/people/{id}/contact", fields: [{ key: "email", label: "Work email", type: "email", from: "email" }, { key: "phone", label: "Mobile (urgent texts)", type: "text", from: "phone" }], successMessage: "Saved", refresh: "all" }] },
  ],
};
export { data };
