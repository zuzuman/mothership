// Builds a department tool from its process modules: the manifest the
// mothership renders, the standard endpoints (health, data sources, reload,
// decisions) and the HTTP server.
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { links } from "./context.js";
import { connectorStatus, data, inspectAll, reload, testConnections } from "./data/hub.js";
import { docSource } from "./data/files.js";
import { lastSyncResult, storeOn, storeVersion, syncStatus } from "./data/warehouse.js";
import { filesFor, processesUsing, ROOM_FILES } from "./data/room-map.js";
import { aiJson, aiLog, aiProvider, aiProviders, aiRequest, plainReason } from "./llm.js";
import { CATALOG } from "./views/catalog.js";
import { archiveSkill, initSkills, saveSkill, SkillInput, skills, SKILL_TEMPLATES } from "./skills.js";
import { z } from "zod";
import { mountPlatform, platformHealth, setManifestResolver, type ToolEnv, type ToolUser } from "./platform.js";
import { OWNER_FIELDS, ownerText, processOwner } from "./owners.js";
import { COVERAGE_FIELDS, measure } from "./coverage.js";
import { dbConnected, decide, decisions, type Decision } from "./store.js";
import { mountViews, URGENCY_FIELDS, type InsightDef, type PanelsFn, type WorkDef } from "./views/work.js";
import { actionLog, NOTIFY_FIELDS } from "./actions/index.js";
import { jobs, runNow } from "./schedule.js";
import { listOutbox } from "./outbox.js";

export interface ProcessDef {
  id: string;                 // "FIN-1"
  title: string;              // tab title
  description?: string;
  /** Show this page only to these roles / teams (admins see everything). The tool still enforces access itself. */
  roles?: string[]; teams?: string[];
  sections: any[];            // manifest UI sections (TOOL_CONTRACT.md)
  config?: any[];
  policies?: any[];
  exports?: string[];
  register(app: Hono<ToolEnv>, ctx: ToolCtx): void;
  /** Work items this process puts on Today / Boards / Knowledge (lib/views). */
  work?: WorkDef<any>[];
  /** Cards this process puts on Insights. */
  insights?: InsightDef[];
  /** Blocks this process adds to the customer profile. */
  panels?: PanelsFn;
  /** Extra endpoints the views need (e.g. new AI actions). */
  routes?: (app: Hono<ToolEnv>) => void;
  /**
   * A page the team works in (forms that start work: search prospects, import a list, onboard a new hire...).
   * Unlike the engine console it is open to the team, linked from the Processes page as tool.html?id=<tool>&page=<id>-work.
   */
  workspace?: { title: string; link?: string; description?: string; roles?: string[]; teams?: string[]; sections: any[] };
}
export interface ToolDef {
  id: string; name: string; description: string; team: string; icon: string; owner: string; port: number;
  processes: ProcessDef[]; summary?: { source: string; items: any[] }; config?: any[]; openToAllTeams?: boolean; exports?: string[]; extraPages?: any[];
  /** Hide the "Data sources" page (tools that do not read company data, e.g. Software Requests). */
  hideDataPage?: boolean;
  /** Page titles without the process id prefix. */
  plainTitles?: boolean;
  /** Paths a visitor without an account may call through the mothership's /api/public/<tool>/... (forms behind a link token). */
  public?: string[];
}
export interface ToolCtx {
  tool: string;
  /** Merge saved decisions into items: adds decision, decision_note, decided_by, decided_at. */
  withDecisions<T extends object>(process: string, items: T[], key: (t: T) => string): Promise<(T & { decision: string; decision_note: string; decided_by: string; decided_at: string })[]>;
  decide(process: string, key: string, user: ToolUser, status: string, note?: string, payload?: any): Promise<Decision>;
}

export const q = (c: any, k: string, d = "") => String(c.req.query(k) ?? d);
export const qn = (c: any, k: string, d: number) => { const v = Number(c.req.query(k)); return Number.isFinite(v) && c.req.query(k) !== undefined && c.req.query(k) !== "" ? v : d; };

