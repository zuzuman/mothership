import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import pg from "pg";
import { env, type Role } from "./env.js";

export const pool = new pg.Pool({ connectionString: env.databaseUrl, max: 10 });

// ---------- passwords ----------
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
}
export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hex] = stored.split(":");
  if (!salt || !hex) return false;
  const a = scryptSync(password, salt, 64);
  const b = Buffer.from(hex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------- secrets at rest (tool LLM keys) ----------
const encKey = () => createHash("sha256").update(`mothership:${env.authSecret}`).digest();
export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", encKey(), iv);
  const out = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), out].map((b) => b.toString("base64")).join(".");
}
export function decrypt(blob: string): string | null {
  try {
    const [iv, tag, data] = blob.split(".").map((s) => Buffer.from(s, "base64"));
    const d = createDecipheriv("aes-256-gcm", encKey(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

// ---------- schema ----------
export async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform_teams (
      id text PRIMARY KEY,
      name text NOT NULL,
      monthly_budget_usd numeric NOT NULL DEFAULT 50
    );
    CREATE TABLE IF NOT EXISTS platform_users (
      id serial PRIMARY KEY,
      email text UNIQUE NOT NULL,
      name text NOT NULL,
      role text NOT NULL CHECK (role IN ('admin','lead','member')),
      team text NOT NULL REFERENCES platform_teams(id),
      password_hash text NOT NULL,
      created_at timestamptz DEFAULT now()
    );
    ALTER TABLE platform_users ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
    ALTER TABLE platform_users ADD COLUMN IF NOT EXISTS title text NOT NULL DEFAULT '';
    ALTER TABLE platform_users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;
    ALTER TABLE platform_users ADD COLUMN IF NOT EXISTS hr_id text NOT NULL DEFAULT '';

    CREATE TABLE IF NOT EXISTS platform_tools (
      id text PRIMARY KEY,
      name text NOT NULL,
      url text NOT NULL,
      process_id text NOT NULL DEFAULT '',
      team text NOT NULL DEFAULT 'operations',
      allowed_roles text[] NOT NULL DEFAULT ARRAY['admin','lead','member'],
      enabled boolean NOT NULL DEFAULT true,
      description text NOT NULL DEFAULT ''
    );
    ALTER TABLE platform_tools ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'env';
    ALTER TABLE platform_tools ADD COLUMN IF NOT EXISTS manifest jsonb;
    ALTER TABLE platform_tools ADD COLUMN IF NOT EXISTS health jsonb;
    ALTER TABLE platform_tools ADD COLUMN IF NOT EXISTS online boolean NOT NULL DEFAULT false;
    ALTER TABLE platform_tools ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
    ALTER TABLE platform_tools ADD COLUMN IF NOT EXISTS last_error text;
    ALTER TABLE platform_tools ADD COLUMN IF NOT EXISTS config jsonb NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE platform_tools ADD COLUMN IF NOT EXISTS config_version integer NOT NULL DEFAULT 1;
    ALTER TABLE platform_tools ADD COLUMN IF NOT EXISTS llm_key_enc text;
    ALTER TABLE platform_tools ADD COLUMN IF NOT EXISTS llm_key_alias text;
    ALTER TABLE platform_tools ADD COLUMN IF NOT EXISTS synced_at timestamptz;
    ALTER TABLE platform_tools ADD COLUMN IF NOT EXISTS registered_at timestamptz DEFAULT now();

    CREATE TABLE IF NOT EXISTS platform_tool_access (
      tool_id text NOT NULL REFERENCES platform_tools(id) ON DELETE CASCADE,
      team text NOT NULL REFERENCES platform_teams(id) ON DELETE CASCADE,
      PRIMARY KEY (tool_id, team)
    );
    CREATE TABLE IF NOT EXISTS platform_audit_log (
      id serial PRIMARY KEY,
      actor_email text NOT NULL,
      action text NOT NULL,
      target text NOT NULL DEFAULT '',
      details jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS platform_audit_log_created_idx ON platform_audit_log (created_at DESC);
  `);
}

export async function seed() {
  const teams: [string, string, number][] = [
    ["operations", "Operations", 100],
    ["finance", "Finance", 50],
    ["sales", "Sales", 50],
    ["marketing", "Marketing", 50],
    ["customer_success", "Customer Success", 50],
    ["support", "Support", 50],
    ["engineering", "Engineering", 100],
  ];
  for (const [id, name, budget] of teams) {
    await pool.query(
      `INSERT INTO platform_teams (id, name, monthly_budget_usd) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING`,
      [id, name, budget]
    );
  }
  // Demo accounts. Only inserted when the users table is empty, so changes
  // made in the admin UI are never overwritten on restart.
  // The person who does collections every day: added to existing databases too.
  await pool.query(
    `INSERT INTO platform_users (email, name, role, team, title, password_hash) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (email) DO NOTHING`,
    ["ar@company.local", "Priya Nair", "member", "finance", "AR Specialist", hashPassword("finance123")]
  );
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM platform_users`);
  if (rows[0].n > 1) return;
  const users: [string, string, Role, string, string, string][] = [
    ["admin@company.local", "Maya Lindqvist", "admin", "operations", "Chief Operating Officer", "admin123"],
    ["finance.lead@company.local", "Dana Ruiz", "lead", "finance", "VP Finance", "finance123"],
    ["marketing.lead@company.local", "Tom Okafor", "lead", "marketing", "VP Marketing", "marketing123"],
    ["support.lead@company.local", "Sam Whitfield", "lead", "support", "Head of Support", "support123"],
    ["sales.lead@company.local", "Renata Kowalczyk", "lead", "sales", "Head of Sales", "sales123"],
    ["support.agent@company.local", "Harriet Hume", "member", "support", "Support Agent", "support123"],
    ["dev@company.local", "Pat Chen", "member", "engineering", "Engineer", "dev123"],
  ];
  for (const [email, name, role, team, title, pw] of users) {
    await pool.query(
      `INSERT INTO platform_users (email, name, role, team, title, password_hash) VALUES ($1,$2,$3,$4,$5,$6)`,
      [email, name, role, team, title, hashPassword(pw)]
    );
  }
}

// ---------- users ----------
export interface UserRow {
  id: number; email: string; name: string; role: Role; team: string; title: string;
  active: boolean; password_hash: string; created_at: string; last_login_at: string | null; hr_id: string;
}
const USER_COLS = `id, email, name, role, team, title, active, created_at, last_login_at, hr_id`;

export async function findUserByEmail(email: string): Promise<UserRow | null> {
  const q = await pool.query<UserRow>(
    `SELECT ${USER_COLS}, password_hash FROM platform_users WHERE lower(email) = lower($1)`, [email.trim()]);
  return q.rows[0] ?? null;
}
export async function findUserById(id: number) {
  const q = await pool.query<Omit<UserRow, "password_hash">>(`SELECT ${USER_COLS} FROM platform_users WHERE id=$1`, [id]);
  return q.rows[0] ?? null;
}
export async function listUsers() {
  return (await pool.query(`SELECT ${USER_COLS} FROM platform_users ORDER BY team, name`)).rows;
}
export async function createUser(u: { email: string; name: string; role: Role; team: string; title?: string; password: string; hr_id?: string; active?: boolean }) {
  const q = await pool.query(
    `INSERT INTO platform_users (email, name, role, team, title, password_hash, hr_id, active) VALUES (lower($1),$2,$3,$4,$5,$6,$7,$8) RETURNING ${USER_COLS}`,
    [u.email.trim(), u.name.trim(), u.role, u.team, u.title ?? "", hashPassword(u.password), u.hr_id ?? "", u.active ?? true]
  );
  return q.rows[0];
}
export async function updateUser(id: number, p: { name?: string; role?: Role; team?: string; title?: string; active?: boolean; password?: string; hr_id?: string }) {
  const sets: string[] = []; const vals: unknown[] = [];
  const add = (col: string, v: unknown) => { vals.push(v); sets.push(`${col}=$${vals.length}`); };
  if (p.name !== undefined) add("name", p.name);
  if (p.role !== undefined) add("role", p.role);
  if (p.team !== undefined) add("team", p.team);
  if (p.title !== undefined) add("title", p.title);
  if (p.active !== undefined) add("active", p.active);
  if (p.hr_id !== undefined) add("hr_id", p.hr_id);
  if (p.password) add("password_hash", hashPassword(p.password));
  if (!sets.length) return findUserById(id);
  vals.push(id);
  const q = await pool.query(`UPDATE platform_users SET ${sets.join(",")} WHERE id=$${vals.length} RETURNING ${USER_COLS}`, vals);
  return q.rows[0] ?? null;
}
export async function touchLogin(id: number) {
  await pool.query(`UPDATE platform_users SET last_login_at = now() WHERE id=$1`, [id]);
}

// ---------- teams ----------
export async function listTeams() {
  return (await pool.query(
    `SELECT t.id, t.name, t.monthly_budget_usd::float8 AS monthly_budget_usd,
            (SELECT count(*)::int FROM platform_users u WHERE u.team = t.id AND u.active) AS members
     FROM platform_teams t ORDER BY t.name`)).rows as { id: string; name: string; monthly_budget_usd: number; members: number }[];
}
export async function upsertTeam(id: string, name: string, budget: number) {
  await pool.query(
    `INSERT INTO platform_teams (id, name, monthly_budget_usd) VALUES ($1,$2,$3)
     ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, monthly_budget_usd=EXCLUDED.monthly_budget_usd`,
    [id, name, budget]);
}

// ---------- tools ----------
export interface ToolRow {
  id: string; name: string; url: string; process_id: string; team: string; allowed_roles: string[];
  enabled: boolean; description: string; source: string; manifest: any; health: any; online: boolean;
  last_seen_at: string | null; last_error: string | null; config: Record<string, unknown>; config_version: number;
  llm_key_enc: string | null; llm_key_alias: string | null; synced_at: string | null; registered_at: string;
}
export async function listToolRows(): Promise<ToolRow[]> {
  return (await pool.query<ToolRow>(`SELECT * FROM platform_tools ORDER BY name`)).rows;
}
export async function getToolRow(id: string): Promise<ToolRow | null> {
  return (await pool.query<ToolRow>(`SELECT * FROM platform_tools WHERE id=$1`, [id])).rows[0] ?? null;
}
export async function upsertToolFromManifest(url: string, source: string, m: any) {
  await pool.query(
    `INSERT INTO platform_tools (id, name, url, process_id, team, allowed_roles, description, source, manifest, online, last_seen_at, last_error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,now(),NULL)
     ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, url=EXCLUDED.url, process_id=EXCLUDED.process_id,
       team=EXCLUDED.team, allowed_roles=EXCLUDED.allowed_roles, description=EXCLUDED.description,
       manifest=EXCLUDED.manifest, online=true, last_seen_at=now(), last_error=NULL,
       source=CASE WHEN platform_tools.source='manual' THEN 'manual' ELSE EXCLUDED.source END`,
    [m.id, m.name, url, m.processId ?? "", m.team ?? "operations", m.allowedRoles ?? ["admin", "lead", "member"],
     m.description ?? "", source, m]);
}
export async function markToolHealth(id: string, online: boolean, health: unknown, error: string | null) {
  await pool.query(
    `UPDATE platform_tools SET online=$2, health=COALESCE($3, health), last_error=$4,
       last_seen_at = CASE WHEN $2 THEN now() ELSE last_seen_at END WHERE id=$1`,
    [id, online, health ? JSON.stringify(health) : null, error]);
}
export async function updateTool(id: string, p: { enabled?: boolean; team?: string; allowed_roles?: string[] }) {
  const sets: string[] = []; const vals: unknown[] = [];
  const add = (col: string, v: unknown) => { vals.push(v); sets.push(`${col}=$${vals.length}`); };
  if (p.enabled !== undefined) add("enabled", p.enabled);
  if (p.team !== undefined) add("team", p.team);
  if (p.allowed_roles !== undefined) add("allowed_roles", p.allowed_roles);
  if (!sets.length) return;
  vals.push(id);
  await pool.query(`UPDATE platform_tools SET ${sets.join(",")} WHERE id=$${vals.length}`, vals);
}
export async function setToolConfig(id: string, config: Record<string, unknown>) {
  await pool.query(`UPDATE platform_tools SET config=$2, config_version=config_version+1 WHERE id=$1`, [id, config]);
}
export async function setToolKey(id: string, key: string, alias: string) {
  await pool.query(`UPDATE platform_tools SET llm_key_enc=$2, llm_key_alias=$3, config_version=config_version+1 WHERE id=$1`, [id, encrypt(key), alias]);
}
export async function markSynced(id: string) {
  await pool.query(`UPDATE platform_tools SET synced_at=now() WHERE id=$1`, [id]);
}
export async function deleteTool(id: string) {
  await pool.query(`DELETE FROM platform_tools WHERE id=$1`, [id]);
}
export async function listToolAccess() {
  return (await pool.query<{ tool_id: string; team: string }>(`SELECT tool_id, team FROM platform_tool_access`)).rows;
}
export async function grantToolAccess(toolId: string, team: string) {
  await pool.query(`INSERT INTO platform_tool_access VALUES ($1,$2) ON CONFLICT DO NOTHING`, [toolId, team]);
}
export async function revokeToolAccess(toolId: string, team: string) {
  await pool.query(`DELETE FROM platform_tool_access WHERE tool_id=$1 AND team=$2`, [toolId, team]);
}

// ---------- audit ----------
export async function audit(actor: string, action: string, target = "", details: Record<string, unknown> = {}) {
  try {
    await pool.query(`INSERT INTO platform_audit_log (actor_email, action, target, details) VALUES ($1,$2,$3,$4)`,
      [actor, action, target, details]);
  } catch (e) {
    console.warn("audit failed", e);
  }
}
export async function listAudit(f: { limit: number; offset: number; actor?: string; action?: string; target?: string }) {
  const where: string[] = []; const vals: unknown[] = [];
  if (f.actor) { vals.push(`%${f.actor}%`); where.push(`actor_email ILIKE $${vals.length}`); }
  if (f.action) { vals.push(`%${f.action}%`); where.push(`action ILIKE $${vals.length}`); }
  if (f.target) { vals.push(`%${f.target}%`); where.push(`target ILIKE $${vals.length}`); }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (await pool.query(`SELECT count(*)::int AS n FROM platform_audit_log ${w}`, vals)).rows[0].n;
  vals.push(f.limit, f.offset);
  const rows = (await pool.query(
    `SELECT id, actor_email, action, target, details, created_at FROM platform_audit_log ${w}
     ORDER BY id DESC LIMIT $${vals.length - 1} OFFSET $${vals.length}`, vals)).rows;
  return { total, rows };
}

export async function dbHealthy(): Promise<boolean> {
  try { await pool.query("SELECT 1"); return true; } catch { return false; }
}
