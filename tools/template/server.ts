// Starter for a new process tool. Copy this folder, rename, then:
//   1. add the folder to "include" in tsconfig.json and to TOOLS in dev.mjs
//   2. add tools/docker-compose.<name>.yml (copy docker-compose.operations.yml, change name, port, TOOL_URL_*)
//   3. ./scripts/up.sh --build   (the mothership discovers it; no mothership change needed)
// Everything shared is in lib/: data() for every dataset, links()/customerContext()
// for the same customer across systems, aiJson() for LLM calls with a rules
// fallback, ctx.withDecisions()/decisionActions() for human review, cfg() for settings.
import { z } from "zod";
import { data } from "../lib/data/hub.js";
import { aiJson } from "../lib/llm.js";
import { cfg } from "../lib/platform.js";
import { createTool, decisionActions, decisionColumn, type ProcessDef } from "../lib/tool.js";

const Summary = z.object({ summary: z.string() });

const example: ProcessDef = {
  id: "EX-1", title: "Example process",
  description: "What it does, for whom, and what stays with a person.",
  config: [{ key: "ex_limit", label: "EX-1: rows to show", type: "number", default: 50 }],
  sections: [
    { type: "kpis", source: "/ex1/summary", items: [{ key: "customers", label: "Active customers" }] },
    { type: "table", title: "Customers", source: "/ex1/rows", rowKey: "customer_id", columns: [{ key: "name", label: "Customer" }, { key: "plan", label: "Plan" }, { key: "acv", label: "ARR", format: "currency" }, decisionColumn],
      rowActions: [{ label: "Summarise (AI)", method: "POST", path: "/ex1/summarise/{customer_id}", result: "text" }, ...decisionActions("EX-1", "customer_id")] },
  ],
  register(app, ctx) {
    app.get("/ex1/summary", async (c) => c.json({ customers: (await data()).customers.filter((x) => x.status === "active").length }));
    app.get("/ex1/rows", async (c) => c.json(await ctx.withDecisions("EX-1", (await data()).customers.slice(0, Number(cfg("ex_limit") ?? 50)), (r) => r.customer_id)));
    app.post("/ex1/summarise/:id", async (c) => {
      const cust = (await data()).customer(c.req.param("id"));
      if (!cust) return c.json({ error: "not found" }, 404);
      const r = await aiJson({ process: "EX-1", user: c.get("user"), schema: Summary, system: "Summarise this customer in one sentence.", input: cust, fallback: () => ({ summary: `${cust.name}: ${cust.plan}, ${cust.seats} seats.` }) });
      return c.json({ ...r.data, written_by: r.source === "llm" ? r.model : "rules" });
    });
  },
};

export const app = createTool({ id: "template", name: "Template", team: "operations", icon: "tool", owner: "", port: 4300, description: "Starter tool.", processes: [example] });