/** Standard decision buttons for a row (stored via PATCH /decisions/:process/:key). */
export function decisionActions(process: string, keyField: string, opts: { approve?: string; reject?: string; hold?: string; extra?: any[]; roles?: string[]; editField?: { key: string; label: string; from: string } } = {}) {
  const path = `/decisions/${process}/{${keyField}}`;
  const pending = { field: "decision", in: ["", "pending"] };
  const a: any[] = [];
  if (opts.editField) a.push({ label: opts.approve ?? "Approve", variant: "primary", method: "PATCH", path, when: pending, roles: opts.roles, fields: [{ key: "payload_text", label: opts.editField.label, type: "textarea", from: opts.editField.from, rows: 8 }, { key: "note", label: "Note", type: "text" }], body: { status: "approved" }, successMessage: "Approved" });
  else a.push({ label: opts.approve ?? "Approve", variant: "primary", method: "PATCH", path, body: { status: "approved" }, when: pending, roles: opts.roles, successMessage: "Approved" });
  a.push({ label: opts.reject ?? "Reject", variant: "danger", method: "PATCH", path, body: { status: "rejected" }, when: pending, roles: opts.roles, fields: [{ key: "note", label: "Why? (used to improve the rules)", type: "textarea", required: true }], successMessage: "Recorded" });
  if (opts.hold !== undefined) a.push({ label: opts.hold || "Hold", method: "PATCH", path, body: { status: "held" }, when: pending, roles: opts.roles, fields: [{ key: "note", label: "Reason", type: "text", required: true }], successMessage: "On hold" });
  a.push(...(opts.extra ?? []));
  a.push({ label: "Undo decision", method: "PATCH", path, body: { status: "pending" }, when: { field: "decision", notIn: ["", "pending"] }, roles: opts.roles, successMessage: "Back to pending" });
  return a;
}
export const decisionColumn = { key: "decision", label: "Decision", badge: { "": "", pending: "yellow", approved: "green", rejected: "red", held: "purple", sent: "green", done: "green" }, labels: { "": "to review" } };

/** Views (work items, insights, panels) defined next to the engines, per process id. */
export type ViewsOf = Partial<Record<string, Pick<ProcessDef, "work" | "insights" | "panels" | "routes">>>;
export const withViews = (processes: ProcessDef[], views: ViewsOf): ProcessDef[] => processes.map((p) => ({ ...p, ...(views[p.id] ?? {}) }));

