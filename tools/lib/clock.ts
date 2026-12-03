// Business-hours clock. Data room timestamps are US Central wall-clock time
// ("YYYY-MM-DD HH:MM:SS"); we keep them as wall-clock and never shift zones,
// so 17:30 in a file means 17:30 in Chicago. Hours come from config.
export interface Hours { start: number; end: number; days: number[] } // days: 1=Mon..7=Sun
export const DEFAULT_HOURS: Hours = { start: 8, end: 17, days: [1, 2, 3, 4, 5] };

export const parse = (s: string) => new Date(`${s.replace(" ", "T").slice(0, 19)}Z`);
export const fmt = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ");
const dow = (d: Date) => ((d.getUTCDay() + 6) % 7) + 1;
const hourOf = (d: Date) => d.getUTCHours() + d.getUTCMinutes() / 60;

export function isWorking(d: Date, h = DEFAULT_HOURS) { return h.days.includes(dow(d)) && hourOf(d) >= h.start && hourOf(d) < h.end; }
export const isAfterHours = (s: string, h = DEFAULT_HOURS) => !isWorking(parse(s), h);

/** Business hours elapsed between two wall-clock timestamps. */
export function businessHoursBetween(a: string, b: string, h = DEFAULT_HOURS) {
  const end = parse(b);
  let t = parse(a), mins = 0;
  if (end <= t) return 0;
  while (t < end) {
    if (isWorking(t, h)) mins++;
    t = new Date(t.getTime() + 60000);
    if (mins > 60 * 24 * 60) break; // safety for very long spans
  }
  return mins / 60;
}
/** Wall-clock moment when `hours` business hours have passed after `start`. */
export function addBusinessHours(start: string, hours: number, h = DEFAULT_HOURS): string {
  let t = parse(start), left = hours * 60;
  while (left > 0) { t = new Date(t.getTime() + 60000); if (isWorking(t, h)) left--; }
  return fmt(t);
}
/** Next moment the team is at work (start itself if already in hours). */
export function nextWorking(start: string, h = DEFAULT_HOURS): string {
  let t = parse(start);
  for (let i = 0; i < 60 * 24 * 8 && !isWorking(t, h); i++) t = new Date(t.getTime() + 60000);
  return fmt(t);
}
export const daysBetween = (a: string, b: string) => Math.round((new Date(b.slice(0, 10)).getTime() - new Date(a.slice(0, 10)).getTime()) / 864e5);
export const addDays = (d: string, n: number) => new Date(new Date(d.slice(0, 10)).getTime() + n * 864e5).toISOString().slice(0, 10);
export const monthOf = (d: string) => d.slice(0, 7);
export const addMonths = (ym: string, n: number) => { const [y, m] = ym.split("-").map(Number); const d = new Date(Date.UTC(y, m - 1 + n, 1)); return d.toISOString().slice(0, 7); };
