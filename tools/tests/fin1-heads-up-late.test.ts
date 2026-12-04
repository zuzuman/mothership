// FIN-1: account managers told after the cut-off get until the next day's cut-off (own file: a fresh decision store).
import { beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { approveBatch, batch, releaseDue } from "../finance/daily-run.js";

const user = { sub: "test" };
// Its own outbox: other test files write the same reminder files.
beforeAll(() => { process.env.OUTBOX_DIR = mkdtempSync(path.join(tmpdir(), "fin1-fixes-")); });
const chicago = (day: string, hm: string) => new Date(`${day}T${hm}:00-06:00`);

describe("FIN-1: told after the cut-off waits for the next day's", () => {
  it("approving at 15:00 with no daily run tells account managers and sends nothing until noon tomorrow", async () => {
    const b = await batch();
    const r = await approveBatch(user, { now: chicago("2026-12-04", "15:00") });
    expect(r.heads_ups).toBeGreaterThan(0);
    expect(r.sent).toBe(0);
    expect(r.release_after).toBe("2026-12-05 12:00");
    expect((await releaseDue(user, chicago("2026-12-04", "23:00"))).sent).toBe(0);
    expect((await releaseDue(user, chicago("2026-12-05", "12:01"))).sent).toBe(b.length);
  });
});
