// The people directory: everyone in the HR source (Gusto when connected, else employees.csv), with
// the contact details people add here (work email when HR has none, mobile for urgent texts), plus
// new hires added through onboarding before HR has them. Every tool reads it for owners, routing,
// notifications, onboarding and offboarding. Stored under the shared "people" namespace.
import { companyDomain } from "./actions/mail.js";
import { data } from "./data/hub.js";
import { getRecord, getRecords, putRecord } from "./store.js";

export interface Person {
  id: string; name: string; email: string; phone: string; title: string; department: string; team: string;
  manager: string; start_date: string; end_date: string; location: string;
  status: "active" | "starting" | "left"; source: "HR" | "onboarding"; is_lead: boolean; email_from_hr: boolean;
}
interface Contact { id: string; email?: string; phone?: string; updated_by?: string; updated_at?: string }
export interface Hire { id: string; name: string; title: string; department: string; manager: string; start_date: string; email: string; phone?: string; location?: string; created_by: string; created_at: string; end_date?: string }

const NS = "people";
const TEAM_OF: Record<string, string> = {
  finance: "finance", sales: "sales", marketing: "marketing", "customer success": "customer_success", support: "support",
  "product & engineering": "engineering", engineering: "engineering", product: "engineering",
  "people & operations": "operations", operations: "operations", executive: "operations", people: "operations", "g&a": "operations",
};
/** Department (HR wording) to platform team id. */
export const teamOf = (department: string) => TEAM_OF[String(department ?? "").toLowerCase().trim()] ?? "operations";
const LEAD = /\b(head|vp|vice president|director|chief|ceo|coo|cfo|cto|controller)\b/i;
/** first.last@domain (COMPANY_EMAIL_DOMAIN) when HR has no work email. */
export const emailFor = (name: string) =>
  `${String(name).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z\s-]/g, "").trim().split(/\s+/).join(".")}@${companyDomain()}`;

export async function people(opts: { includeLeft?: boolean } = {}): Promise<Person[]> {
  const hub = await data();
  const contacts = new Map((await getRecords<Contact>(NS, "contact")).map((c) => [c.id, c]));
  const hires = await getRecords<Hire>(NS, "hire");
  const status = (start: string, end: string): Person["status"] => (end && end <= hub.asOf ? "left" : start && start > hub.asOf ? "starting" : "active");
  const fromHr: Person[] = hub.employees.map((e) => {
    const c = contacts.get(e.employee_id);
    return {
      id: e.employee_id, name: e.name, email: c?.email || e.email || emailFor(e.name), phone: c?.phone ?? "", title: e.title, department: e.department, team: teamOf(e.department),
      manager: e.manager_id, start_date: e.start_date, end_date: e.end_date, location: e.location, status: status(e.start_date, e.end_date), source: "HR", is_lead: LEAD.test(e.title), email_from_hr: Boolean(e.email || c?.email),
    };
  });
  const known = new Set(fromHr.map((p) => p.name.toLowerCase()));
  const fromOnboarding: Person[] = hires.filter((h) => !known.has(h.name.toLowerCase())).map((h) => {
    const c = contacts.get(h.id);
    return { id: h.id, name: h.name, email: c?.email || h.email || emailFor(h.name), phone: c?.phone || h.phone || "", title: h.title, department: h.department, team: teamOf(h.department), manager: h.manager, start_date: h.start_date, end_date: h.end_date ?? "", location: h.location ?? "", status: status(h.start_date, h.end_date ?? ""), source: "onboarding", is_lead: LEAD.test(h.title), email_from_hr: Boolean(h.email) };
  });
  return [...fromHr, ...fromOnboarding].filter((p) => opts.includeLeft || p.status !== "left").sort((a, b) => a.department.localeCompare(b.department) || a.name.localeCompare(b.name));
}

/** By name (case-insensitive, first name alone when unique) or email. */
export async function person(nameOrEmail: string, all?: Person[]): Promise<Person | undefined> {
  const list = all ?? (await people({ includeLeft: true }));
  const k = String(nameOrEmail ?? "").toLowerCase().trim();
  if (!k) return undefined;
  const hit = list.find((p) => p.email.toLowerCase() === k || p.name.toLowerCase() === k);
  if (hit) return hit;
  const first = list.filter((p) => p.status !== "left" && p.name.toLowerCase().split(" ")[0] === k.split(" ")[0] && (k.split(" ").length === 1 || p.name.toLowerCase().startsWith(k)));
  return first.length === 1 ? first[0] : undefined;
}

/** The head of a team (title says head, VP, director or chief); falls back to the manager most people report to. */
export async function headOf(team: string, all?: Person[]): Promise<Person | undefined> {
  const list = (all ?? (await people())).filter((p) => p.team === team && p.status !== "left");
  if (team === "operations") { const coo = list.find((p) => /chief operating/i.test(p.title)); if (coo) return coo; }
  const lead = list.filter((p) => p.is_lead).sort((a, b) => (/chief|vp|vice/i.test(b.title) ? 1 : 0) - (/chief|vp|vice/i.test(a.title) ? 1 : 0))[0];
  if (lead) return lead;
  const counts = new Map<string, number>();
  for (const p of list) if (p.manager) counts.set(p.manager, (counts.get(p.manager) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  return top ? person(top, all) : undefined;
}

/** Who sets up company-wide tools (IT), and who runs people operations (HR); the COO when there is nobody. */
export async function itAdmin(all?: Person[]) {
  const list = (all ?? (await people())).filter((p) => p.status !== "left");
  return list.find((p) => /\bIT\b|information technology|systems? admin/i.test(p.title)) ?? list.find((p) => /people & operations/i.test(p.department)) ?? list.find((p) => /chief operating/i.test(p.title));
}
export async function peopleOps(all?: Person[]) {
  const list = (all ?? (await people())).filter((p) => p.status !== "left");
  return list.find((p) => /people|human resources|\bhr\b/i.test(p.title)) ?? list.find((p) => /chief operating/i.test(p.title));
}

export async function setContact(id: string, patch: { email?: string; phone?: string }, by: string) {
  const cur = (await getRecord<Contact>(NS, "contact", id)) ?? { id };
  const next: Contact = { ...cur, ...(patch.email !== undefined ? { email: String(patch.email).trim() } : {}), ...(patch.phone !== undefined ? { phone: String(patch.phone).trim() } : {}), updated_by: by, updated_at: new Date().toISOString() };
  return putRecord(NS, "contact", id, next);
}
export const saveHire = (h: Hire) => putRecord(NS, "hire", h.id, h);
export const hires = () => getRecords<Hire>(NS, "hire");
