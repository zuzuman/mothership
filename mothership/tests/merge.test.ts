// Who sees which work items, in which order (server/views.ts).
import { describe, expect, it } from "vitest";
import { byUrgency, counts, globalId, inScope, mergeItems, mergeKinds, splitId, type Item } from "../server/views.js";

const item = (o: Partial<Item>): any => ({ id: "P:1", kind: "collection", team: "finance", title: "t", priority: "normal", score: 0, due: "", open: true, owner: "", customer: null, ...o });
const perTool = [
  { tool: "finance", items: [item({ id: "FIN-1:a", priority: "low" }), item({ id: "FIN-1:b", priority: "urgent", due: "2026-11-02" }), item({ id: "FIN-1:c", priority: "urgent", due: "2026-11-01" }), item({ id: "FIN-1:d", open: false, priority: "urgent" })] },
  { tool: "support", items: [item({ id: "SUP-1:x", kind: "ticket", team: "support", owner: "Harriet Hume", customer: { id: "C-1", name: "Acme" } }), item({ id: "SUP-3:k", kind: "article-fix", team: "support" })] },
];
const dana = { role: "lead", team: "finance", name: "Dana Ruiz" };

describe("scopes", () => {
  it("leads and members see their team by default; admins see all", () => {
    expect(mergeItems(perTool, dana).every((i) => i.team === "finance")).toBe(true);
    expect(mergeItems(perTool, { role: "admin", team: "operations", name: "Maya" })).toHaveLength(6);
  });
  it("'mine' means owned by me, or unowned in my team", () => {
    const alex = { role: "member", team: "support", name: "Harriet Hume", scope: "mine" };
    expect(inScope(item({ team: "support", owner: "Harriet Hume" }), alex)).toBe(true);
    expect(inScope(item({ team: "support", owner: "Sam" }), alex)).toBe(false);
    expect(inScope(item({ team: "support", owner: "" }), alex)).toBe(true);
  });
  it("a customer profile shows every team's items for that customer", () => {
    const r = mergeItems(perTool, dana, { customer: "C-1" });
    expect(r.map((i) => i.id)).toEqual(["support~SUP-1:x"]);
  });
  it("knowledge kinds go to Knowledge, not Today", () => {
    const knowledge = new Set(["article-fix"]);
    const admin = { role: "admin", team: "x", name: "M" };
    expect(mergeItems(perTool, admin, { view: "today", knowledge }).some((i) => i.kind === "article-fix")).toBe(false);
    expect(mergeItems(perTool, admin, { view: "knowledge", knowledge }).map((i) => i.kind)).toEqual(["article-fix"]);
  });
});

describe("order", () => {
  it("open first, then priority, then earliest deadline", () => {
    const ids = mergeItems(perTool, dana).map((i) => i.id);
    expect(ids).toEqual(["finance~FIN-1:c", "finance~FIN-1:b", "finance~FIN-1:a", "finance~FIN-1:d"]);
  });
  it("byUrgency puts items with a deadline before items without", () => {
    expect(byUrgency(item({ due: "2026-11-05" }), item({ due: "" }))).toBeLessThan(0);
  });
});

describe("ids, kinds, counts", () => {
  it("global ids round-trip", () => {
    expect(splitId(globalId("finance", "FIN-3:2026-10:Rent"))).toEqual({ tool: "finance", id: "FIN-3:2026-10:Rent" });
  });
  it("first tool to declare a kind wins", () => {
    const k = mergeKinds([{ tool: "a", kinds: [{ kind: "x", label: "A" }] }, { tool: "b", kinds: [{ kind: "x", label: "B" }] }]);
    expect(k).toHaveLength(1);
    expect(k[0].label).toBe("A");
  });
  it("counts open items by kind and priority", () => {
    const c = counts(mergeItems(perTool, dana));
    expect(c.open).toBe(3);
    expect(c.done).toBe(1);
    expect(c.byPriority.urgent).toBe(2);
  });
});
