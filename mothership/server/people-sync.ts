// Accounts follow HR. Everyone in the people directory (Gusto when connected, else people/employees.csv, read by the
// PEOPLE_TOOL) has an account, linked by HR id:
//   new in HR        an account is created, switched off: an admin turns it on and sets a password (or SSO later)
//   already there    linked by HR id, then work email, then name (demo accounts keep their emails)
//   left in HR       the account is switched off and its AI keys are blocked; admins are only flagged, never
//                    switched off by the sync, so nobody is locked out
// Runs a minute after start and every PEOPLE_SYNC_MINUTES (default 60; 0 = only when an admin presses the button).
import { randomBytes } from "node:crypto";
import { platformToolToken } from "./auth.js";
import { audit, createUser, getToolRow, listTeams, listUsers, updateUser } from "./db.js";
import * as llm from "./litellm.js";

export interface HrPerson { id: string; name: string; email: string; title: string; team: string; status: "active" | "starting" | "left"; is_lead: boolean; end_date?: string }
export interface SyncResult { people: number; created: { name: string; email: string; team: string }[]; linked: number; switched_off: { name: string; email: string }[]; flagged: string[]; with_account: number; switched_off_total: number; at: string }

let last: SyncResult | null = null;
export const lastSync = () => last;

export async function readDirectory(): Promise<HrPerson[]> {
  const row = await getToolRow(process.env.PEOPLE_TOOL || "software-requests");
  if (!row) throw new Error("The Software & access tool is not registered, so there is no people directory to read");
  const r = await fetch(`${row.url}/people/directory?all=1`, { headers: { Authorization: `Bearer ${await platformToolToken(row.id)}` }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`people directory: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return (await r.json()) as HrPerson[];
}

/** What the sync would change, given the directory and today's accounts (no database writes: used by the tests). */
export function plan(people: HrPerson[], users: { id: number; email: string; name: string; role: string; active: boolean; hr_id: string }[], teams: Set<string>) {
  const byHr = new Map(users.filter((u) => u.hr_id).map((u) => [u.hr_id, u]));
  const byEmail = new Map(users.map((u) => [u.email.toLowerCase(), u]));
  const byName = new Map(users.map((u) => [u.name.toLowerCase(), u]));
  const create: (HrPerson & { team: string })[] = [], link: { id: number; hr_id: string }[] = [], off: { id: number; name: string; email: string }[] = [], flag: string[] = [];
  const taken = new Set<number>();
  for (const p of people) {
    const u = byHr.get(p.id) ?? byEmail.get(String(p.email).toLowerCase()) ?? byName.get(String(p.name).toLowerCase());
    if (u && !taken.has(u.id)) {
      taken.add(u.id);
      if (!u.hr_id) link.push({ id: u.id, hr_id: p.id });
      if (p.status === "left" && u.active) { if (u.role === "admin") flag.push(`${u.name} left the company (HR) but is an admin: switch the account off by hand`); else off.push({ id: u.id, name: u.name, email: u.email }); }
    } else if (p.status !== "left" && p.email) {
      create.push({ ...p, team: teams.has(p.team) ? p.team : "operations" });
    }
  }
  return { create, link, off, flag };
}

export async function syncPeople(by = "people sync"): Promise<SyncResult> {
  const people = await readDirectory();
  const teams = new Set((await listTeams()).map((t) => t.id));
  const users = (await listUsers()) as any[];
  const p = plan(people, users, teams);
  const created: SyncResult["created"] = [];
  for (const x of p.create) {
    try {
      await createUser({ email: x.email, name: x.name, role: x.is_lead ? "lead" : "member", team: x.team, title: x.title ?? "", password: randomBytes(18).toString("base64url"), hr_id: x.id, active: false });
      created.push({ name: x.name, email: x.email, team: x.team });
    } catch (e) { p.flag.push(`${x.name}: no account (${String((e as Error).message).slice(0, 80)})`); }
  }
  for (const l of p.link) await updateUser(l.id, { hr_id: l.hr_id });
  for (const o of p.off) { await updateUser(o.id, { active: false }); try { await llm.blockKeysForUser(o.email); } catch { /* proxy down */ } }
  const after = (await listUsers()) as any[];
  const current = people.filter((x) => x.status !== "left");
  last = { people: current.length, created, linked: p.link.length, switched_off: p.off.map((o) => ({ name: o.name, email: o.email })), flagged: p.flag, with_account: current.filter((x) => after.some((u) => u.hr_id === x.id)).length, switched_off_total: after.filter((u) => u.hr_id && !u.active).length, at: new Date().toISOString() };
  if (created.length || p.link.length || p.off.length) await audit(by, "users.synced_from_hr", "people directory", { created: created.length, linked: p.link.length, switched_off: p.off.length, flagged: p.flag });
  return last;
}

export function startPeopleSync() {
  const minutes = Number(process.env.PEOPLE_SYNC_MINUTES ?? 60);
  const run = () => syncPeople().catch((e) => console.warn("people sync:", String((e as Error).message ?? e)));
  setTimeout(run, 60_000).unref();
  if (minutes > 0) setInterval(run, minutes * 60_000).unref();
}
