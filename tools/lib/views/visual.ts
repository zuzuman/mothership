// Helpers for building the visual blocks (contract.ts, Visual) in each tool's views.ts. A visual must never break
// an item: numbers are made finite, empty inputs give no block, dates are read as the wall-clock strings the tools
// write ("2026-10-31 08:23").
import type { Visual } from "./contract.js";

export type V = Visual;

/** A finite number (NaN, Infinity, null and text become `d`). */
export const num = (x: unknown, d = 0) => { const v = Number(x); return Number.isFinite(v) ? v : d; };
/** Keep only the blocks that were built (falsy entries dropped). */
export const visuals = (...vs: (V | null | undefined | false | "")[]): V[] => vs.filter(Boolean) as V[];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ms = (d: string) => Date.parse(`${String(d).slice(0, 10)}T00:00:00Z`);

/** Whole days from b to a (a later = positive). */
export const daysBetween = (a: string, b: string) => {
  const d = Math.round((ms(a) - ms(b)) / 86400000);
  return Number.isFinite(d) ? d : 0;
};
/** "2026-10-31" + n days. */
export const addDays = (d: string, n: number) => {
  const t = new Date(ms(d));
  if (Number.isNaN(t.getTime())) return "";
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
/** "Sat 31 Oct" from a date, with " · 08:23" when the stamp has a time. Empty in, empty out. */
export function when(stamp: string | null | undefined) {
  const s = String(stamp ?? "");
  const t = new Date(ms(s));
  if (!s || Number.isNaN(t.getTime())) return s;
  const time = /\d{2}:\d{2}/.exec(s.slice(10))?.[0];
  return `${DAYS[t.getUTCDay()]} ${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]}${time ? ` · ${time}` : ""}`;
}
/** "Oct" from "2026-10" or "2026-10-31". */
export const monthName = (m: string) => MONTHS[Number(String(m).slice(5, 7)) - 1] ?? String(m);
/** "in 3 days", "today", "2 days ago" against the as-of date. */
export function relDays(d: string, asOf: string) {
  const n = daysBetween(d, asOf);
  return n === 0 ? "today" : n > 0 ? `in ${n} day${n === 1 ? "" : "s"}` : `${-n} day${n === -1 ? "" : "s"} ago`;
}
/** "Now" in the data's world ("2026-10-31 14:05"), set by the views before each map(): a clock can mark a passed
 *  deadline late. Empty outside a build. Stamps compare as text ("YYYY-MM-DD HH:MM"). */
let NOW = "";
export const setNow = (stamp: string) => { NOW = stamp; };
export const now = () => NOW;
/** The stamp has passed (false when there is no clock or no stamp). */
export const passed = (stamp: string | null | undefined) => Boolean(NOW && stamp && String(stamp) < NOW.slice(0, String(stamp).length));

/** A health score as a waterfall: start, each factor's points, the score. Red under 50, amber under 70. */
export function healthWaterfall(start: number, reasons: { factor: string; points: number; detail?: string }[], title = "How the score is built"): V | null {
  const steps = (reasons ?? []).filter((r) => num(r.points) !== 0).map((r) => ({ label: cap(r.factor), value: num(r.points), note: r.detail ?? "" }));
  if (!steps.length) return null;
  return { type: "waterfall", title, sub: "red under 50, amber under 70", start: { label: "Every account starts at", value: num(start, 75) }, steps, end: "Health now", format: "number", max: 100,
    bands: [{ label: "red", to: 50, tone: "red" }, { label: "amber", to: 70, tone: "yellow" }, { label: "green", to: 100, tone: "green" }] };
}

export const cap = (s: string) => String(s ?? "").replace(/^./, (c) => c.toUpperCase());
