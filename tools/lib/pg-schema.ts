// Creating tables from several services at once (eight tools starting on an empty database) can fail in Postgres
// even with IF NOT EXISTS ("duplicate key value violates unique constraint pg_type_typname_nsp_index"). So: one
// creator at a time (a transaction-level advisory lock), and a failed attempt is tried again on the next call
// instead of leaving the service without its tables until a restart.
import type pg from "pg";

const SCHEMA_LOCK = 7_340_209;

export function schemaOnce(pool: pg.Pool, sql: string): () => Promise<void> {
  let ready: Promise<void> | null = null;
  const attempt = async () => {
    for (let i = 0; ; i++) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT pg_advisory_xact_lock($1)", [SCHEMA_LOCK]);
        await c.query(sql);
        await c.query("COMMIT");
        return;
      } catch (e) {
        await c.query("ROLLBACK").catch(() => undefined);
        if (i >= 4) throw e;
        await new Promise((r) => setTimeout(r, 250 * (i + 1)));
      } finally {
        c.release();
      }
    }
  };
  return () => (ready ??= attempt().catch((e) => {
    ready = null;
    throw e;
  }));
}
