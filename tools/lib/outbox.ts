// The outbox: what the tools would send or post, written as files until the mail and accounting
// systems are connected (dry run). One folder per day under DATA_DIR/outbox (git-ignored).
// .eml files open in any mail client; the QuickBooks list is a CSV finance can import or key in.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dataDir } from "./data/files.js";

export const outboxDir = (day: string) => path.join(process.env.OUTBOX_DIR ?? path.join(dataDir(), "outbox"), day);
/** The outbox itself is always files; lib/actions decides whether a message really goes out (mailProvider()). */
export const outboxMode = () => "dry run: files only";

const safe = (s: string) => s.replace(/[^\w.-]+/g, "_").slice(0, 80);

export function writeEmail(day: string, name: string, m: { to: string; subject: string; body: string; from?: string; cc?: string; headers?: Record<string, string> }) {
  const dir = outboxDir(day);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${safe(name)}.eml`);
  const head = [`From: ${m.from ?? "Ledgerline Billing <billing@ledgerline.com>"}`, `To: ${m.to}`, ...(m.cc ? [`Cc: ${m.cc}`] : []), `Subject: ${m.subject}`, `Date: ${new Date().toUTCString()}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "X-Ledgerline-Dry-Run: yes", ...Object.entries(m.headers ?? {}).map(([k, v]) => `${k}: ${v}`)];
  writeFileSync(file, `${head.join("\r\n")}\r\n\r\n${m.body.replace(/\r?\n/g, "\r\n")}\r\n`);
  return file;
}

export function appendCsv(day: string, name: string, header: string[], rows: (string | number)[][]) {
  const dir = outboxDir(day);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const q = (v: string | number) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  if (!existsSync(file)) writeFileSync(file, `${header.join(",")}\n`);
  appendFileSync(file, rows.map((r) => r.map(q).join(",")).join("\n") + (rows.length ? "\n" : ""));
  return file;
}

export function writeText(day: string, name: string, text: string) {
  const dir = outboxDir(day);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), text);
  return path.join(dir, name);
}

/** Write a dry-run file. A folder the tool cannot write (a read-only mount) is a failed send with the reason, never an
 *  exception: the senders promise to report, and a throw here used to end as a bare 500 on Approve. */
export function tryOutbox(write: () => string): { file: string; error: string } {
  try { return { file: write(), error: "" }; } catch (e) {
    return { file: "", error: `could not write the outbox file (${String((e as Error)?.message ?? e).slice(0, 200)}): give the tool a writable OUTBOX_DIR` };
  }
}

export function listOutbox(day: string) {
  const dir = outboxDir(day);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((f) => ({ file: f, bytes: readFileSync(path.join(dir, f)).length }));
}
