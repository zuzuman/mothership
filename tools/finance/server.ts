// Finance tool: FIN-1 to FIN-7. API only; the mothership renders it.
import { createTool, withViews } from "../lib/tool.js";
import { fin1 } from "./fin1-collections.js";
import { fin2 } from "./fin2-cash.js";
import { fin3 } from "./fin3-close.js";
import { fin4 } from "./fin4-kpis.js";
import { fin5 } from "./fin5-software.js";
import { fin6 } from "./fin6-renewals.js";
import { fin7 } from "./fin7-forecast.js";
import { views } from "./views.js";
import { startDailyRun } from "./daily-run.js";

export const app = createTool({
  id: "finance", name: "Finance", team: "finance", icon: "finance", owner: "{VP Finance}", port: 4210,
  description: "Collections, cash matching, month-end close, board KPIs, software spend, renewal invoicing and the forecast. Rules decide, AI drafts and reads messy text, people approve.",
  summary: { source: "/fin1/summary", items: [{ key: "to_chase", label: "Left to chase", format: "currency" }, { key: "looks_paid", label: "Cash already received", format: "currency" }, { key: "ready_to_send", label: "In today's batch" }] },
  processes: withViews([fin1, fin2, fin3, fin4, fin5, fin6, fin7], views),
});

startDailyRun();