/** Build the tool's HTTP app without listening (used by tests). */
/** ENABLED_PROCESSES=FIN-1,FIN-2 shows only those processes (plus the customer page and assistant). Empty = all. */
export const enabledProcesses = () => (process.env.ENABLED_PROCESSES ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
const ALWAYS = ["OPS-3", "AI-1"];
function focus(def: ToolDef): ToolDef {
  const on = enabledProcesses();
  if (!on.length) return def;
  const processes = def.processes.filter((p) => on.includes(p.id) || ALWAYS.includes(p.id));
  const src = /^\/([a-z]+)(\d+)\//.exec(def.summary?.source ?? "");
  const summaryOn = src ? processes.some((p) => p.id === `${src[1].toUpperCase()}-${src[2]}`) : processes.length > 0;
  return { ...def, processes, summary: summaryOn ? def.summary : undefined };
}

export function buildTool(full: ToolDef) {
  const def = focus(full);
  const app = new Hono<ToolEnv>();
  // Anything unexpected comes back as JSON with the reason, which the reader shows, not a bare "Internal Server Error".
  app.onError((e, c) => {
    if (e instanceof HTTPException) return e.getResponse();
    console.error(`[${def.id}] ${c.req.method} ${c.req.path}:`, e);
    return c.json({ error: String((e as Error)?.message ?? e).slice(0, 300) }, 500);
  });
  const ctx: ToolCtx = {
    tool: def.id,
    async withDecisions(process, items, key) {
      const d = await decisions(def.id, process);
      return items.map((i) => { const x = d.get(key(i)); return { ...i, decision: x?.status ?? "", decision_note: x?.note ?? "", decided_by: x?.decided_by ?? "", decided_at: x?.decided_at ? String(x.decided_at) : "" }; });
    },
    decide: (process, key, user, status, note = "", payload = {}) => decide({ tool: def.id, process, item_key: key, status, note, payload, decided_by: user.sub }),
  };

  const ids = def.processes.map((p) => p.id);
  const prefix = ids[0]?.split("-")[0] ?? "";
  const manifest = {
    id: def.id, name: def.name, description: def.description, version: "3.0.0",
    processId: ids.length > 1 ? `${prefix}-${ids[0].split("-")[1]}…${ids.at(-1)!.split("-")[1]}` : ids[0] ?? "",
    team: def.team, allowedRoles: ["admin", "lead", "member"], icon: def.icon, owner: def.owner, openToAllTeams: def.openToAllTeams ?? false,
    llm: { enabled: true, defaultModel: "local-mock" },
    exports: [...(def.exports ?? []), ...def.processes.flatMap((p) => p.exports ?? [])],
    public: def.public ?? [],
    policies: [
      { method: "POST", path: "/data/reload", roles: ["admin", "lead"] },
      { method: "POST", path: "/data/test-connections", roles: ["admin", "lead"] },
      { method: "POST", path: "/ai/test", roles: ["admin", "lead"] },
      { method: "PUT", path: "/skills/:id", roles: ["admin", "lead"] },
      { method: "POST", path: "/skills/:id/archive", roles: ["admin", "lead"] },
      { method: "POST", path: "/skills/test", roles: ["admin", "lead"] },
      { method: "POST", path: "/jobs/*", roles: ["admin", "lead"] },
      ...def.processes.flatMap((p) => p.policies ?? []),
    ],
    summary: def.summary,
    // Work-centred views (lib/views): the mothership merges these across tools.
    views: {
      work: def.processes.some((p) => p.work?.length),
      insights: def.processes.some((p) => p.insights?.length),
      // The customer page is always on, so its panels come from every process, focus or not.
      panels: full.processes.some((p) => p.panels),
      kinds: def.processes.flatMap((p) => (p.work ?? []).map((w) => w.kind)),
      // Plain-language list for the Processes page (lib/views/catalog.ts).
      processes: def.processes.filter((p) => CATALOG[p.id]).map((p) => ({
        id: p.id, title: p.title, ...CATALOG[p.id],
        ...(p.workspace ? { link: { href: `tool.html?id=${def.id}&page=${p.id.toLowerCase()}-work`, label: p.workspace.link ?? p.workspace.title } } : {}),
        kinds: (p.work ?? []).map((w) => w.kind.kind),
        boards: [...new Set((p.work ?? []).map((w) => w.kind.board?.id).filter(Boolean))],
        insights: (p.insights ?? []).map((i) => i.title),
        knowledge: (p.work ?? []).some((w) => w.kind.knowledge),
        // The data room files it uses: the brief's list, what the tool also reads, and what it does not use yet.
        files: filesFor(p.id),
      })),
    },
    config: {
      roles: ["admin", "lead"],
      fields: [
        { key: "model", label: "AI model", type: "select", default: "fast", options: ["fast", "smart", "fast-gemini", "smart-gemini", "local-mock"], help: "fast: quick everyday drafting (Claude Haiku, then Gemini Flash). smart: longer analyses (Claude Sonnet, then Gemini Pro). local-mock: test answers, no key needed. If no AI key works, the rules answer and the screen says so." },
        ...NOTIFY_FIELDS,
        ...OWNER_FIELDS,
        ...COVERAGE_FIELDS,
        ...URGENCY_FIELDS,
        ...(def.config ?? []), ...def.processes.flatMap((p) => p.config ?? []),
      ],
    },
    ui: {
      pages: [
        // Per-process pages are the engine console: admins only. People work in
        // Today, Boards, Customers, Insights and Knowledge instead.
        ...def.processes.map((p) => ({ id: p.id.toLowerCase(), title: def.plainTitles ? p.title : `${p.id} ${p.title}`, description: p.description, sections: p.sections, roles: def.plainTitles ? p.roles : ["admin"], teams: p.teams })),
        // Team workspaces: the forms a team uses to start work (open to the owning team, not admin-only).
        ...def.processes.filter((p) => p.workspace).map((p) => ({ id: `${p.id.toLowerCase()}-work`, title: p.workspace!.title, description: p.workspace!.description, sections: p.workspace!.sections, roles: p.workspace!.roles ?? ["admin", "lead", "member"], teams: p.workspace!.teams ?? [def.team], workspace: true })),
        ...(def.extraPages ?? []),
        ...(def.hideDataPage ? [] : [{
          id: "data", title: "Data sources",
          description: "Where each dataset comes from (live API or data room file), which columns mapped, and how well records link to customers.",
          sections: [
            { type: "kpis", source: "/data/sources", path: "summary", items: [{ key: "as_of", label: "Data as of", format: "text" }, { key: "room_files", label: "Data room files" }, { key: "missing", label: "Not in the data room", tone: "coral" }, { key: "api_sources", label: "Live API sources", tone: "green" }] },
            { type: "table", title: "Connectors", source: "/data/sources", path: "connectors", search: false, detail: false, columns: [{ key: "connector", label: "System" }, { key: "mode", label: "Mode", badge: { "live API": "green", files: "" } }] },
            { type: "table", title: "Datasets", source: "/data/sources", path: "datasets", pageSize: 30, columns: [{ key: "entity", label: "Dataset" }, { key: "file", label: "File", format: "code" }, { key: "system", label: "System" }, { key: "source", label: "Source", badge: { room: "green", api: "green", sample: "yellow", missing: "red" } }, { key: "rows", label: "Rows", format: "number" }, { key: "missing_count", label: "Unmapped fields", format: "number" }, { key: "relinked", label: "Ids mapped", format: "number" }, { key: "unlinked", label: "Unlinked rows", format: "number" }], detail: { title: "{entity}", blocks: [{ path: "", fields: ["file", "system", "source", "rows", "missing", "extra"] }, { title: "Column mapping", path: "mapped", format: "json" }] } },
            { type: "table", title: "Customer linking across systems", description: "Share of records the resolver tied to a customer, and how.", source: "/data/sources", path: "links", search: false, detail: false, columns: [{ key: "dataset", label: "Records" }, { key: "total", label: "Total", format: "number" }, { key: "matched", label: "Linked", format: "number" }, { key: "rate", label: "Link rate", format: "percent" }, { key: "methods", label: "By method" }] },
            { type: "action", title: "Reload data", label: "Reload", description: "Re-reads the live systems and the placeholder data (platform/data/room). Use after changing files or keys.", method: "POST", path: "/data/reload", result: "toast", successMessage: "Reloaded", roles: ["admin", "lead"], refresh: "all" },
          ],
        }]),
      ],
    },
  };

  mountPlatform(app, manifest);
  // Owners are roles in the code ("{VP Finance}"); the manifest the mothership reads carries the names HR has today.
  let resolved: { stamp: string; m: any } | null = null;
  setManifestResolver(async (m) => {
    const hub = await data();
    const stamp = `${hub.loadedAt}|${platformHealth().config_version}`;
    if (resolved?.stamp === stamp) return resolved.m;
    const out = {
      ...m,
      owner: ownerText(hub, m.owner).text,
      views: m.views && {
        ...m.views,
        processes: (m.views.processes ?? []).map((p: any) => {
          const o = processOwner(hub, p.id, p.owner ?? "");
          return { ...p, owner: o.text, owners: o.people };
        }),
      },
    };
    resolved = { stamp, m: out };
    return out;
  });
  // "?fresh=1" (or header X-AI-Fresh: 1) skips the AI answer cache for this request (Regenerate).
  app.use("*", async (c, next) => aiRequest.run({ fresh: c.req.header("X-AI-Fresh") === "1" || c.req.query("fresh") === "1" }, next));
  app.get("/ai/status", (c) => {
    const log = aiLog();
    const recent = log.filter((l) => !l.cached).slice(-200);
    return c.json({ ...aiProvider(), providers: aiProviders().map((p) => ({ kind: p.kind, model: p.model })), recent: { calls: recent.length, answered: recent.filter((l) => l.source === "llm").length, last_error: plainReason(recent.filter((l) => l.error).at(-1)?.error ?? "") }, log: log.slice(-50) });
  });
  // Team skills: list for everyone in the team; write for leads and admins (policies above).
  initSkills(def.id);
  app.get("/skills", async (c) => c.json({
    skills: await skills(), templates: SKILL_TEMPLATES,
    kinds: def.processes.flatMap((p) => (p.work ?? []).map((w) => ({ kind: w.kind.kind, label: w.kind.plural, process: p.id }))),
  }));
  app.put("/skills/:id", async (c) => {
    const id = c.req.param("id").replace(/[^a-z0-9-]/gi, "").slice(0, 60);
    if (!id) return c.json({ error: "bad skill id" }, 400);
    const p = SkillInput.safeParse(await c.req.json().catch(() => ({})));
    if (!p.success) return c.json({ error: p.error.issues.map((i) => `${i.path.join(".") || "skill"}: ${i.message}`).join("; ") }, 400);
    return c.json(await saveSkill(id, p.data, c.get("user")));
  });
  app.post("/skills/:id/archive", async (c) => ((await archiveSkill(c.req.param("id"), c.get("user"))) ? c.json({ ok: true }) : c.json({ error: "not found" }, 404)));
  // One tiny call per provider, each on its own, so a person can see which AI works.
  app.post("/ai/test", async (c) => {
    const out = [];
    for (const p of aiProviders()) {
      const t = Date.now();
      const r = await aiRequest.run({ fresh: true }, () => aiJson({ process: "TEST", system: "Reply with ok true and the word ready.", input: { ping: 1 }, schema: z.object({ ok: z.boolean(), word: z.string() }), fallback: () => ({ ok: false, word: "" }), maxTokens: 50, only: p.kind }));
      out.push({ provider: p.kind, model: r.source === "llm" ? r.model : p.model, ok: r.source === "llm", ms: Date.now() - t, message: r.source === "llm" ? "answered" : plainReason(String(r.error ?? "")), detail: r.source === "llm" ? "" : String(r.error ?? "").slice(0, 300) });
    }
    return c.json(out);
  });
  app.get("/health", async (c) => {
    const hub = await data().catch(() => null);
    return c.json({ ok: true, db: dbConnected(), data_as_of: hub?.asOf, platform: platformHealth() });
  });
  app.get("/data/sources", async (c) => {
    const hub = await data();
    const L = await links();
    const datasets = hub.reports.map((r) => ({ ...r, missing_count: r.missing.length }));
    return c.json({
      summary: { as_of: hub.asOf, room_files: datasets.filter((d) => d.source === "room").length, missing: datasets.filter((d) => d.source === "missing").length, api_sources: datasets.filter((d) => d.source === "api").length },
      connectors: connectorStatus(), datasets,
      links: Object.entries(L.stats).map(([dataset, s]) => ({ dataset, total: s.total, matched: s.matched, rate: s.total ? s.matched / s.total : 0, methods: Object.entries(s.byMethod).map(([k, v]) => `${k} ${v}`).join(", ") })),
      files: inspectAll(),
      docs: hub.docs().filter((d) => !/readme/i.test(d)).map((name) => ({ name, source: hub.docSources[name] ?? docSource(name) })),
      // Every file of the data room: the live system that replaces it, where it comes from now, and who uses it.
      room: ROOM_FILES.map((f) => {
        const r = f.dataset ? hub.reports.find((x) => x.entity === f.dataset) : undefined;
        const docFrom = f.doc ? hub.docSources[f.path] ?? hub.docSources[f.doc] ?? (docSource(f.path) === "room" || docSource(f.doc) === "room" ? "data room" : "missing") : "";
        const from = r ? (r.source === "api" ? (/derived/i.test(r.system) ? "derived" : "live") : r.source === "room" ? "data room" : "missing") : docFrom === "data room" ? "data room" : docFrom === "missing" ? "missing" : "live";
        return { ...f, from, from_system: r ? (r.source === "api" ? r.system : "") : from === "live" ? docFrom : "", rows: r?.rows ?? null, note: r?.note ?? "", absent: r?.absent ?? [], processes: processesUsing(f.path) };
      }),
      ties: hub.ties,
      process_files: Object.fromEntries(Object.keys(CATALOG).map((id) => [id, filesFor(id)])),
      // Room files no dataset reads (wrong name or columns): fix in lib/data/schema.ts.
      unread: inspectAll().filter((f) => f.source === "room" && /\.csv$/i.test(f.file) && !datasets.some((d) => d.source === "room" && d.file.split(" + ").includes(f.file))).map((f) => f.file),
    });
  });
  app.post("/data/reload", async (c) => { const h = await reload({ full: true }); return c.json({ ok: true, as_of: h.asOf }); });
  // The shared store (lib/data/warehouse.ts): on or off, its version, the last sync this service ran, per-dataset state.
  app.get("/data/store", async (c) => c.json(storeOn() ? { on: true, version: await storeVersion(), last_sync_here: lastSyncResult(), datasets: await syncStatus() } : { on: false, why: process.env.DATABASE_URL ? "DATA_STORE=off" : "no DATABASE_URL: each service loads the data itself" }));
  app.post("/data/test-connections", async (c) => c.json(await testConnections()));
  app.patch("/decisions/:process/:key", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const status = String(b.status ?? "");
    if (!["approved", "rejected", "held", "pending", "sent", "done", "escalated"].includes(status)) return c.json({ error: "unknown status" }, 400);
    const d = await ctx.decide(c.req.param("process"), c.req.param("key"), c.get("user"), status, String(b.note ?? ""), b.payload_text ? { text: b.payload_text } : b.payload ?? {});
    return c.json(d);
  });
  app.get("/decisions/:process", async (c) => c.json([...(await decisions(def.id, c.req.param("process"))).values()]));
  // What this tool sent or changed outside the platform (real or dry run), its background jobs, and today's outbox.
  app.get("/actions/log", async (c) => c.json(await actionLog({ process: c.req.query("process") || undefined, channel: c.req.query("channel") || undefined, limit: Number(c.req.query("limit") ?? 200) })));
  app.get("/jobs", (c) => c.json(jobs()));
  app.post("/jobs/:name/run", async (c) => {
    try { return c.json({ ok: true, result: await runNow(c.req.param("name")) }); } catch (e) { return c.json({ error: String((e as Error).message ?? e) }, 400); }
  });
  app.get("/outbox", (c) => c.json(listOutbox(String(c.req.query("day") ?? new Date().toISOString().slice(0, 10)))));

  for (const p of def.processes) p.register(app, ctx);
  for (const p of def.processes) p.routes?.(app);
  const views = mountViews(app, {
    tool: def.id, team: def.team,
    work: def.processes.flatMap((p) => p.work ?? []),
    insights: def.processes.flatMap((p) => p.insights ?? []),
    panels: full.processes.flatMap((p) => (p.panels ? [p.panels] : [])),
  });
  // Step coverage measured from what ran (lib/coverage.ts): decisions, sends, write-backs, jobs, AI, data sources.
  app.get("/coverage", async (c) => {
    const { items, ran } = await views.allItems(async (path, init = {}) => {
      const r = await app.request(path, { method: init.method ?? "GET", headers: { Authorization: c.req.header("Authorization") ?? "" } });
      return r.json();
    });
    const open = new Map<string, number>();
    for (const i of items) if (i.open) open.set(i.process, (open.get(i.process) ?? 0) + 1);
    const out = [];
    for (const p of full.processes.filter((x) => CATALOG[x.id]?.steps?.length)) out.push(await measure(p.id, { tool: def.id, itemsNow: open.get(p.id) ?? 0, ranNow: ran.has(p.id) }));
    return c.json(out);
  });
  return { app, manifest };
}

