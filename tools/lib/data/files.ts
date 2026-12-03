// File reader for the data room (platform/data/room, the placeholder exports; DATA_ROOM_DIR overrides). Every entity
// has a spec: which file it comes from and which canonical fields it needs,
// each with the column names it may appear under. A dataset the room does not
// provide is reported as missing. Columns that cannot be mapped are reported, not fatal.
import { parse } from "csv-parse/sync";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export type FieldType = "string" | "number" | "date" | "datetime" | "bool";
export interface FieldSpec { aliases: string[]; type?: FieldType; required?: boolean;
  /** Value vocabulary: lower-cased value in the file -> value the engines compare against. Unknown values pass through. */
  values?: Record<string, string>;
  /** Extra field: used when a file has it, never reported as missing. */
  optional?: boolean }
export interface EntitySpec {
  file: string; system: string; fields: Record<string, FieldSpec>;
  /** Other file names the data room may use ("deals.csv" for opportunities). A room file also matches when its
   *  name ends with one of these, e.g. "hubspot_deals.csv". */
  alt?: string[];
  /** Read every matching room file and append them (payments split into bank and Stripe exports). */
  multi?: boolean;
  /** Fill fields the file does not have from other columns of the same row (raw = the file's own columns,
   *  mapped = canonical field -> column actually found, i = row number). */
  derive?: (row: any, raw: Record<string, string>, mapped: Record<string, string>, i: number) => void;
}


export interface LoadReport {
  entity: string; file: string; system: string; source: "room" | "api" | "missing";
  rows: number; mapped: Record<string, string>; missing: string[]; extra: string[];
  /** Optional fields the file does not have (the engines manage without them; a live system may supply them). */
  absent?: string[];
  /** Plain note shown next to the dataset, e.g. why a live API was not used. */
  note?: string;
  /** Rows whose foreign customer id was mapped to ours / could not be (live APIs). */
  relinked?: number; unlinked?: number;
  /** Fields filled from other datasets after loading (enrich.ts): field -> rows filled. */
  derived?: Record<string, number>;
}

export const dataDir = () => process.env.DATA_DIR ?? path.resolve(process.cwd(), "../data");

/**
 * Where the placeholder data is read from when a live system is not set up (or fails): one place only,
 * platform/data/room (DATA_DIR/room). DATA_ROOM_DIR overrides it (Docker sets /app/data/room).
 */
export function roomDir(): string {
  if (process.env.DATA_ROOM_DIR) return path.resolve(process.env.DATA_ROOM_DIR);
  return path.join(dataDir(), "room");
}

export function locate(file: string): { full: string; source: "room" } | null {
  const room = roomFiles(), k = keyOf(file);
  // Exact name, then same name ignoring case/punctuation ("Billing Engine Rewrite (2026).md"),
  // then, for documents, a name that contains the other ("2026_billing_engine_rewrite_notes.md")
  const doc = !file.endsWith(".csv");
  const hit = room.find((f) => f.base === file.toLowerCase() || f.rel === file.toLowerCase())
    ?? room.find((f) => f.key === k && (!doc || [".md", ".txt"].includes(f.ext)))
    ?? (doc && k.length >= 6 ? room.find((f) => [".md", ".txt"].includes(f.ext) && f.key.length >= 6 && (f.key.includes(k) || k.includes(f.key))) : undefined);
  return hit ? { full: hit.full, source: "room" } : null;
}

/** Every file in the data room, any depth (the room may come as folders per system). Cached per reload. */
interface RoomFile { full: string; rel: string; base: string; key: string; ext: string }
let roomCache: RoomFile[] | null = null;
export function roomFiles() {
  if (roomCache) return roomCache;
  const root = roomDir();
  const out: RoomFile[] = [];
  const walk = (d: string, depth: number) => {
    if (!existsSync(d) || depth > 5) return;
    for (const f of readdirSync(d)) {
      if (f.startsWith(".") || f.startsWith("~$")) continue;
      const full = path.join(d, f);
      if (statSync(full).isDirectory()) { walk(full, depth + 1); continue; }
      const ext = path.extname(f).toLowerCase();
      out.push({ full, rel: path.relative(root, full).toLowerCase(), base: f.toLowerCase(), key: keyOf(f), ext });
    }
  };
  walk(root, 0);
  return (roomCache = out);
}
export const resetRoomCache = () => { roomCache = null; };
const keyOf = (f: string) => path.basename(f, path.extname(f)).toLowerCase().replace(/[^a-z0-9]/g, "");

