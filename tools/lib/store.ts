// Decisions people make on what a tool proposes (approve, reject, hold, edit),
// plus small per-tool records (e.g. software requests). Postgres when
// DATABASE_URL is set, memory otherwise. Every row records who and when.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { schemaOnce } from "./pg-schema.js";

export interface Decision { tool: string; process: string; item_key: string; status: string; note: string; payload: any; decided_by: string; decided_at: string }

let pool: pg.Pool | null = null;
let ensure: () => Promise<void> = async () => undefined;
const mem = { decisions: new Map<string, Decision>(), records: new Map<string, any>() };

function db() {
  if (!process.env.DATABASE_URL) return null;
  if (!pool) {
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
    ensure = schemaOnce(pool, `
      CREATE TABLE IF NOT EXISTS tool_decisions (
        tool text NOT NULL, process text NOT NULL, item_key text NOT NULL,
        status text NOT NULL, note text NOT NULL DEFAULT '', payload jsonb NOT NULL DEFAULT '{}'::jsonb,
        decided_by text NOT NULL, decided_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tool, process, item_key));
      CREATE TABLE IF NOT EXISTS tool_records (
        tool text NOT NULL, kind text NOT NULL, id text NOT NULL, data jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tool, kind, id));`);
    void ensure().catch((e) => console.warn("[store] tables not ready yet:", String(e?.message ?? e)));
  }
  return pool;
}
export const dbConnected = () => Boolean(pool);

const k = (tool: string, process: string, key: string) => `${tool}|${process}|${key}`;

/** Bumped on every decision or record write so cached work lists refresh. */
let version = 0;
export const decisionsVersion = () => version;

// Without Postgres, decisions are kept in memory and, when STORE_FILE is set,
// mirrored to a JSON file so they survive a restart during development.
const storeFile = () => process.env.STORE_FILE || "";
let loaded = false;
function loadFile() {
  if (loaded || !storeFile()) return;
  loaded = true;
  try { if (existsSync(storeFile())) for (const d of JSON.parse(readFileSync(storeFile(), "utf8"))) mem.decisions.set(k(d.tool, d.process, d.item_key), d); } catch (e) { console.warn("[store] could not read", storeFile(), e); }
}
function saveFile() {
  if (!storeFile()) return;
  try { writeFileSync(storeFile(), JSON.stringify([...mem.decisions.values()], null, 1)); } catch (e) { console.warn("[store] could not write", storeFile(), e); }
}

export async function decide(d: Omit<Decision, "decided_at">): Promise<Decision> {
  const p = db();
  version++;
  if (!p) { loadFile(); const row = { ...d, decided_at: new Date().toISOString() }; mem.decisions.set(k(d.tool, d.process, d.item_key), row); saveFile(); return row; }
  await ensure();
  const r = await p.query(
    `INSERT INTO tool_decisions (tool, process, item_key, status, note, payload, decided_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (tool, process, item_key) DO UPDATE SET status=EXCLUDED.status, note=EXCLUDED.note, payload=EXCLUDED.payload, decided_by=EXCLUDED.decided_by, decided_at=now()
     RETURNING *`, [d.tool, d.process, d.item_key, d.status, d.note, d.payload ?? {}, d.decided_by]);
  return r.rows[0];
}
export async function decisions(tool: string, process: string): Promise<Map<string, Decision>> {
  const p = db();
  if (!p) loadFile();
  if (!p) return new Map([...mem.decisions.values()].filter((d) => d.tool === tool && d.process === process).map((d) => [d.item_key, d]));
  await ensure();
  const r = await p.query(`SELECT * FROM tool_decisions WHERE tool=$1 AND process=$2`, [tool, process]);
  return new Map(r.rows.map((d: Decision) => [d.item_key, d]));
}

export async function putRecord<T>(tool: string, kind: string, id: string, data: T): Promise<T> {
  version++; // records feed work items too (e.g. software requests)
  const p = db();
  if (!p) { mem.records.set(`${tool}|${kind}|${id}`, { ...data }); return data; }
  await ensure();
  await p.query(`INSERT INTO tool_records (tool, kind, id, data) VALUES ($1,$2,$3,$4) ON CONFLICT (tool, kind, id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`, [tool, kind, id, data]);
  return data;
}
export async function getRecords<T>(tool: string, kind: string): Promise<T[]> {
  const p = db();
  if (!p) return [...mem.records.entries()].filter(([key]) => key.startsWith(`${tool}|${kind}|`)).map(([, v]) => v);
  await ensure();
  return (await p.query(`SELECT data FROM tool_records WHERE tool=$1 AND kind=$2 ORDER BY created_at DESC`, [tool, kind])).rows.map((r: any) => r.data);
}
export async function getRecord<T>(tool: string, kind: string, id: string): Promise<T | null> {
  const p = db();
  if (!p) return mem.records.get(`${tool}|${kind}|${id}`) ?? null;
  await ensure();
  return (await p.query(`SELECT data FROM tool_records WHERE tool=$1 AND kind=$2 AND id=$3`, [tool, kind, id])).rows[0]?.data ?? null;
}
