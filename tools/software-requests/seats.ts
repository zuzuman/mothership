// Software per person: who has a seat in which tool, what it costs, and changing it.
//   Known     seats synced from the tool itself (Zendesk agents, HubSpot users: every 6 hours once connected), set by a
//             person here, or created when an access plan went out
//   Assumed   the rest of each person's team tools (from the software list), marked "assumed" until a sync or a
//             person confirms or removes them
//   Problems  a seat held by someone who left; a seat for someone HR does not know; a seat nobody used for 60 days;
//             people who left with no offboarding record
//   Changes   adding or removing a seat is approved once. Zendesk and HubSpot are changed by the app (ZENDESK_WRITE,
//             HUBSPOT_WRITE; a file until then); for every other tool its admin gets the task and marks it done.
import type { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { hubspotWrite, notify, zendeskWrite, type SendResult } from "../lib/actions/index.js";
import { api, env } from "../lib/actions/http.js";
import { registerSystem } from "../lib/actions/registry.js";
import { hubspot, zendesk } from "../lib/data/connectors.js";
import { data } from "../lib/data/hub.js";
import { people, person, type Person } from "../lib/people.js";
import type { ToolEnv } from "../lib/platform.js";
import { every } from "../lib/schedule.js";
import { getRecord, getRecords, putRecord } from "../lib/store.js";
import { normName } from "../lib/text.js";
import { money } from "../lib/tool.js";
import { inventory, setOverride, teamTools, type Product } from "./inventory.js";

const TOOL = "software-requests";
export interface Seat { id: string; product: string; person_id: string; name: string; email: string; team: string; level: string; status: "active" | "removed"; source: string; since: string; until?: string; external_id?: string; last_login?: string; updated_at: string }
export interface SeatChange {
  id: string; action: "add" | "remove"; product: string; person_id: string; name: string; email: string; level: string; reason: string;
  status: "to approve" | "with admin" | "done" | "failed" | "declined"; how: "zendesk" | "hubspot" | "admin"; admin: string; admin_email: string;
  requested_by: string; requested_at: string; decided_by?: string; done_at?: string; result?: string; plan_id?: string;
}
export interface Row extends Omit<Seat, "updated_at"> { assumed: boolean; seat_price: number | null; person_status: string }

const seatId = (product: string, who: string) => `${normName(product)}|${who.toLowerCase()}`;
const now = () => new Date().toISOString();

/** Every seat: the known ones, plus each current person's other team tools as assumed seats. */
export async function seatRows(inv?: Product[], all?: Person[]): Promise<Row[]> {
  const products = inv ?? (await inventory());
  const everyone = all ?? (await people({ includeLeft: true }));
  const known = await getRecords<Seat>(TOOL, "seat");
  const synced = new Set((await getRecords<{ product: string }>(TOOL, "seat-sync")).map((s) => normName(s.product)));
  const price = (name: string) => products.find((p) => p.key === normName(name))?.seat_price ?? null;
  const statusOf = new Map(everyone.map((p) => [p.id, p.status]));
  const rows: Row[] = known.map((s) => ({ ...s, assumed: false, seat_price: s.status === "active" ? price(s.product) : null, person_status: s.person_id ? statusOf.get(s.person_id) ?? "unknown" : "not in HR" }));
  const have = new Set(known.map((s) => s.id));
  for (const p of everyone.filter((x) => x.status !== "left")) {
    for (const t of teamTools(products, p)) {
      const id = seatId(t.name, p.id);
      if (have.has(id) || synced.has(t.key)) continue; // a sync or a person already said who has it
      rows.push({ id, product: t.name, person_id: p.id, name: p.name, email: p.email, team: p.team, level: "", status: "active", source: `assumed: ${t.everyone ? "everyone" : p.department} uses it`, since: p.start_date, assumed: true, seat_price: t.seat_price, person_status: p.status });
    }
  }
  return rows;
}

export async function byPerson() {
  const inv = await inventory(), all = await people({ includeLeft: true });
  const rows = (await seatRows(inv, all)).filter((r) => r.status === "active");
  const plans = await getRecords<{ type: string; person: { name: string } }>(TOOL, "plan");
  return all.map((p) => {
    const mine = rows.filter((r) => r.person_id === p.id);
    const offboarded = plans.some((x) => x.type === "offboarding" && x.person.name === p.name);
    return { id: p.id, name: p.name, email: p.email, title: p.title, department: p.department, team: p.team, status: p.status, end_date: p.end_date,
      tools: mine.length, known: mine.filter((r) => !r.assumed).length, assumed: mine.filter((r) => r.assumed).length, monthly: money(mine.reduce((s, r) => s + (r.seat_price ?? 0), 0)),
      tool_names: mine.map((r) => `${r.product}${r.assumed ? " (assumed)" : ""}${r.level ? ` [${r.level}]` : ""}`).sort(), offboarded,
      seats: mine.map((r) => ({ tool: r.product, level: r.level, source: r.source, cost_month: r.seat_price, last_login: r.last_login ?? "" })) };
  }).filter((p) => p.status !== "left" || p.known).sort((a, b) => a.department.localeCompare(b.department) || a.name.localeCompare(b.name));
}

export async function byProduct() {
  const inv = await inventory(), all = await people({ includeLeft: true });
  const rows = (await seatRows(inv, all)).filter((r) => r.status === "active");
  const syncs = new Map((await getRecords<{ product: string; at: string; count: number }>(TOOL, "seat-sync")).map((s) => [normName(s.product), s]));
  const cutoff = new Date(Date.now() - 60 * 864e5).toISOString();
  return inv.map((p) => {
    const mine = rows.filter((r) => normName(r.product) === p.key);
    const leavers = mine.filter((r) => r.person_status === "left"), outsiders = mine.filter((r) => r.person_status === "not in HR"), idle = mine.filter((r) => r.last_login && r.last_login < cutoff);
    const seats = mine.length, sync = syncs.get(p.key);
    return { key: p.key, name: p.name, function: p.function, status: p.status, pricing: p.pricing, seat_price: p.seat_price, seat_price_basis: p.seat_price_basis, paid_seats: p.paid_seats, seats, known: mine.filter((r) => !r.assumed).length, assumed: mine.filter((r) => r.assumed).length,
      monthly: p.pricing === "per seat" && p.seat_price !== null ? money(p.seat_price * seats) : money(p.annual_cost / 12), annual_cost: p.annual_cost,
      unused_paid: p.paid_seats ? Math.max(0, p.paid_seats - seats) : null, leavers: leavers.map((r) => r.name), not_in_hr: outsiders.map((r) => r.email || r.name), idle_60d: idle.map((r) => r.name),
      teams: p.everyone ? "everyone" : p.teams.join(", "), admin: p.admin, provisioning: p.provisioning === "manual" ? `${p.admin || "IT"} by hand` : `the app (${p.provisioning})`,
      synced: sync ? `${sync.count} seats on ${sync.at.slice(0, 16).replace("T", " ")}` : p.provisioning === "manual" ? "no sync: tell the app who has it" : "not connected yet", sources: p.sources.join("; "),
      holders: mine.map((r) => `${r.name}${r.assumed ? " (assumed)" : ""}${r.level ? ` [${r.level}]` : ""}`).sort() };
  });
}

// ---------- reading seats from the tools themselves ----------
async function zendeskAgents() {
  const out: { email: string; name: string; level: string; id: string; last_login: string; active: boolean }[] = [];
  let url = `${zendesk.base()}/api/v2/users.json?role%5B%5D=agent&role%5B%5D=admin&page%5Bsize%5D=100`;
  for (let i = 0; url && i < 50; i++) {
    const r = await api("GET", url, { headers: zendesk.auth() });
    for (const u of r.users ?? []) out.push({ email: String(u.email ?? "").toLowerCase(), name: String(u.name ?? ""), level: String(u.role === "admin" ? "admin" : u.role_type === 1 || u.role_type === 2 ? "light agent" : "agent"), id: String(u.id), last_login: String(u.last_login_at ?? ""), active: !u.suspended && u.active !== false });
    url = r.meta?.has_more ? String(r.links?.next ?? "") : "";
  }
  return out;
}
async function hubspotUsers() {
  const out: { email: string; name: string; level: string; id: string; last_login: string; active: boolean }[] = [];
  let after = "";
  for (let i = 0; i < 50; i++) {
    const r = await api("GET", `https://api.hubapi.com/settings/v3/users/?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`, { headers: { Authorization: `Bearer ${env("HUBSPOT_TOKEN")}` } });
    for (const u of r.results ?? []) out.push({ email: String(u.email ?? "").toLowerCase(), name: [u.firstName, u.lastName].filter(Boolean).join(" ") || String(u.email ?? ""), level: u.superAdmin ? "super admin" : (u.roleIds ?? []).length ? "user (role)" : "user", id: String(u.id), last_login: "", active: true });
    after = String(r.paging?.next?.after ?? "");
    if (!after) break;
  }
  return out;
}
export const SYNC: Record<string, { product: string; ready: () => boolean; read: () => ReturnType<typeof zendeskAgents> }> = {
  zendesk: { product: "Zendesk", ready: () => zendesk.configured(), read: zendeskAgents },
  hubspot: { product: "HubSpot", ready: () => hubspot.configured(), read: hubspotUsers },
};
registerSystem({ name: "Seats: Zendesk agents", configured: () => zendesk.configured(), needs: "ZENDESK_* (an admin's API token). Adding and removing agents also needs ZENDESK_WRITE=on." });
registerSystem({ name: "Seats: HubSpot users", configured: () => hubspot.configured(), needs: "HUBSPOT_TOKEN with settings.users.read (and settings.users.write with HUBSPOT_WRITE=on to add and remove users)." });

/** Who really has a seat, from the tool: matched to people by email, then name; the rest are "not in HR". */
export async function syncSeats(system: keyof typeof SYNC, list?: Awaited<ReturnType<typeof zendeskAgents>>) {
  const s = SYNC[system];
  if (!list && !s.ready()) return { error: `${s.product} is not connected` };
  const accounts = list ?? (await s.read());
  const all = await people({ includeLeft: true });
  const known = (await getRecords<Seat>(TOOL, "seat")).filter((x) => normName(x.product) === normName(s.product));
  const seen = new Set<string>();
  let matched = 0, outsiders = 0;
  for (const a of accounts.filter((x) => x.active)) {
    const p = all.find((x) => x.email.toLowerCase() === a.email) ?? (await person(a.name, all));
    const id = seatId(s.product, p?.id ?? a.email);
    seen.add(id);
    if (p) matched++; else outsiders++;
    const prev = known.find((x) => x.id === id);
    await putRecord(TOOL, "seat", id, { id, product: s.product, person_id: p?.id ?? "", name: p?.name ?? a.name, email: a.email || p?.email || "", team: p?.team ?? "", level: a.level, status: "active", source: `synced from ${s.product}`, since: prev?.since ?? now(), external_id: a.id, last_login: a.last_login, updated_at: now() } satisfies Seat);
  }
  let removed = 0;
  for (const k of known.filter((x) => x.status === "active" && !seen.has(x.id) && /^synced/.test(x.source))) { await putRecord(TOOL, "seat", k.id, { ...k, status: "removed", until: now(), updated_at: now() }); removed++; }
  const rec = { product: s.product, at: now(), count: seen.size, matched, not_in_hr: outsiders, removed };
  await putRecord(TOOL, "seat-sync", normName(s.product), rec);
  return rec;
}

// ---------- changes ----------
export async function requestChange(b: { action: string; product: string; person: string; level?: string; reason?: string; plan_id?: string }, by: string, approved = false): Promise<SeatChange | { error: string }> {
  const inv = await inventory();
  const prod = inv.find((p) => p.key === normName(b.product) || p.name.toLowerCase() === String(b.product).toLowerCase());
  if (!prod) return { error: `"${b.product}" is not on the software list` };
  const all = await people({ includeLeft: true });
  const found = await person(String(b.person ?? ""), all) ?? all.find((p) => p.id === b.person);
  // A seat for someone HR does not know (a contractor, a shared login) can still be removed, by its email.
  const who = found ?? (b.action === "remove" && /@/.test(String(b.person)) ? { id: String(b.person).toLowerCase(), name: String(b.person), email: String(b.person).toLowerCase() } : undefined);
  if (!who) return { error: `nobody called "${b.person}" in the people directory` };
  if (b.action !== "add" && b.action !== "remove") return { error: "action: add or remove" };
  const how = prod.provisioning === "manual" ? "admin" : prod.provisioning;
  const ch: SeatChange = { id: `SC-${randomUUID().slice(0, 8)}`, action: b.action, product: prod.name, person_id: who.id, name: who.name, email: who.email, level: String(b.level ?? ""), reason: String(b.reason ?? ""),
    status: "to approve", how, admin: prod.admin, admin_email: prod.admin_email, requested_by: by, requested_at: now(), plan_id: b.plan_id };
  await putRecord(TOOL, "seat-change", ch.id, ch);
  return approved ? applyChange(ch.id, by, { quiet: Boolean(b.plan_id) }) : ch;
}

/** Approved: Zendesk and HubSpot are changed by the app; any other tool's admin gets the task (Slack or email). */
export async function applyChange(id: string, by: string, opts: { quiet?: boolean } = {}): Promise<SeatChange> {
  const ch = await getRecord<SeatChange>(TOOL, "seat-change", id);
  if (!ch) throw new Error("change not found");
  const meta = { process: "PPL-2", ref: ch.id, by, mode: "approved" as const };
  let r: SendResult | null = null;
  if (ch.how === "zendesk") r = await zendeskWrite.setRole({ email: ch.email, name: ch.name, role: ch.action === "add" ? "agent" : "end-user" }, meta);
  if (ch.how === "hubspot") { const [first, ...rest] = ch.name.split(" "); r = ch.action === "add" ? await hubspotWrite.addUser({ email: ch.email, firstName: first, lastName: rest.join(" ") }, meta) : await hubspotWrite.removeUser(ch.email, meta); }
  if (r) {
    const ok = r.status !== "failed";
    const next: SeatChange = { ...ch, status: ok ? "done" : "failed", decided_by: by, done_at: now(), result: ok ? (r.status === "dry-run" ? `written to the outbox (${ch.how.toUpperCase()}_WRITE is off)` : `done in ${ch.product}`) : String(r.error ?? "failed") };
    if (ok) await recordSeat(next);
    return putRecord(TOOL, "seat-change", ch.id, next);
  }
  if (!opts.quiet && ch.admin_email) await notify({ process: "PPL-2", title: `${ch.action === "add" ? "Add" : "Remove"} ${ch.name}'s ${ch.product} seat`, text: `${ch.reason || "Approved in the app"}. ${ch.action === "add" ? `Set up ${ch.email}${ch.level ? ` as ${ch.level}` : ""}` : `Remove ${ch.email}`} in ${ch.product}, then mark it done on Today.`, to: [{ name: ch.admin, email: ch.admin_email }], once: `seat-task:${ch.id}`, ref: ch.id, by });
  return putRecord(TOOL, "seat-change", ch.id, { ...ch, status: "with admin", decided_by: by });
}
async function recordSeat(ch: SeatChange) {
  const id = seatId(ch.product, ch.person_id);
  const prev = await getRecord<Seat>(TOOL, "seat", id);
  if (ch.action === "add") await putRecord(TOOL, "seat", id, { id, product: ch.product, person_id: ch.person_id, name: ch.name, email: ch.email, team: prev?.team ?? "", level: ch.level || prev?.level || "", status: "active", source: `added (${ch.id})`, since: prev?.status === "active" ? prev.since : now(), external_id: prev?.external_id, last_login: prev?.last_login, updated_at: now() } satisfies Seat);
  else await putRecord(TOOL, "seat", id, { ...(prev ?? { id, product: ch.product, person_id: ch.person_id, name: ch.name, email: ch.email, team: "", level: ch.level, since: "" }), status: "removed", source: prev?.source ?? `removed (${ch.id})`, until: now(), updated_at: now() } as Seat);
}
export async function finishChange(id: string, done: boolean, by: string, note = "") {
  const ch = await getRecord<SeatChange>(TOOL, "seat-change", id);
  if (!ch) throw new Error("change not found");
  const next: SeatChange = { ...ch, status: done ? "done" : "failed", done_at: now(), result: done ? `done by ${by}${note ? `: ${note}` : ""}` : `not done: ${note || by}` };
  if (done) await recordSeat(next);
  return putRecord(TOOL, "seat-change", id, next);
}

/** What needs someone: seats of people who left, seats HR cannot place, unused seats, leavers never offboarded. */
export async function seatIssues() {
  const inv = await inventory(), all = await people({ includeLeft: true });
  const rows = (await seatRows(inv, all)).filter((r) => r.status === "active");
  const plans = await getRecords<{ type: string; person: { name: string } }>(TOOL, "plan");
  const open = await getRecords<SeatChange>(TOOL, "seat-change");
  const pending = (product: string, personId: string) => open.some((c) => c.product === product && c.person_id === personId && c.action === "remove" && ["to approve", "with admin"].includes(c.status));
  const cutoff = new Date(Date.now() - 60 * 864e5).toISOString();
  const out: any[] = [];
  for (const r of rows.filter((x) => !x.assumed && x.person_status === "left" && !pending(x.product, x.person_id))) out.push({ key: `left:${r.id}`, kind: "left, still has a seat", product: r.product, person: r.name, person_id: r.person_id, email: r.email, cost_month: r.seat_price, detail: `${r.name} left (HR) but still has a ${r.product} seat (${r.source})` });
  for (const r of rows.filter((x) => x.person_status === "not in HR")) out.push({ key: `outsider:${r.id}`, kind: "not in HR", product: r.product, person: r.name, person_id: "", email: r.email, cost_month: r.seat_price, detail: `${r.email || r.name} has a ${r.product} seat but is not in HR: a contractor, someone who left, or a shared login` });
  for (const r of rows.filter((x) => !x.assumed && x.last_login && x.last_login < cutoff && x.person_status !== "left" && !pending(x.product, x.person_id))) out.push({ key: `idle:${r.id}`, kind: "not used for 60 days", product: r.product, person: r.name, person_id: r.person_id, email: r.email, cost_month: r.seat_price, detail: `${r.name} last signed in to ${r.product} on ${String(r.last_login).slice(0, 10)}` });
  // Tools a sync reads are checked by the sync (above); the rest can only be checked by a person.
  const synced = new Set((await getRecords<{ product: string }>(TOOL, "seat-sync")).map((x) => normName(x.product)));
  const confirmedGone = new Set((await getRecords<Seat>(TOOL, "seat")).filter((x) => x.status === "removed").map((x) => x.id));
  for (const p of all.filter((x) => x.status === "left" && !plans.some((pl) => pl.type === "offboarding" && pl.person.name === x.name))) {
    const tools = teamTools(inv, p).filter((t) => !synced.has(t.key) && !confirmedGone.has(seatId(t.name, p.id)));
    if (!tools.length) continue;
    out.push({ key: `offboard:${p.id}`, kind: "left, no offboarding record", product: tools.map((t) => t.name).join(", "), person: p.name, person_id: p.id, email: p.email, cost_month: money(tools.reduce((s, t) => s + (t.seat_price ?? 0), 0)), detail: `${p.name} (${p.title}, ${p.department}) left on ${p.end_date}; nothing here shows their ${tools.length} team tools were removed` });
  }
  return out.sort((a, b) => (b.cost_month ?? 0) - (a.cost_month ?? 0));
}

export function registerSeats(app: Hono<ToolEnv>) {
  every("seat-sync", "PPL-2", 360, async () => Object.fromEntries(await Promise.all(Object.entries(SYNC).filter(([, s]) => s.ready()).map(async ([k]) => [k, await syncSeats(k as keyof typeof SYNC).catch((e) => ({ error: String(e) }))]))));
  app.get("/software/inventory", async (c) => c.json(await inventory()));
  app.patch("/software/inventory/:key", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const pick = Object.fromEntries(Object.entries(b).filter(([k]) => ["seat_price", "paid_seats", "admin", "pricing", "teams", "everyone", "status"].includes(k)).map(([k, v]) => [k, k === "seat_price" || k === "paid_seats" ? (v === "" || v === null ? null : Number(v)) : v]));
    return c.json(await setOverride(decodeURIComponent(c.req.param("key")), pick, c.get("user").sub));
  });
  app.get("/seats/people", async (c) => { const s = c.req.query("status"); return c.json((await byPerson()).filter((p) => !s || p.status === s)); });
  app.get("/seats/products", async (c) => {
    const v = c.req.query("view");
    const rows = await byProduct();
    return c.json(rows.filter((p) => v === "all" || (p.status === "active" && (!v || (v === "per seat" && p.pricing === "per seat") || (v === "problems" && Boolean(p.leavers.length || p.not_in_hr.length || p.idle_60d.length || p.unused_paid))))));
  });
  app.get("/seats", async (c) => { const pr = c.req.query("product"), pe = c.req.query("person"); return c.json((await seatRows()).filter((r) => (!pr || normName(r.product) === normName(pr)) && (!pe || r.person_id === pe || r.name === pe))); });
  app.get("/seats/issues", async (c) => c.json(await seatIssues()));
  app.get("/seats/summary", async (c) => {
    const prods = await byProduct(), issues = await seatIssues();
    const active = prods.filter((p) => p.status === "active");
    return c.json({ tools: active.length, seats: active.reduce((s, p) => s + p.seats, 0), known: active.reduce((s, p) => s + p.known, 0), assumed: active.reduce((s, p) => s + p.assumed, 0), monthly: money(active.reduce((s, p) => s + p.monthly, 0)), problems: issues.length, problem_monthly: money(issues.reduce((s, i) => s + (i.cost_month ?? 0), 0)), synced: prods.filter((p) => /seats on/.test(p.synced)).length });
  });
  app.get("/seats/changes", async (c) => { const s = c.req.query("status"); return c.json((await getRecords<SeatChange>(TOOL, "seat-change")).filter((x) => !s || x.status === s).sort((a, b) => b.requested_at.localeCompare(a.requested_at))); });
  app.post("/seats/changes", async (c) => { const r = await requestChange(await c.req.json().catch(() => ({})), c.get("user").sub); return "error" in r ? c.json(r, 400) : c.json(r, 201); });
  app.post("/seats/changes/:id/approve", async (c) => { try { return c.json(await applyChange(c.req.param("id"), c.get("user").sub)); } catch (e) { return c.json({ error: String((e as Error).message) }, 404); } });
  app.post("/seats/changes/:id/decline", async (c) => { const ch = await getRecord<SeatChange>(TOOL, "seat-change", c.req.param("id")); if (!ch) return c.json({ error: "not found" }, 404); return c.json(await putRecord(TOOL, "seat-change", ch.id, { ...ch, status: "declined", decided_by: c.get("user").sub })); });
  app.post("/seats/changes/:id/done", async (c) => { const b = await c.req.json().catch(() => ({})); try { return c.json(await finishChange(c.req.param("id"), b.done !== false, c.get("user").sub, String(b.note ?? ""))); } catch (e) { return c.json({ error: String((e as Error).message) }, 404); } });
  app.post("/seats/confirm", async (c) => {
    // A person confirms what the app assumed: "yes, she has it" (or adds a level), without changing the tool.
    const b = await c.req.json().catch(() => ({}));
    const all = await people({ includeLeft: true });
    const who = await person(String(b.person ?? ""), all) ?? all.find((p) => p.id === b.person);
    if (!who || !b.product) return c.json({ error: "person and product are required" }, 400);
    const id = seatId(String(b.product), who.id);
    const has = b.has !== false;
    return c.json(await putRecord(TOOL, "seat", id, { id, product: String(b.product), person_id: who.id, name: who.name, email: who.email, team: who.team, level: String(b.level ?? ""), status: has ? "active" : "removed", source: `${has ? "confirmed" : "said not to have it"} by ${c.get("user").sub}`, since: has ? now() : "", until: has ? undefined : now(), updated_at: now() } satisfies Seat));
  });
  app.post("/seats/sync/:system", async (c) => {
    const k = c.req.param("system") as keyof typeof SYNC;
    if (!SYNC[k]) return c.json({ error: "zendesk or hubspot" }, 400);
    try { const r = await syncSeats(k); return "error" in r ? c.json(r, 400) : c.json(r); } catch (e) { return c.json({ error: String((e as Error).message ?? e) }, 502); }
  });
  app.get("/seats/product-options", async (c) => c.json((await inventory()).filter((p) => p.status === "active").map((p) => ({ value: p.name, label: `${p.name}${p.seat_price !== null ? ` ($${p.seat_price.toLocaleString("en-US")} a month${/estimate/.test(p.seat_price_basis) ? ", estimate" : ""})` : ` (${p.seat_price_basis})`} · ${p.provisioning === "manual" ? `${p.admin || "IT"} does it` : "the app does it"}`, amount: p.seat_price ?? 0 }))));
  app.get("/seats/people-options", async (c) => c.json((await people()).map((p) => ({ value: p.id, label: `${p.name} (${p.department})` }))));
}

