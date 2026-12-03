// Every message sent and every change written to another system, real or dry run, in one log.
// People see it on Data & connections ("Sent and written") and on each tool at GET /actions/log.
import { getRecords, putRecord } from "../store.js";

export type ActionStatus = "sent" | "dry-run" | "failed" | "skipped";
export interface ActionLog {
  id: string; at: string;
  /** Process that acted, e.g. "SAL-1". */
  process: string;
  /** email, slack, sms, hubspot, zendesk, quickbooks, stripe, hubspot-cms */
  channel: string;
  /** Provider or mode: gmail, sendgrid, slack bot, twilio, outbox... */
  via: string;
  target: string;
  summary: string;
  status: ActionStatus;
  /** auto = no person clicked (a switched-on automation); approved = a person approved it; manual = a person ran it. */
  mode: string;
  by: string;
  ref: string;
  error?: string;
  file?: string;
  external_id?: string;
}

let seq = 0;
export async function logAction(a: Omit<ActionLog, "id" | "at">): Promise<ActionLog> {
  const row: ActionLog = { ...a, id: `${Date.now().toString(36)}-${(seq++).toString(36)}`, at: new Date().toISOString() };
  try { await putRecord("actions", "log", row.id, row); } catch (e) { console.warn("[actions] could not log", e); }
  if (row.status === "failed") console.warn(`[actions] ${row.process} ${row.channel} to ${row.target} failed: ${row.error}`);
  return row;
}

export async function actionLog(f: { process?: string; channel?: string; limit?: number } = {}): Promise<ActionLog[]> {
  const rows = (await getRecords<ActionLog>("actions", "log"))
    .filter((r) => (!f.process || r.process === f.process) && (!f.channel || r.channel === f.channel))
    .sort((a, b) => b.at.localeCompare(a.at));
  return rows.slice(0, f.limit ?? 500);
}

/** Run something once per key (notifications, automatic sends): true the first time, false after. */
export async function firstTime(key: string): Promise<boolean> {
  const { getRecord } = await import("../store.js");
  if (await getRecord("actions", "once", key)) return false;
  await putRecord("actions", "once", key, { key, at: new Date().toISOString() });
  return true;
}
