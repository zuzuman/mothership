// Background jobs of a tool: every N minutes, or weekly/daily at a wall-clock time in the company's
// time zone (COMPANY_TZ, default America/Chicago, as the data room). Off under tests and when
// JOBS=off. GET /jobs on every tool lists them with their last run; POST /jobs/:name/run runs one now.
export interface Job { name: string; process: string; when: string; last_run: string; last_result: string; last_error: string; running: boolean; run: () => Promise<unknown> }
const JOBS = new Map<string, Job>();
const tz = () => process.env.COMPANY_TZ || "America/Chicago";
const enabled = () => !process.env.VITEST && String(process.env.JOBS ?? "").toLowerCase() !== "off";

/** Wall-clock parts in the company time zone: day 1=Mon..7=Sun, "HH:MM", "YYYY-MM-DD". */
export function localNow(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz(), weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
  const day = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday) + 1;
  return { day, hm: `${p.hour}:${p.minute}`, date: `${p.year}-${p.month}-${p.day}`, stamp: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}` };
}

/** One record per job and day (runs, last time, last error): what the Processes page measures coverage from. */
export interface JobRun { name: string; process: string; date: string; runs: number; last_at: string; ok: boolean; error: string }
async function recordRun(j: Job, ok: boolean) {
  try {
    const { getRecord, putRecord } = await import("./store.js");
    const date = new Date().toISOString().slice(0, 10), id = `${j.name}|${date}`;
    const prev = await getRecord<JobRun>("jobs", "run", id);
    await putRecord<JobRun>("jobs", "run", id, { name: j.name, process: j.process, date, runs: (prev?.runs ?? 0) + 1, last_at: new Date().toISOString(), ok, error: j.last_error });
  } catch { /* measurement must never stop a job */ }
}
/** Runs of a process's jobs, newest day first. */
export async function jobRuns(process: string): Promise<JobRun[]> {
  const { getRecords } = await import("./store.js");
  return (await getRecords<JobRun>("jobs", "run")).filter((r) => r.process === process).sort((a, b) => b.last_at.localeCompare(a.last_at));
}

async function runJob(j: Job) {
  if (j.running) return { skipped: "already running" };
  j.running = true;
  let ok = false;
  try {
    const r = await j.run();
    j.last_result = typeof r === "string" ? r : JSON.stringify(r ?? "done").slice(0, 300);
    j.last_error = "";
    ok = true;
    return r;
  } catch (e) {
    j.last_error = String((e as Error).message ?? e).slice(0, 300);
    console.warn(`[jobs] ${j.name} failed`, e);
    throw e;
  } finally {
    j.running = false;
    j.last_run = new Date().toISOString();
    await recordRun(j, ok);
  }
}

/** Run fn every `minutes` (first run after one interval). */
export function every(name: string, process: string, minutes: number, fn: () => Promise<unknown>) {
  const j: Job = { name, process, when: `every ${minutes} min`, last_run: "", last_result: "", last_error: "", running: false, run: fn };
  JOBS.set(name, j);
  if (enabled() && minutes > 0) setInterval(() => { runJob(j).catch(() => undefined); }, minutes * 60_000).unref();
  return j;
}

/**
 * Run fn at a wall-clock time: at() returns "HH:MM" (or "" to skip) and days() the weekdays (1=Mon..7=Sun), read
 * on every check so a settings change applies without a restart. Checked every minute; runs once per day.
 */
export function at(name: string, process: string, spec: { at: () => string; days?: () => number[] }, fn: () => Promise<unknown>) {
  const j: Job = { name, process, when: "", last_run: "", last_result: "", last_error: "", running: false, run: fn };
  const describe = () => { const d = spec.days?.() ?? [1, 2, 3, 4, 5, 6, 7]; return spec.at() ? `${d.length === 7 ? "daily" : d.map((x) => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][x - 1]).join(", ")} at ${spec.at()} (${tz()})` : "off"; };
  j.when = describe();
  JOBS.set(name, j);
  let lastDay = "";
  if (enabled()) setInterval(() => {
    j.when = describe();
    const t = spec.at(), now = localNow();
    if (!t || now.hm !== t || lastDay === now.date || !(spec.days?.() ?? [1, 2, 3, 4, 5, 6, 7]).includes(now.day)) return;
    lastDay = now.date;
    runJob(j).catch(() => undefined);
  }, 60_000).unref();
  return j;
}

export const jobs = () => [...JOBS.values()].map(({ run: _run, ...j }) => j);
export async function runNow(name: string) {
  const j = JOBS.get(name);
  if (!j) throw new Error(`no job named ${name}`);
  return runJob(j);
}
