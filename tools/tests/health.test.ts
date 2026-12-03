// Account health (lib/health.ts) on the real data room: the score, why, what changed and who does what.
import { describe, expect, it } from "vitest";
import { data } from "../lib/data/hub.js";
import { health, healthExplained, healthHistory } from "../lib/health.js";

describe("health", () => {
  it("explains Ambrose & Sinclair (C1372): falling use, old NPS, silence, a stale ticket", async () => {
    const hub = await data();
    const h = await health(hub, "C1372", hub.asOf);
    expect(h.band).toBe("red");
    const f = Object.fromEntries(h.reasons.map((r) => [r.factor, r]));
    expect(f.usage.points).toBe(-35); // seat use and trend are one signal: capped, not -50
    expect(f.usage.detail).toContain("4/15");
    expect(f.invoicing.points).toBe(-10); // invoices sent 34 -> 15
    expect(f.NPS.points).toBe(-8); // 6 from March is more than 180 days old
    expect(f["NPS silence"].detail).toContain("2026-06 and 2026-09");
    expect(f["stale ticket"].detail).toContain("T880274");
    expect(h.score).toBe(75 + h.reasons.reduce((s, r) => s + r.points, 0));
  });
  it("shows the score month by month and what moved it", async () => {
    const hub = await data();
    const hist = await healthHistory(hub, "C1372", hub.asOf);
    expect(hist.map((x) => x.at)).toEqual(["2026-04-30", "2026-05-31", "2026-06-30", "2026-07-31", "2026-08-31", "2026-09-30", "2026-10-31"]);
    expect(hist[0].score).toBeGreaterThan(hist.at(-1)!.score + 40);
    const e = await healthExplained(hub, "C1372");
    expect(e.changes.length).toBeGreaterThan(2);
    expect(e.changes.every((c) => c.from !== c.to || c.lines.length)).toBe(true);
  });
  it("names who does what", async () => {
    const hub = await data();
    const e = await healthExplained(hub, "C1372");
    const by = (who: string) => e.next_steps.filter((s) => s.who === who).map((s) => s.step).join(" | ");
    expect(by("Nadia Upton")).toMatch(/Call Greta Crane before the renewal on 2026-12-03/);
    expect(by("Nadia Upton")).toContain("OPP-42094");
    expect(by("Ethan Finch")).toContain("T880274");
    expect(by("Dev Malhotra")).toContain("T880689");
    expect(by("Priya Nair")).toMatch(/Hold the renewal invoice/);
  });
  it("never reads a month that has not finished (no look-ahead in the backtest)", async () => {
    const hub = await data();
    const mid = await health(hub, "C1372", "2026-10-15");
    expect(mid.reasons.find((r) => r.factor === "usage")?.detail).toContain("2026-09");
  });
});
