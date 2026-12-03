// One shared store for the data every tool reads: Postgres, when DATABASE_URL is set (DATA_STORE=off turns it off;
// without Postgres each service loads the data itself, as before).
//
// Sync: one service at a time (a Postgres advisory lock) brings each dataset up to date and writes only what
// changed. Rows are keyed (KEYS below) and hashed, so an unchanged row is never rewritten.
//   - Live systems with a time window (Zendesk tickets, Stripe charges, deal notes from HubSpot and Gong) pull only what changed since the
//     last sync, less an overlap of DATA_SYNC_OVERLAP_HOURS (2). Every DATA_FULL_SYNC_HOURS (24) a full pull also
//     removes rows the system deleted.
//   - Other live systems are pulled whole and compared with the store.
//   - Placeholder files (platform/data/room) are read again only when their size or modified time changed.
// Read: every service loads the datasets from the store in their source order and builds its own indexes; it reloads
// when the store's version moves. So the eight services share one copy and one schedule, and the external APIs are
// called once per refresh instead of eight times.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import pg from "pg";
import { schemaOnce } from "../pg-schema.js";
import { readEntity, roomFiles, type EntitySpec, type LoadReport } from "./files.js";
import { syncWindow } from "./connectors.js";
import { SOURCES } from "./sources.js";

/** The fields that identify a row, per dataset. Duplicates in a source keep every row (a #n suffix). */
export const KEYS: Record<string, string[]> = {
  customers: ["customer_id"], contacts: ["contact_id", "customer_id", "email"], contracts: ["contract_id"], invoices: ["invoice_id"],
  payments: ["payment_id"], ar_aging: ["invoice_id"], arr_movements: ["month"], pnl: ["month", "line"], balance_sheet: ["month"],
  payroll: ["month", "department"], vendor_bills: ["bill_id"], leads: ["lead_id"], opportunities: ["opportunity_id"], deal_notes: ["note_id"],
  marketing_spend: ["month", "channel"], web_funnel: ["month", "channel"], reviews: ["review_id"], blog_posts: ["post_id"], tickets: ["ticket_id"],
  tickets_monthly: ["month"], articles: ["article_id"], nps: ["response_id"], usage: ["customer_id", "month"], employees: ["employee_id"],
  social_posts: ["post_id"], competitor_news: ["news_id"],
};
/** Datasets whose live connector honours the sync window (connectors.ts `since`). */
const INCREMENTAL = new Set(["tickets", "payments", "deal_notes"]);

const LOCK = 7_340_211; // pg advisory lock id for "data sync"
let pool: pg.Pool | null = null;
let ensure: () => Promise<void> = async () => undefined;

export const storeOn = () => Boolean(process.env.DATABASE_URL) && String(process.env.DATA_STORE ?? "").toLowerCase() !== "off";
const hours = (k: string, d: number) => Number(process.env[k] ?? d) * 3600_000;

function db() {
  if (!pool) {
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
    ensure = schemaOnce(pool, `
      CREATE TABLE IF NOT EXISTS data_rows (
        dataset text NOT NULL, row_key text NOT NULL, ord bigint NOT NULL, hash text NOT NULL, row jsonb NOT NULL,
        synced_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (dataset, row_key));
      CREATE TABLE IF NOT EXISTS data_sync (
        dataset text PRIMARY KEY, source text NOT NULL, system text NOT NULL DEFAULT '', signature text NOT NULL DEFAULT '',
        cursor timestamptz, full_at timestamptz, rows int NOT NULL DEFAULT 0, changed int NOT NULL DEFAULT 0,
        report jsonb NOT NULL DEFAULT '{}'::jsonb, synced_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS data_version (id int PRIMARY KEY, version bigint NOT NULL, synced_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO data_version (id, version) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;`);
    void ensure().catch((e) => console.warn("[data store] tables not ready yet:", String(e?.message ?? e)));
  }
  return pool;
}
async function q(text: string, params: unknown[] = []) {
  const p = db();
  await ensure();
  return p.query(text, params);
}

const hashOf = (row: unknown) => createHash("sha1").update(JSON.stringify(row)).digest("hex");
/** Keys for a list of rows, in order; a key seen twice gets "#2", "#3"... */
export function keyRows(dataset: string, rows: Record<string, unknown>[]) {
  const fields = KEYS[dataset] ?? [];
  const seen = new Map<string, number>();
  return rows.map((r, i) => {
    let k = fields.map((f) => String(r[f] ?? "")).join("|");
    if (!fields.length || !k.replace(/\|/g, "")) k = `#${i}`;
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    return n > 1 ? `${k}#${n}` : k;
  });
}