/** Build the tool and serve it (skipped under tests). */
export function createTool(def: ToolDef) {
  const { app } = buildTool(def);
  if (process.env.VITEST) return app;
  const port = Number(process.env.PORT ?? def.port);
  data().then((h) => console.log(`[${def.id}] data as of ${h.asOf}: ${h.reports.filter((r) => r.source !== "missing").length}/${h.reports.length} datasets`)).catch((e) => console.error(`[${def.id}] data load failed`, e));
  serve({ fetch: app.fetch, port }, (i) => console.log(`${def.id} on :${i.port}`));
  return app;
}

export const money = (n: number | null | undefined) => Math.round((n ?? 0) * 100) / 100;
export const pct = (a: number, b: number) => (b ? a / b : 0);
export const sum = <T>(xs: T[], f: (x: T) => number | null | undefined) => xs.reduce((s, x) => s + (f(x) ?? 0), 0);
export const groupBy = <T>(xs: T[], f: (x: T) => string) => { const m = new Map<string, T[]>(); for (const x of xs) { const k = f(x); (m.get(k) ?? m.set(k, []).get(k)!).push(x); } return m; };

/** Cache a computation until the data is reloaded. */
const memos = new Map<string, { at: string; v: Promise<any> }>();
export async function memo<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const { data } = await import("./data/hub.js");
  const at = (await data()).loadedAt;
  const hit = memos.get(key);
  if (hit && hit.at === at) return hit.v;
  const v = fn();
  memos.set(key, { at, v });
  return v;
}
