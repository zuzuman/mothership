// A dry-run send that cannot write its outbox file (a read-only mount in Docker) is reported, not thrown: approving a
// ticket reply used to end in a bare 500 from POST /work/items/:id/decide.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sendMail } from "../lib/actions/mail.js";

const { app } = await import("../support/server.js");
const saved = process.env.OUTBOX_DIR;
// A path below a file: mkdir fails for every user, as a read-only folder does in the container.
const unwritable = () => { const f = path.join(mkdtempSync(path.join(tmpdir(), "outbox-")), "file"); writeFileSync(f, ""); return path.join(f, "outbox"); };
afterEach(() => { process.env.OUTBOX_DIR = saved; });

describe("outbox that cannot be written", () => {
  it("makes the email a failed send with the reason", async () => {
    process.env.OUTBOX_DIR = unwritable();
    const r = await sendMail({ to: "a@b.example", subject: "Hi", body: "Hello" }, { process: "TEST", by: "test" });
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/could not write the outbox file .*writable OUTBOX_DIR/);
  });

  it("answers Approve reply with the reason, and does not record it as sent", async () => {
    process.env.OUTBOX_DIR = unwritable();
    const id = encodeURIComponent("SUP-1:T881016");
    const items = await (await app.request("/work/items")).json();
    const item = items.find((i: any) => i.id === "SUP-1:T881016");
    const post = (body: unknown) => app.request(`/work/items/${id}/decide`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const r = await post({ action: "approve", draft: { ...item.draft, body: "Hi Kofi,\n\nWe're looking into it and will come back to you shortly." } });
    expect(r.status).toBe(502);
    expect((await r.json()).error).toMatch(/not sent \(email\): could not write the outbox file/);
    const after = (await (await app.request("/work/items")).json()).find((i: any) => i.id === "SUP-1:T881016");
    expect(after.decision).toBeNull();
  });
});
