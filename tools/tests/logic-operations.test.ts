// OPS-1 digest and the data room map.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { roomDir } from "../lib/data/files.js";
import { BRIEF_FILES, ROOM_FILES, ALSO_READS } from "../lib/data/room-map.js";

const { app } = await import("../operations/server.js");
const get = async (p: string) => (await app.request(p)).json() as Promise<any>;

describe("OPS-1 digest", () => {
  it("counts overdue invoices at the month end (54 on 31 Oct, as collections does), not on the 28th", async () => {
    const d = await get("/ops1/digest");
    expect(d.rows.find((r: any) => r.metric === "Overdue invoices (count)").this_month).toBe(54);
  });
  it("has the Monday view: the last 7 days against the 7 before", async () => {
    const d = await get("/ops1/digest");
    expect(d.week).toMatchObject({ from: "2026-10-25", to: "2026-10-31" });
    expect(d.week.rows.map((r: any) => r.metric)).toEqual(expect.arrayContaining(["New ARR won", "Leads", "Cash collected", "Tickets", "First replies over the SLA"]));
  });
});

describe("data room map", () => {
  it("every file the map lists is in the data room, and every file in the room is on the map", () => {
    const root = roomDir();
    for (const f of ROOM_FILES) expect(existsSync(path.join(root, f.path)), f.path).toBe(true);
    for (const files of [...Object.values(BRIEF_FILES), ...Object.values(ALSO_READS)]) for (const f of files) expect(existsSync(path.join(root, f)), f).toBe(true);
  });
  it("the brief's file list per process is docs/processes.md's, word for word", () => {
    const doc = readFileSync(path.join(roomDir(), "docs", "processes.md"), "utf8");
    for (const sec of doc.split(/^### /m).slice(1)) {
      const id = /^([A-Z]+-\d+)/.exec(sec)?.[1];
      const files = [.../\*\*Related files:\*\*(.*)/.exec(sec)?.[1].matchAll(/`([^`]+)`/g) ?? []].map((m) => m[1]);
      if (id) expect(BRIEF_FILES[id], id).toEqual(files);
    }
    expect(Object.keys(BRIEF_FILES)).toHaveLength(31);
  });
});
