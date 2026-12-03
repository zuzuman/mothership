// Automatic alerts to account managers, on by default (Settings: cs3_red_alerts, cs5_expansion_alerts):
//   CS-3  an account turned red: its health is below the red line now and was not red 30 days ago
//   CS-5  an account is ready to expand: at or over its seats, or asking about features of the next plan
// Each alert goes once per account and spell (a red month, a renewal term) through lib/actions notify: a Slack
// message or an email to the account manager, or a file in the outbox until those are set up. Checked every hour,
// so a restart or a data refresh never loses one; "Run now" on the CS-3 page runs it at once.
import type { Hono } from "hono";
import { notify } from "../lib/actions/index.js";
import { actionLog } from "../lib/actions/log.js";
import { addDays } from "../lib/clock.js";
import { data } from "../lib/data/hub.js";
import { health, nextSteps } from "../lib/health.js";
import { person } from "../lib/people.js";
import { cfg, type ToolEnv } from "../lib/platform.js";
import { every } from "../lib/schedule.js";

const on = (key: string) => String(cfg(key) ?? "auto") === "auto";
const usd = (n: number | null | undefined) => `$${Math.round(n ?? 0).toLocaleString("en-US")}`;

/** CS-3: accounts that turned red since last month. */
export async function redAlerts() {
  if (!on("cs3_red_alerts")) return { sent: 0, note: "switched off (cs3_red_alerts)" };
  const hub = await data();
  let sent = 0, skipped = 0;
  for (const c of hub.customers.filter((x) => x.status === "active")) {
    const now = await health(hub, c.customer_id, hub.asOf);
    if (now.band !== "red") continue;
    const before = await health(hub, c.customer_id, addDays(hub.asOf, -30));
    if (before.band === "red") continue;
    const am = await person(c.owner ?? "");
    if (!am) { skipped++; continue; }
    const steps = await nextSteps(hub, c.customer_id, now);
    const why = now.reasons.filter((r) => r.points < 0).slice(0, 3).map((r) => `${r.factor} ${r.points}: ${r.detail}`).join("; ");
    const r = await notify({
      process: "CS-3", title: `${c.name} turned red (health ${now.score}/100)`,
      text: `Was ${before.score} 30 days ago. ${why}. ARR ${usd(c.acv)}, renews ${c.renewal_date}.${steps[0] ? ` First step: ${steps[0].step}` : ""}`,
      to: [{ name: am.name, email: am.email, phone: am.phone }], once: `cs3-red:${c.customer_id}:${hub.asOf.slice(0, 7)}`,
      link: `/production/customer.html?id=${encodeURIComponent(c.customer_id)}`, ref: c.customer_id,
    });
    if (r.length) sent++;
  }
  return { sent, skipped };
}

/** CS-5: accounts ready to expand, once per renewal term. */
export async function expansionAlerts(expansion: () => Promise<any[]>) {
  if (!on("cs5_expansion_alerts")) return { sent: 0, note: "switched off (cs5_expansion_alerts)" };
  let sent = 0, skipped = 0;
  for (const a of await expansion()) {
    const am = await person(a.owner ?? "");
    if (!am) { skipped++; continue; }
    const r = await notify({
      process: "CS-5", title: `${a.customer_name} may be ready to expand`,
      text: `${a.signals.join("; ")}.${a.estimated_expansion_arr ? ` About ${usd(a.estimated_expansion_arr)} more ARR a year.` : ""} Renews ${a.renewal_date ?? "at the next renewal"}.`,
      to: [{ name: am.name, email: am.email, phone: am.phone }], once: `cs5-expansion:${a.customer_id}:${a.renewal_date ?? ""}`,
      link: `/production/customer.html?id=${encodeURIComponent(a.customer_id)}`, ref: a.customer_id,
    });
    if (r.length) sent++;
  }
  return { sent, skipped };
}

export function registerCsAlerts(app: Hono<ToolEnv>, deps: { expansion: () => Promise<any[]> }) {
  const run = async () => ({ red: await redAlerts(), expansion: await expansionAlerts(deps.expansion) });
  every("cs-alerts", "CS-3", 60, run);
  app.post("/cs3/alerts/run", async (c) => c.json(await run()));
  app.get("/cs3/alerts", async (c) => c.json([...(await actionLog({ process: "CS-3", limit: 100 })), ...(await actionLog({ process: "CS-5", limit: 100 }))].sort((a, b) => b.at.localeCompare(a.at))));
}

export const CS_ALERT_CONFIG = [
  { key: "cs3_red_alerts", label: "CS-3: tell the account manager when an account turns red", type: "select", default: "auto", options: [{ value: "auto", label: "By itself (checked every hour)" }, { value: "off", label: "Off" }] },
  { key: "cs5_expansion_alerts", label: "CS-5: tell the account manager when an account is ready to expand", type: "select", default: "auto", options: [{ value: "auto", label: "By itself (checked every hour)" }, { value: "off", label: "Off" }] },
];