/** Write a dataset: upsert changed rows; with `replace`, delete rows the source no longer has. */
async function writeRows(dataset: string, rows: Record<string, unknown>[], replace: boolean): Promise<number> {
  const keys = keyRows(dataset, rows);
  const old = new Map((await q(`SELECT row_key, hash, ord FROM data_rows WHERE dataset=$1`, [dataset])).rows.map((r: any) => [r.row_key, r]));
  let nextOrd = Math.max(-1, ...[...old.values()].map((r: any) => Number(r.ord))) + 1;
  const changed: [string, number, string, unknown][] = [];
  rows.forEach((row, i) => {
    const k = keys[i], h = hashOf(row), prev: any = old.get(k);
    if (prev && prev.hash === h && (!replace || Number(prev.ord) === i)) return;
    changed.push([k, replace ? i : prev ? Number(prev.ord) : nextOrd++, h, row]);
  });
  const gone = replace ? [...old.keys()].filter((k) => !keys.includes(k)) : [];
  if (!changed.length && !gone.length) return 0;
  const client = await db().connect();
  try {
    await client.query("BEGIN");
    for (let i = 0; i < changed.length; i += 500) {
      const part = changed.slice(i, i + 500);
      await client.query(
        `INSERT INTO data_rows (dataset, row_key, ord, hash, row) SELECT $1, k, o, h, r FROM unnest($2::text[], $3::bigint[], $4::text[], $5::jsonb[]) AS t(k, o, h, r)
         ON CONFLICT (dataset, row_key) DO UPDATE SET ord=EXCLUDED.ord, hash=EXCLUDED.hash, row=EXCLUDED.row, synced_at=now()`,
        [dataset, part.map((c) => c[0]), part.map((c) => c[1]), part.map((c) => c[2]), part.map((c) => JSON.stringify(c[3]))]);
    }
    if (gone.length) await client.query(`DELETE FROM data_rows WHERE dataset=$1 AND row_key = ANY($2::text[])`, [dataset, gone]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  return changed.length + gone.length;
}

/** Size and modified time of the room files a dataset reads: unchanged signature = nothing to read. */
function fileSignature(spec: EntitySpec) {
  const names = [spec.file, ...(spec.alt ?? [])].map((n) => n.toLowerCase().replace(/\.[a-z]+$/, "").replace(/[^a-z0-9]/g, ""));
  return roomFiles().filter((f) => f.ext === ".csv" && names.some((n) => f.key === n || f.key.endsWith(n)))
    .map((f) => { const s = statSync(f.full); return `${f.rel}:${s.size}:${Math.floor(s.mtimeMs)}`; }).sort().join(";");
}

interface SyncResult { dataset: string; source: string; mode: "incremental" | "full" | "unchanged" | "file"; rows: number; changed: number; error?: string }

/** Bring one dataset up to date. */
async function syncDataset(dataset: string, spec: EntitySpec, opts: { full: boolean }): Promise<SyncResult> {
  const state: any = (await q(`SELECT * FROM data_sync WHERE dataset=$1`, [dataset])).rows[0];
  const live = (SOURCES[dataset]?.connectors ?? []).filter((x) => x.connector.configured());
  const errors: string[] = [];
  if (live.length) {
    const fullDue = opts.full || !state?.full_at || Date.now() - new Date(state.full_at).getTime() > hours("DATA_FULL_SYNC_HOURS", 24) || state.source !== "api";
    const incremental = INCREMENTAL.has(dataset) && !fullDue && state?.cursor;
    const window = incremental ? new Date(new Date(state.cursor).getTime() - hours("DATA_SYNC_OVERLAP_HOURS", 2)) : null;
    const started = new Date();
    const got = await syncWindow.run(window, () => Promise.allSettled(live.map((x) => x.load())));
    const ok = got.flatMap((g, i) => (g.status === "fulfilled" ? [{ name: live[i].connector.name, rows: g.value }] : []));
    got.forEach((g, i) => { if (g.status === "rejected") errors.push(`${live[i].connector.name}: ${String(g.reason?.message ?? g.reason)}`); });
    if (ok.length) {
      const merge = SOURCES[dataset]?.merge;
      const rows = merge ? merge(ok) : ok.flatMap((x) => x.rows);
      const changed = await writeRows(dataset, rows, !incremental);
      const total = Number((await q(`SELECT count(*)::int AS n FROM data_rows WHERE dataset=$1`, [dataset])).rows[0].n);
      const report: LoadReport = { entity: dataset, file: spec.file, system: ok.map((x) => x.name).join(" + "), source: "api", rows: total, mapped: {}, missing: [], extra: [],
        ...(errors.length ? { note: `${errors.length} of ${got.length} systems failed; see Connections` } : incremental ? { note: `incremental: ${rows.length} rows pulled since ${window!.toISOString().slice(0, 16)}` } : {}) };
      await q(`INSERT INTO data_sync (dataset, source, system, signature, cursor, full_at, rows, changed, report, synced_at) VALUES ($1,'api',$2,'',$3,$4,$5,$6,$7,now())
        ON CONFLICT (dataset) DO UPDATE SET source='api', system=EXCLUDED.system, signature='', cursor=EXCLUDED.cursor, full_at=EXCLUDED.full_at, rows=EXCLUDED.rows, changed=EXCLUDED.changed, report=EXCLUDED.report, synced_at=now()`,
        [dataset, report.system, started, incremental ? state.full_at : started, total, changed, report]);
      return { dataset, source: "api", mode: incremental ? "incremental" : "full", rows: total, changed, ...(errors.length ? { error: errors.join("; ") } : {}) };
    }
  }
  // Placeholder files: read again only when they changed.
  const sig = fileSignature(spec);
  if (!opts.full && !live.length && state?.source !== "api" && state?.signature === sig && sig) return { dataset, source: state.source, mode: "unchanged", rows: state.rows, changed: 0 };
  const { rows, report } = readEntity<Record<string, unknown>>(dataset, spec);
  // The source columns ride along (_raw): some engines read a column the schema does not map (FIN-3 service periods).
  const clean = rows;
  const changed = await writeRows(dataset, clean, true);
  const note = live.length ? `live API failed (${errors.join("; ").slice(0, 200)}); ${report.source === "room" ? "using the placeholder file" : "and it is not in the data room"}` : report.note;
  await q(`INSERT INTO data_sync (dataset, source, system, signature, cursor, full_at, rows, changed, report, synced_at) VALUES ($1,$2,$3,$4,NULL,now(),$5,$6,$7,now())
    ON CONFLICT (dataset) DO UPDATE SET source=EXCLUDED.source, system=EXCLUDED.system, signature=EXCLUDED.signature, cursor=NULL, full_at=now(), rows=EXCLUDED.rows, changed=EXCLUDED.changed, report=EXCLUDED.report, synced_at=now()`,
    [dataset, report.source, report.system, sig, clean.length, changed, { ...report, ...(note ? { note } : {}) }]);
  return { dataset, source: report.source, mode: "file", rows: clean.length, changed, ...(errors.length ? { error: errors.join("; ") } : {}) };
}

let lastSync: { at: string; results: SyncResult[]; ms: number } | null = null;
export const lastSyncResult = () => lastSync;

/**
 * Sync every dataset if the last sync is older than DATA_REFRESH_MINUTES (or `force`). Only one service runs it at a
 * time; the others return at once and read what it writes.
 */
export async function syncIfDue(specs: Record<string, EntitySpec>, opts: { force?: boolean; full?: boolean } = {}) {
  const client = await db().connect();
  await ensure();
  let locked = false;
  try {
    locked = Boolean((await client.query(`SELECT pg_try_advisory_lock($1) AS ok`, [LOCK])).rows[0]?.ok);
    if (!locked) return { skipped: "another service is syncing" };
    const v: any = (await client.query(`SELECT version, synced_at FROM data_version WHERE id=1`)).rows[0];
    const fresh = Number(v?.version ?? 0) > 0 && Date.now() - new Date(v.synced_at).getTime() < Number(process.env.DATA_REFRESH_MINUTES ?? 15) * 60_000;
    if (fresh && !opts.force) return { skipped: "fresh" };
    const t = Date.now();
    const results: SyncResult[] = [];
    for (const [dataset, spec] of Object.entries(specs)) {
      try { results.push(await syncDataset(dataset, spec, { full: Boolean(opts.full) })); } catch (e) { results.push({ dataset, source: "error", mode: "full", rows: 0, changed: 0, error: String((e as Error).message ?? e) }); }
    }
    const changed = results.reduce((n, r) => n + r.changed, 0);
    await client.query(`UPDATE data_version SET version = version + $1, synced_at = now() WHERE id=1`, [changed || Number(v?.version ?? 0) === 0 ? 1 : 0]);
    lastSync = { at: new Date().toISOString(), results, ms: Date.now() - t };
    return lastSync;
  } finally {
    if (locked) await client.query(`SELECT pg_advisory_unlock($1)`, [LOCK]).catch(() => undefined);
    client.release();
  }
}

/** The store's version: moves whenever a sync changed any row. */
export async function storeVersion(): Promise<number> {
  return Number((await q(`SELECT version FROM data_version WHERE id=1`)).rows[0]?.version ?? 0);
}

/** Every dataset as the store holds it, in source order, with the load report of its last sync. */
export async function readStore(specs: Record<string, EntitySpec>) {
  // A service that starts while another holds the first sync waits for it (up to two minutes).
  for (let i = 0; i < 120 && (await storeVersion()) === 0; i++) await new Promise((r) => setTimeout(r, 1000));
  const version = await storeVersion();
  const out: Record<string, unknown[]> = {};
  const reports: LoadReport[] = [];
  const state = new Map((await q(`SELECT dataset, report FROM data_sync`)).rows.map((r: any) => [r.dataset, r.report]));
  for (const dataset of Object.keys(specs)) {
    out[dataset] = (await q(`SELECT row FROM data_rows WHERE dataset=$1 ORDER BY ord`, [dataset])).rows.map((r: any) => r.row);
    const rep = state.get(dataset) as LoadReport | undefined;
    reports.push(rep ? { ...rep, rows: out[dataset].length } : { entity: dataset, file: specs[dataset].file, system: specs[dataset].system, source: "missing", rows: 0, mapped: {}, missing: [], extra: [], note: "not synced yet" });
  }
  return { datasets: out, reports, version };
}

/** For Data & connections: per dataset, the last sync. */
export async function syncStatus() {
  return (await q(`SELECT dataset, source, system, rows, changed, cursor, full_at, synced_at FROM data_sync ORDER BY dataset`)).rows;
}
