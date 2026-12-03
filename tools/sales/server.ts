// Sales tool: SAL-1 to SAL-6. API only; the mothership renders it.
import { createTool, withViews } from "../lib/tool.js";
import { views } from "./views.js";
import { sal2, sal3, sal4, sal5, sal6 } from "./pipeline.js";
import { sal1 } from "./sal1-leads.js";

export const app = createTool({
  id: "sales", name: "Sales", team: "sales", icon: "sales", owner: "{Head of Sales}", port: 4220,
  description: "Inbound lead routing, outbound targets, demo prep, quotes, pipeline review and win/loss, on HubSpot data. Rules route and score, AI reads and drafts, reps decide and send.",
  summary: { source: "/sal5/summary", items: [{ key: "weighted", label: "Weighted pipeline", format: "currency" }, { key: "at_risk", label: "Deals at risk" }, { key: "open", label: "Open deals" }] },
  processes: withViews([sal1, sal2, sal3, sal4, sal5, sal6], views),
});