export const SEATS_PROCESS = {
  id: "PPL-2", title: "Software per person", roles: ["admin", "lead"],
  description: "Who has a seat in which tool and what it costs: synced from Zendesk and HubSpot where they are connected, assumed from each team's tools elsewhere until someone confirms. Seats of people who left, seats HR cannot place and unused seats come to Today. Adding or removing a seat is approved once: the app does Zendesk and HubSpot, the tool's admin does the rest.",
  policies: [{ method: "POST", path: "/seats/*", roles: ["admin", "lead"] }, { method: "PATCH", path: "/software/*", roles: ["admin", "lead"] }],
  sections: [
    { type: "kpis", source: "/seats/summary", items: [{ key: "tools", label: "Tools in use" }, { key: "seats", label: "Seats" }, { key: "known", label: "Known" }, { key: "assumed", label: "Assumed", tone: "yellow" }, { key: "monthly", label: "Per month", format: "currency" }, { key: "problems", label: "Problems", tone: "red" }, { key: "problem_monthly", label: "Problems cost a month", format: "currency", tone: "red" }] },
    { type: "row", sections: [
      { type: "action", title: "Give someone a seat", label: "Ask for it", method: "POST", path: "/seats/changes", body: { action: "add" }, result: "toast", successMessage: "{name}: {product} seat waits for approval on Today", refresh: "all",
        fields: [{ key: "person", label: "Person", type: "select", required: true, optionsSource: "/seats/people-options" }, { key: "product", label: "Tool", type: "select", required: true, optionsSource: "/seats/product-options" }, { key: "level", label: "Level (optional)", type: "text", placeholder: "agent, light agent, viewer, admin" }, { key: "reason", label: "Why", type: "text" }] },
      { type: "action", title: "Take a seat away", label: "Ask for it", method: "POST", path: "/seats/changes", body: { action: "remove" }, result: "toast", successMessage: "{name}: removing the {product} seat waits for approval on Today", refresh: "all",
        fields: [{ key: "person", label: "Person", type: "select", required: true, optionsSource: "/seats/people-options" }, { key: "product", label: "Tool", type: "select", required: true, optionsSource: "/seats/product-options" }, { key: "reason", label: "Why", type: "text" }] },
      { type: "action", title: "Read seats from the tools", label: "Sync Zendesk", method: "POST", path: "/seats/sync/zendesk", result: "toast", successMessage: "Zendesk: {count} seats ({not_in_hr} not in HR)", refresh: "all", description: "Runs by itself every 6 hours once Zendesk and HubSpot are connected." },
    ] },
    { type: "table", title: "People", source: "/seats/people", rowKey: "id", pageSize: 25, filters: [{ param: "status", label: "Status", options: ["active", "starting", "left"] }],
      columns: [{ key: "name", label: "Name" }, { key: "department", label: "Team" }, { key: "status", label: "Status", badge: { active: "green", starting: "blue", left: "red" } }, { key: "tools", label: "Tools", format: "number" }, { key: "assumed", label: "Assumed", format: "number" }, { key: "monthly", label: "Per month", format: "currency" }, { key: "tool_names", label: "Tools", truncate: true }],
      detail: { title: "{name}", blocks: [{ path: "", fields: ["title", "department", "email", "status", "end_date", "monthly", "offboarded"] }, { title: "Seats", path: "seats" }] },
      rowActions: [{ label: "Has it (confirm)", method: "POST", path: "/seats/confirm", body: { person: "{id}" }, fields: [{ key: "product", label: "Tool", type: "select", required: true, optionsSource: "/seats/product-options" }, { key: "level", label: "Level", type: "text" }], successMessage: "Confirmed", refresh: "all" },
        { label: "Does not have it", method: "POST", path: "/seats/confirm", body: { person: "{id}", has: false }, fields: [{ key: "product", label: "Tool", type: "select", required: true, optionsSource: "/seats/product-options" }], successMessage: "Noted: no seat", refresh: "all" }] },
    { type: "table", title: "Tools", source: "/seats/products", rowKey: "key", pageSize: 40, filters: [{ param: "view", label: "Show", options: [{ value: "per seat", label: "Paid per seat" }, { value: "problems", label: "With problems" }, { value: "all", label: "All, stopped too" }] }],
      columns: [{ key: "name", label: "Tool" }, { key: "seats", label: "Seats", format: "number" }, { key: "paid_seats", label: "Paid", format: "number" }, { key: "seat_price", label: "Per seat", format: "currency" }, { key: "monthly", label: "Per month", format: "currency" }, { key: "teams", label: "Used by", truncate: true }, { key: "admin", label: "Access by" }, { key: "synced", label: "Known from", truncate: true }],
      detail: { title: "{name}", blocks: [{ path: "", fields: ["function", "pricing", "seat_price_basis", "paid_seats", "unused_paid", "provisioning", "sources", "leavers", "not_in_hr", "idle_60d"] }, { title: "Who has it", path: "holders" }] },
      rowActions: [{ label: "Set price or seats", method: "PATCH", path: "/software/inventory/{key}", fields: [{ key: "seat_price", label: "Price per seat a month ($)", type: "number", from: "seat_price" }, { key: "paid_seats", label: "Seats we pay for", type: "number", from: "paid_seats" }, { key: "admin", label: "Who grants access", type: "text", from: "admin" }, { key: "teams", label: "Used by (teams, or everyone)", type: "text", from: "teams" }], successMessage: "Saved", refresh: "all" }] },
    { type: "table", title: "Seat changes", source: "/seats/changes", rowKey: "id", filters: [{ param: "status", label: "Status", options: ["to approve", "with admin", "done", "failed", "declined"] }],
      columns: [{ key: "requested_at", label: "Asked", format: "datetime" }, { key: "action", label: "Change" }, { key: "product", label: "Tool" }, { key: "name", label: "Person" }, { key: "status", label: "Status", badge: { "to approve": "yellow", "with admin": "blue", done: "green", failed: "red", declined: "" } }, { key: "how", label: "Done by" }, { key: "result", label: "Result", truncate: true }] },
  ],
};
