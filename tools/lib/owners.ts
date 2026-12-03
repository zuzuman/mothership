// Who owns what, read from HR (Gusto when connected, else people/employees.csv) by job title, so no names sit in
// code. A process names roles in braces, and they are filled with whoever holds the role today:
//   "{AR Specialist} (escalations: {VP Finance})"  ->  "Priya Nair, AR Specialist (escalations: Dana Ruiz, VP Finance)"
// The `process_owners` setting overrides any process, one per line: "FIN-1: Priya Nair".
import type { Employee } from "./data/schema.js";
import { cfg } from "./platform.js";

type HrHub = { employees: Employee[]; asOf: string };
export interface Holder { name: string; title: string }

const norm = (t: string) => String(t ?? "").toLowerCase().replace(/[^a-z&]+/g, " ").trim().replace(/s$/, "");
const isActive = (hub: HrHub, e: Employee) => (!e.end_date || e.end_date > hub.asOf) && (!e.start_date || e.start_date <= hub.asOf);
const plural = (t: string) => (/s$/i.test(t) ? t : `${t}s`);

/** Everyone who holds a job title today (a plural title matches too: "Account Executives"). */
export function holders(hub: HrHub, title: string): Holder[] {
  const want = norm(title);
  return hub.employees.filter((e) => isActive(hub, e) && norm(e.title) === want).map((e) => ({ name: e.name, title: e.title }));
}

/** Fill every {Role} with the people who hold it. Roles nobody holds stay as the role. */
export function ownerText(hub: HrHub, template: string): { text: string; people: string[] } {
  const people: string[] = [];
  const text = String(template ?? "").replace(/\{([^}]+)\}/g, (_m, title: string) => {
    const hs = holders(hub, title);
    if (!hs.length) return title;
    people.push(...hs.map((h) => h.name));
    return hs.length === 1 ? `${hs[0].name}, ${hs[0].title}` : `${plural(hs[0].title)} (${hs.map((h) => h.name).join(", ")})`;
  });
  return { text, people };
}

/** The `process_owners` setting: "FIN-1: Priya Nair" per line (or separated by ;). */
export function ownerOverrides(): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of String(cfg("process_owners") ?? "").split(/[\n;]+/)) {
    const m = /^\s*([A-Z]+-\d+)\s*[:=]\s*(.+?)\s*$/i.exec(line);
    if (m) out.set(m[1].toUpperCase(), m[2]);
  }
  return out;
}

/** Owner line shown for a process: the setting, else the catalog's roles filled from HR. */
export function processOwner(hub: HrHub, processId: string, template: string): { text: string; people: string[] } {
  const o = ownerOverrides().get(processId);
  if (o) return { text: o, people: o.split(/\s*(?:,|\band\b)\s*/).filter((x) => /\s/.test(x)) };
  return ownerText(hub, template);
}

/** Stable spread of items over several people (same item, same person, every time). */
function pick<T>(list: T[], key: string): T {
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return list[h % list.length];
}

/**
 * The person who works an item: an override from `process_owners` (the first name in it), else whoever holds the
 * role in `acts` ("{AR Specialist}"); several holders share the items. Undefined = keep the item's own owner.
 */
export function actorFor(hub: HrHub, processId: string, acts: string | undefined, key: string): string | undefined {
  const o = ownerOverrides().get(processId);
  if (o) return o.split(/\s*(?:,|\band\b)\s*/)[0];
  const role = /\{([^}]+)\}/.exec(acts ?? "")?.[1];
  if (!role) return undefined;
  const hs = holders(hub, role);
  return hs.length ? pick(hs, key).name : undefined;
}

/** Settings every tool shows for owners. */
export const OWNER_FIELDS = [
  {
    key: "process_owners", label: "Owners: override a process owner (one per line, e.g. FIN-1: Priya Nair)", type: "textarea",
    help: "Empty = the people HR lists for each process's role. Leads can also reassign single items on Today.",
  },
];
