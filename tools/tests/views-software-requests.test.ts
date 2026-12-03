import { describe, expect, it } from "vitest";
import { viewContract } from "./contract.js";

describe("software-requests views", () => viewContract(() => import("../software-requests/server.js"), { expectWork: false, expectInsights: false }));

describe("software request reaches finance's queue and back", () => {
  it("a pending request becomes a work item; approving it updates the request", async () => {
    const { app } = await import("../software-requests/server.js");
    const post = (path: string, body: unknown, method = "POST") => app.request(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    // An expensive, unknown tool cannot be auto-approved: it stays pending for finance.
    const r = await post("/requests", { tool_name: "Zyxel Quantum Planner", url: "https://zyxel-quantum.example", reason: "Capacity planning for the team", seats: 40, est_monthly_cost: 4000 });
    expect(r.status).toBeLessThan(300);
    const items = await (await app.request("/work/items")).json();
    const item = items.find((i: any) => i.title.includes("Zyxel"));
    expect(item, "pending request shows as a work item").toBeTruthy();
    const d = await post(`/work/items/${encodeURIComponent(item.id)}/decide`, { action: "approve" });
    expect(d.status).toBe(200);
    const list = await (await app.request("/requests")).json();
    expect(list.find((x: any) => x.tool_name.includes("Zyxel")).status).toBe("approved");
  });
});
