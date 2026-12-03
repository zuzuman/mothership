import { describe, expect, it } from "vitest";
import { CATALOG } from "../lib/views/catalog.js";

// A sentence ends with . ! or ? before a space or the end ("0.85" and "platform/.env" are not ends).
const sentences = (t: string) => t.split(/(?<=[.!?])\s+/).filter((s) => s.trim());

describe("process catalog", () => {
  it("says for every process how it could run fully automatically, in at most four sentences", () => {
    for (const [id, e] of Object.entries(CATALOG)) {
      expect(e.automate, `${id} has no automation note (lib/views/catalog.ts, AUTOMATE)`).toBeTruthy();
      expect(sentences(e.automate!).length, `${id}: ${e.automate}`).toBeLessThanOrEqual(4);
    }
  });
});
