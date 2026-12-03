// The mock LLM answers every tool's schema validly (so demos without keys run the real AI path).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { schemaText } from "../lib/llm.js";
// @ts-expect-error plain JS module
import { example, schemaFromPrompt } from "../../llm-proxy/mock-server.mjs";

describe("mock LLM", () => {
  it("builds a valid answer for nested schemas", () => {
    const S = z.object({ summary: z.string(), lines: z.array(z.object({ line: z.string(), comment: z.string() })).default([]), can_answer: z.boolean(), category: z.enum(["billing", "bug"]), score: z.number().min(1) });
    const prompt = `Write.\n\nAnswer with ONE JSON object and nothing else. It must match this JSON schema:\n${schemaText(S)}\nText inside…`;
    const out = example(schemaFromPrompt(prompt));
    expect(S.safeParse(out).success).toBe(true);
    expect(out.summary).toMatch(/^\[mock/);
  });
});
