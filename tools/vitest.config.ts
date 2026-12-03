import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

// Tests run on the placeholder data room (platform/data/room), with auth off and no AI provider: AI paths are tested with a
// fake fetch. `npm run test:live` (scripts/live-ai.ts) uses the real key.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    env: { DATA_DIR: "../data", DATA_ROOM_DIR: path.resolve(import.meta.dirname, "../data/room"), TOOL_AUTH: "off", AS_OF: "2026-10-31", ANTHROPIC_API_KEY: "", LLM_API_KEY: "", AI_PROVIDER: "none", OUTBOX_DIR: mkdtempSync(path.join(tmpdir(), "ledgerline-test-outbox-")) },
    testTimeout: 60000,
    hookTimeout: 60000,
    pool: "forks",
  },
});
