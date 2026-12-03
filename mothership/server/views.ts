// Merging the work-centred views across tools. Pure functions (no I/O) so the
// rules for who sees what, and in which order, are easy to test.
export type Priority = "urgent" | "high" | "normal" | "low";
const RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

export interface Item {
  id: string; tool: string; kind: string; team: string; title: string; priority: Priority; score: number; due: string;
  open: boolean; owner: string; customer: { id: string; name: string } | null; [k: string]: unknown;
}
export interface Kind { kind: string; label: string; plural: string; team: string; icon: string; knowledge: boolean; board: { id: string; title: string; lanes: { id: string; label: string; tone: string }[] } | null; help: string; tool: string }

/** Globally unique id: "<tool>~<process>:<key>". */
export const globalId = (tool: string, id: string) => `${tool}~${id}`;
export function splitId(gid: string): { tool: string; id: string } {
  const i = gid.indexOf("~");
  return i < 0 ? { tool: "", id: gid } : { tool: gid.slice(0, i), id: gid.slice(i + 1) };
}

export function byUrgency(a: Item, b: Item) {
  return Number(b.open) - Number(a.open)
    // A pinned item (the daily batch: one click clears dozens) leads its owner's "Next up" (Goal-Gradient).
    || Number(Boolean(b.open && b.pin)) - Number(Boolean(a.open && a.pin))
    || (RANK[a.priority] ?? 9) - (RANK[b.priority] ?? 9)
    || (a.due && b.due ? a.due.localeCompare(b.due) : a.due ? -1 : b.due ? 1 : 0)
    || (b.score ?? 0) - (a.score ?? 0);
}

export interface Scope { role: string; team: string; name: string; scope?: string }

/**
 * Which items a person sees by default:
 *  - "mine": items owned by them (by name), plus unowned items of their team
 *  - "team" (default for leads and members): items of their team
 *  - "all": every item from the tools they can open (default for admins)
 * Tool access is already enforced: only tools the person may open are asked.
 */
export function inScope(i: Item, s: Scope): boolean {
  const scope = s.scope || (s.role === "admin" ? "all" : "team");
  if (scope === "all") return true;
  if (scope === "mine") return (i.owner && i.owner === s.name) || (!i.owner && i.team === s.team);
  return i.team === s.team;
}

export function mergeItems(perTool: { tool: string; items: any[] }[], s: Scope, f: { kind?: string; knowledge?: Set<string>; view?: "today" | "knowledge" | "all"; open?: boolean; customer?: string; q?: string } = {}): Item[] {
  const q = (f.q ?? "").toLowerCase();
  const out: Item[] = [];
  for (const { tool, items } of perTool) {
    for (const raw of items) {
      const i = { ...raw, id: globalId(tool, raw.id), tool } as Item;
      if (f.kind && i.kind !== f.kind) continue;
      if (f.customer && i.customer?.id !== f.customer) continue;
      if (f.open && !i.open) continue;
      if (f.view === "today" && f.knowledge?.has(i.kind)) continue;
      if (f.view === "knowledge" && !f.knowledge?.has(i.kind)) continue;
      if (!f.customer && !inScope(i, s)) continue;
      if (q && !`${i.title} ${i.summary ?? ""} ${i.customer?.name ?? ""} ${(i.tags as string[] ?? []).join(" ")}`.toLowerCase().includes(q)) continue;
      out.push(i);
    }
  }
  return out.sort(byUrgency);
}

export function mergeKinds(perTool: { tool: string; kinds: any[] }[]): Kind[] {
  const seen = new Map<string, Kind>();
  for (const { tool, kinds } of perTool) for (const k of kinds) if (!seen.has(k.kind)) seen.set(k.kind, { knowledge: false, board: null, help: "", icon: "tool", ...k, tool });
  return [...seen.values()];
}

const addDays = (d: string, n: number) => { const t = new Date(`${String(d).slice(0, 10)}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
/** Due today, tomorrow or already late (against the data's as-of date). */
export const dueSoon = (i: Item, asOf: string) => Boolean(i.due) && String(i.due).slice(0, 10) <= addDays(asOf, 1);

/**
 * Today's folders: open (default), urgent (urgent only: the tools mark items urgent by rule, so this stays short),
 * due (today, tomorrow or late), done (decided), kind:<kind>. Unknown folders mean open.
 */
export function inFolder(i: Item, folder: string, asOf: string): boolean {
  if (folder === "done") { return !i.open; }
  if (!i.open) { return false; }
  if (folder === "urgent") { return i.priority === "urgent"; }
  if (folder === "due") { return dueSoon(i, asOf); }
  if (folder.startsWith("kind:")) { return i.kind === folder.slice(5); }
  return true;
}

/** Counts for the Today sidebar and header, over everything in scope (not just the page that was sent). */
export function counts(items: Item[], asOf = "") {
  const byKind: Record<string, number> = {};
  const byProcess: Record<string, number> = {};
  const urgentByProcess: Record<string, number> = {};
  const byPriority: Record<string, number> = { urgent: 0, high: 0, normal: 0, low: 0 };
  let due = 0, toCollect = 0, open = 0, doneToday = 0;
  // Decisions are stamped in real time (not the data's as-of day): "today" is the server's date.
  const today = new Date().toISOString().slice(0, 10);
  for (const i of items) {
    if (!i.open) { if (String((i as any).decision?.at ?? "").slice(0, 10) === today) { doneToday++; } continue; }
    open++;
    byKind[i.kind] = (byKind[i.kind] ?? 0) + 1;
    byProcess[String(i.process ?? "")] = (byProcess[String(i.process ?? "")] ?? 0) + 1;
    if (i.priority === "urgent") { urgentByProcess[String(i.process ?? "")] = (urgentByProcess[String(i.process ?? "")] ?? 0) + 1; }
    byPriority[i.priority] = (byPriority[i.priority] ?? 0) + 1;
    if (asOf && dueSoon(i, asOf)) { due++; }
    // Money only where it means one thing: invoices to collect.
    if (i.kind === "collection" && typeof i.amount === "number") { toCollect += i.amount; }
  }
  return { open, done: items.length - open, doneToday, urgent: byPriority.urgent, due, toCollect, byKind, byProcess, urgentByProcess, byPriority, overdue: due };
}
