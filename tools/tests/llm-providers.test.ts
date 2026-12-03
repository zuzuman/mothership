// Second provider (Gemini), the provider chain, plain fallback reasons, and
// the guards added after the first live run (temperature, cut-off answers,
// placeholders, Brief me never overriding a complaint hold).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { aiJson, aiProvider, clearAiCache, plainReason, writtenBy } from "../lib/llm.js";
import { placeholderCheck } from "../lib/views/factcheck.js";

const Schema = z.object({ subject: z.string(), body: z.string() });
const call = () => aiJson({ process: "TEST-2", system: "Write.", input: { invoice: "INV-1" }, schema: Schema, fallback: () => ({ subject: "rules", body: "rules body" }) });
const gemini = (text: string, extra: any = {}) => new Response(JSON.stringify({ modelVersion: "gemini-2.5-flash", candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP", ...extra }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 } }));
const KEYS = ["AI_PROVIDER", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "LLM_API_KEY", "AI_SEND_TEMPERATURE"];
beforeEach(() => { clearAiCache(); for (const k of KEYS) process.env[k] = ""; delete process.env.AI_PROVIDER; });
afterEach(() => { vi.unstubAllGlobals(); for (const k of KEYS) process.env[k] = ""; });

describe("Gemini", () => {
  it("calls generateContent with the key header, JSON mode and the schema", async () => {
    process.env.GEMINI_API_KEY = "AQ.test";
    const f = vi.fn(async () => gemini('{"subject":"Reminder","body":"Pay INV-1"}'));
    vi.stubGlobal("fetch", f);
    const r = await call();
    expect(r.source).toBe("llm");
    expect(writtenBy(r)).toBe("AI (gemini-2.5-flash)");
    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
    expect(init.headers["x-goog-api-key"]).toBe("AQ.test");
    const body = JSON.parse(init.body);
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.temperature).toBeUndefined();
    expect(body.systemInstruction.parts[0].text).toContain('"subject"');
  });
  it("treats a MAX_TOKENS stop as a failure, not a half answer", async () => {
    process.env.GEMINI_API_KEY = "AQ.test";
    vi.stubGlobal("fetch", vi.fn(async () => gemini('{"subject":"Rem', { finishReason: "MAX_TOKENS" })));
    const r = await call();
    expect(r.source).toBe("rules");
    expect(writtenBy(r)).toBe("rules (AI answer was too long)");
  });
});

describe("provider chain", () => {
  it("falls over from Anthropic to Gemini when Claude fails", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-x"; process.env.GEMINI_API_KEY = "AQ.test";
    expect(aiProvider()).toMatchObject({ kind: "anthropic", fallbacks: ["gemini (gemini-2.5-flash)"] });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("anthropic") ? new Response("overloaded", { status: 529 }) : gemini('{"subject":"s","body":"b"}'))));
    const r = await call();
    expect(r.source).toBe("llm");
    expect(r.provider).toBe("gemini");
    expect(r.error).toMatch(/anthropic: Anthropic 529/);
  });
  it("AI_PROVIDER pins the order", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-x"; process.env.GEMINI_API_KEY = "AQ.test"; process.env.AI_PROVIDER = "gemini";
    expect(aiProvider()).toMatchObject({ kind: "gemini", fallbacks: [] });
    process.env.AI_PROVIDER = "none";
    expect(aiProvider().kind).toBe("none");
  });
  it("never sends temperature to Claude unless asked", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-x";
    const f = vi.fn(async () => new Response(JSON.stringify({ model: "m", content: [{ type: "text", text: '{"subject":"s","body":"b"}' }] })));
    vi.stubGlobal("fetch", f);
    await call();
    const body = JSON.parse((f.mock.calls[0] as any)[1].body);
    expect(body.temperature).toBeUndefined();
    expect(body.max_tokens).toBeGreaterThanOrEqual(4000);
  });
});

describe("plain reasons and placeholders", () => {
  it("turns raw errors into something a person can act on", () => {
    expect(plainReason("anthropic: Anthropic 401: invalid x-api-key")).toBe("AI key rejected");
    expect(plainReason("no AI configured (set ANTHROPIC_API_KEY or GEMINI_API_KEY in platform/.env)")).toBe("AI is not set up");
    expect(plainReason("TypeError: fetch failed")).toBe("no connection to the AI service");
  });
  it("flags unfilled placeholders in a draft", () => {
    expect(placeholderCheck("Book here: {link}.")?.ok).toBe(false);
    expect(placeholderCheck("Book here: [DEMO BOOKING LINK - not in input]")?.ok).toBe(false);
    expect(placeholderCheck("Invoice INV-1 for $1,200.00 [paid]")).toBeNull();
  });
});

describe("tolerant parsing", () => {
  it("keeps an answer whose list is one item too long, trimmed to the limit", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-x";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ model: "m", content: [{ type: "text", text: '{"tips":["a","b","c","d"]}' }] }))));
    const r = await aiJson({ process: "T", system: "x", input: {}, schema: z.object({ tips: z.array(z.string()).max(3) }), fallback: () => ({ tips: [] }) });
    expect(r.source).toBe("llm");
    expect(r.data.tips).toEqual(["a", "b", "c"]);
  });
});