/** Room files for a dataset: exact name first, then alternative names, then "<anything>_<name>.csv". */
function roomMatches(spec: EntitySpec) {
  const csv = roomFiles().filter((f) => f.ext === ".csv");
  const names = [spec.file, ...(spec.alt ?? [])].map(keyOf);
  const exact = csv.filter((f) => names.includes(f.key));
  if (exact.length && !spec.multi) return exact.slice(0, 1);
  // "hubspot_deals.csv" matches deals.csv, but only at a word boundary: "blog_posts.csv" must not feed "posts.csv".
  const stem = (f: RoomFile) => path.basename(f.base, f.ext).replace(/[^a-z0-9]+/g, "_");
  const suffix = csv.filter((f) => !exact.includes(f) && [spec.file, ...(spec.alt ?? [])].some((n) => {
    const want = path.basename(n.toLowerCase(), path.extname(n)).replace(/[^a-z0-9]+/g, "_");
    return want.length >= 4 && stem(f).endsWith(`_${want}`);
  }));
  return spec.multi ? [...exact, ...suffix] : [...exact, ...suffix.sort((a, b) => a.key.length - b.key.length)].slice(0, 1);
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function coerce(v: unknown, t: FieldType | undefined, values?: Record<string, string>): unknown {
  const out = coerceType(v, t);
  if (values && typeof out === "string" && out) return values[out.toLowerCase()] ?? out;
  return out;
}
function coerceType(v: unknown, t: FieldType | undefined): unknown {
  if (v === undefined || v === null) return t === "number" ? null : t === "bool" ? false : "";
  const s = String(v).trim();
  switch (t) {
    case "number": { if (s === "") return null; const n = Number(s.replace(/[$,\s]/g, "")); return Number.isFinite(n) ? n : null; }
    case "bool": return /^(true|yes|y|1)$/i.test(s);
    case "date": return s.slice(0, 10);
    case "datetime": return s.replace("T", " ").slice(0, 19);
    default: return s;
  }
}

/** Read a CSV (or several, for multi datasets) and map it onto the spec's canonical fields. */
export function readEntity<T>(entity: string, spec: EntitySpec): { rows: T[]; report: LoadReport } {
  const room = roomMatches(spec);
  const files = room.map((f) => f.full);
  const report: LoadReport = { entity, file: room.length ? room.map((f) => f.rel).join(" + ") : spec.file, system: spec.system, source: room.length ? "room" : "missing", rows: 0, mapped: {}, missing: [], extra: [] };
  if (!files.length) {
    report.note = "not in the data room"; report.missing = Object.entries(spec.fields).filter(([, f]) => !f.optional).map(([k]) => k); return { rows: [], report }; }
  // Files of one dataset may differ in columns (bank vs Stripe): map each, report the union
  const all: T[] = [];
  const missing = new Set<string>(Object.entries(spec.fields).filter(([, f]) => !f.optional).map(([k]) => k)), extra = new Set<string>();
  for (const full of files) {
    const one = mapFile<T>(full, spec);
    all.push(...one.rows);
    for (const [k, v] of Object.entries(one.mapped)) { report.mapped[k] ??= v; missing.delete(k); }
    one.extra.forEach((x) => extra.add(x));
  }
  report.missing = [...missing]; report.extra = [...extra]; report.rows = all.length;
  report.absent = Object.entries(spec.fields).filter(([k, f]) => f.optional && !report.mapped[k]).map(([k]) => k);
  return { rows: all, report };
}

function mapFile<T>(full: string, spec: EntitySpec) {
  const report = { mapped: {} as Record<string, string>, missing: [] as string[], extra: [] as string[] };
  const raw = parse(readFileSync(full), { columns: true, skip_empty_lines: true, bom: true, relax_column_count: true, trim: true }) as Record<string, string>[];
  const cols = raw.length ? Object.keys(raw[0]) : [];
  const byNorm = new Map(cols.map((c) => [norm(c), c]));
  const used = new Set<string>();
  for (const [field, fs] of Object.entries(spec.fields)) {
    const hit = [field, ...fs.aliases].map((a) => byNorm.get(norm(a))).find(Boolean);
    if (hit) { report.mapped[field] = hit; used.add(hit); } else if (!fs.optional) report.missing.push(field);
  }
  report.extra = cols.filter((c) => !used.has(c));
  const rows = raw.map((r, i) => {
    const o: Record<string, unknown> = {};
    for (const [field, fs] of Object.entries(spec.fields)) o[field] = coerce(report.mapped[field] ? r[report.mapped[field]] : undefined, fs.type, fs.values);
    spec.derive?.(o, r, report.mapped, i);
    o._raw = r;
    return o as T;
  });
  // A field filled by derive (contract ids, contact names) is not "missing" any more.
  if (spec.derive && rows.length) {
    const filled = (f: string) => rows.some((x) => { const v = (x as Record<string, unknown>)[f]; return !(v === "" || v === null || v === undefined || v === false); });
    report.missing = report.missing.filter((f) => { if (!filled(f)) return true; report.mapped[f] = "(derived)"; return false; });
  }
  return { rows, ...report };
}

export function readDoc(file: string): string {
  const loc = locate(file);
  return loc ? readFileSync(loc.full, "utf8") : "";
}

/** Where a document is read from: the data room, or missing. */
export function docSource(file: string): "room" | "missing" {
  return locate(file) ? "room" : "missing";
}

export function listDocs(dir = ""): string[] {
  const root = roomDir(), sub = dir ? path.join(root, dir) : root;
  return [...new Set(roomFiles().filter((f) => [".md", ".txt"].includes(f.ext) && f.full.startsWith(sub + path.sep)).map((f) => path.relative(root, f.full)))].sort();
}

/** Every file in the data room with its columns, for the schema check. */
export function inspectAll() {
  const out: { file: string; source: string; rows: number; columns: string[] }[] = [];
  const read = (full: string) => parse(readFileSync(full), { columns: true, skip_empty_lines: true, bom: true, relax_column_count: true }) as Record<string, string>[];
  for (const f of roomFiles()) {
    if (f.ext !== ".csv") { out.push({ file: f.rel, source: "room", rows: 0, columns: [`(${f.ext || "no extension"}: ${[".md", ".txt"].includes(f.ext) ? "document" : "not read; export to CSV"})`] }); continue; }
    try { const raw = read(f.full); out.push({ file: f.rel, source: "room", rows: raw.length, columns: raw.length ? Object.keys(raw[0]) : [] }); }
    catch (e) { out.push({ file: f.rel, source: "room", rows: 0, columns: [`unreadable: ${String((e as Error).message).slice(0, 80)}`] }); }
  }
  return out;
}
