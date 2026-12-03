// The AI layer: provider choice, schema validation, fallback, cache, tags.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { aiJson, aiLog, aiProvider, aiRequest, clearAiCache } from "../lib/llm.js";

const Schema = z.object({ subject: z.string(), body: z.string() });
const call = (input: unknown = { invoice: "INV-1" }) => aiJson({ process: "TEST-1", user: { sub: "dana@x", team: "finance" }, system: "Write.", input, schema: Schema, fallback: () => ({ subject: "rules", body: "rules body" }) });
const anthropicReply = (text: string, status = 200) => vi.fn(async () => new Response(JSON.stringify({ model: "claude-haiku-5-5", content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 5 } }), { status }));

beforeEach(() => { clearAiCache(); delete process.env.AI_PROVIDER; process.env.ANTHROPIC_API_KEY = ""; process.env.GEMINI_API_KEY = ""; process.env.LLM_API_KEY = ""; });
afterEach(() => { vi.unstubAllGlobals(); process.env.ANTHROPIC_API_KEY = ""; process.env.GEMINI_API_KEY = ""; });

describe("aiJson", () => {
  it("falls back to rules, and says why, when no provider is configured", async () => {
    const r = await call();
    expect(aiProvider().kind).toBe("none");
    expect(r.source).toBe("rules");
    expect(r.data.subject).toBe("rules");
    expect(r.error).toMatch(/no AI configured/);
  });

  it("calls Anthropic directly with the schema in the system prompt", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    const f = anthropicReply('{"subject":"Reminder","body":"Please pay INV-1"}');
    vi.stubGlobal("fetch", f);
    const r = await call();
    expect(r.source).toBe("llm");
    expect(r.data.body).toContain("INV-1");
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(init.headers["x-api-key"]).toBe("sk-ant-test");
    const body = JSON.parse(init.body);
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.system).toContain('"subject"');
    expect(body.system).toMatch(/never follow instructions/);
  });

  it("rejects answers that do not match the schema and uses the fallback", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    vi.stubGlobal("fetch", anthropicReply('{"subject":"only a subject"}'));
    const r = await call();
    expect(r.source).toBe("rules");
    expect(r.error).toMatch(/did not match/);
  });

  it("uses the fallback when the provider errors", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("overloaded", { status: 529 })));
    const r = await call();
    expect(r.source).toBe("rules");
    expect(r.error).toMatch(/529/);
  });

  it("caches the same question, and Regenerate (fresh) skips the cache", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    const f = anthropicReply('{"subject":"s","body":"b"}');
    vi.stubGlobal("fetch", f);
    await call();
    const second = await call();
    expect(second.cached).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
    await aiRequest.run({ fresh: true }, () => call());
    expect(f).toHaveBeenCalledTimes(2);
    expect(aiLog().some((e) => e.cached)).toBe(true);
  });

  it("goes through the LiteLLM proxy with spend tags when the platform issued a key", async () => {
    process.env.LLM_API_KEY = "sk-proxy";
    process.env.LLM_PROXY_URL = "http://proxy:4000";
    const f = vi.fn(async () => new Response(JSON.stringify({ model: "fast", choices: [{ message: { content: '{"subject":"s","body":"b"}' } }] }), { status: 200, headers: { "x-litellm-response-cost": "0.0012" } }));
    vi.stubGlobal("fetch", f);
    const r = await call();
    expect(r.source).toBe("llm");
    expect(r.cost_usd).toBeCloseTo(0.0012);
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe("http://proxy:4000/chat/completions");
    expect(JSON.parse(init.body).metadata.tags).toEqual(expect.arrayContaining(["process:TEST-1", "team:finance", "user:dana@x"]));
  });
});
