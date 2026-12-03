// Shared contract checks for one tool's views. Each tool gets its own test
// file (tools share module-level state, so one tool per process).
import { expect, it } from "vitest";
import { Insight, KindMeta, Panel, WorkItem } from "../lib/views/contract.js";
import { CATALOG } from "../lib/views/catalog.js";

type App = { request: (path: string, init?: RequestInit) => Response | Promise<Response> };
const json = async (app: App, path: string, init?: RequestInit) => {
  const r = await app.request(path, init);
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
};

export function viewContract(load: () => Promise<{ app: App }>, opts: { customer?: string; expectWork?: boolean; expectInsights?: boolean } = {}) {
  let app: App;
  const get = (p: string) => json(app, p);

  it("serves a manifest that declares its views", async () => {
    app = (await load()).app;
    const m = (await get("/manifest")).body;
    expect(m.views).toBeTruthy();
    for (const k of m.views.kinds) expect(() => KindMeta.parse(k)).not.toThrow();
    // No process page is shown to non-admins (people use the shared views).
    for (const p of m.ui.pages.filter((x: any) => x.id !== "data" && !x.workspace)) if (!m.openToAllTeams) expect(p.roles).toEqual(["admin"]);
    // Team workspaces (forms that start work) are open to their team only, and linked from the Processes page.
    for (const p of m.ui.pages.filter((x: any) => x.workspace)) {
      expect(p.teams?.length, `${p.id} names its team`).toBeGreaterThan(0);
      expect(m.views.processes.some((x: any) => x.link?.href?.endsWith(`page=${p.id}`)), `${p.id} is linked from Processes`).toBe(true);
    }
    // Every process has a plain-language entry for the Processes page (lib/views/catalog.ts).
    const ids: string[] = m.ui.pages.map((p: any) => String(p.id).toUpperCase()).filter((id: string) => /^[A-Z]+-\d+$/.test(id));
    for (const id of ids) {
      expect(CATALOG[id], `${id} is missing from lib/views/catalog.ts`).toBeTruthy();
      expect(m.views.processes.some((p: any) => p.id === id)).toBe(true);
    }
  });

  it("produces valid, unique work items whose kinds are declared", async () => {
    const r = await get("/work/items");
    expect(r.status).toBe(200);
    expect(r.headers.get("X-View-Errors")).toBeNull();
    const items = r.body as any[];
    if (opts.expectWork !== false) expect(items.length).toBeGreaterThan(0);
    const kinds = new Set(((await get("/views/kinds")).body as any[]).map((k) => k.kind));
    const ids = new Set<string>();
    for (const i of items) {
      expect(() => WorkItem.parse(i), `${i.id}`).not.toThrow();
      expect(kinds.has(i.kind), `kind ${i.kind} declared`).toBe(true);
      expect(ids.has(i.id), `duplicate ${i.id}`).toBe(false);
      ids.add(i.id);
      expect(i.actions.length, `${i.id} has decisions`).toBeGreaterThan(0);
      expect(i.ai.some((a: any) => a.id === "explain")).toBe(true);
      expect(i.title.length).toBeGreaterThan(0);
    }
  });

  it("orders items by open, pinned, priority, deadline", async () => {
    const items = (await get("/work/items")).body as any[];
    const rank = { urgent: 0, high: 1, normal: 2, low: 3 } as Record<string, number>;
    for (let k = 1; k < items.length; k++) {
      const [a, b] = [items[k - 1], items[k]];
      if (a.open !== b.open) continue;
      // Pinned open items (the daily batch) lead; after them, priority never goes back up.
      if (a.open && a.pin !== b.pin) { expect(a.pin, `${a.id} pinned before ${b.id}`).toBe(true); continue; }
      expect(rank[b.priority]).toBeGreaterThanOrEqual(rank[a.priority]);
    }
  });

  it("draws only visuals the mothership knows, with numbers it can draw", async () => {
    const items = (await get("/work/items")).body as any[];
    const known = new Set(["path", "meter", "parts", "compare", "timeline", "people", "bars", "waterfall", "ledger", "checks", "spark", "groups", "stats"]);
    // Every tool that has work draws a picture for some of it (the reader leads with it).
    if (items.length) expect(items.some((i) => (i.visual ?? []).length), "at least one item has a picture").toBe(true);
    for (const c of (await get("/insights")).body as any[]) if (c.kind === "visual") expect(known.has(c.data?.type), `${c.id}: visual ${c.data?.type}`).toBe(true);
    for (const i of items) {
      for (const v of i.visual ?? []) {
        expect(known.has(v.type), `${i.id}: visual ${v.type}`).toBe(true);
        expect(JSON.stringify(v), `${i.id}: no NaN or Infinity in a visual`).not.toMatch(/NaN|Infinity/);
        if (v.type === "meter") expect(Number.isFinite(v.value) && v.max > 0, `${i.id}: meter value and max`).toBe(true);
      }
      for (const f of i.facts) expect(typeof f.covered).toBe("boolean");
    }
  });

  it("serves valid insights", async () => {
    const r = await get("/insights");
    expect(r.status).toBe(200);
    if (opts.expectInsights !== false) expect(r.body.length).toBeGreaterThan(0);
    for (const c of r.body) {
      expect(() => Insight.parse(c)).not.toThrow();
      expect(String(c.data)).not.toMatch(/^Could not load/);
    }
  });

  it("serves valid customer panels", async () => {
    const r = await get(`/customers/${opts.customer ?? "C-1185"}/panels`);
    expect(r.status).toBe(200);
    for (const p of r.body) expect(() => Panel.parse(p)).not.toThrow();
  });

  it("runs every AI action of the first item of each kind (rules fallback, no provider)", async () => {
    const items = (await get("/work/items")).body as any[];
    const firsts = new Map<string, any>();
    for (const i of items) if (!firsts.has(i.kind)) firsts.set(i.kind, i);
    for (const i of firsts.values()) {
      for (const a of i.ai) {
        const r = await json(app, `/work/items/${encodeURIComponent(i.id)}/ai/${a.id}`, { method: "POST" });
        expect(r.status, `${i.id} ${a.id}: ${JSON.stringify(r.body).slice(0, 200)}`).toBe(200);
        expect(r.body.draft || r.body.blocks?.length, `${i.id} ${a.id} returns something`).toBeTruthy();
        expect(r.body.ai).toBe(false);
      }
    }
  });
}
