// Mock LLM (OpenAI-compatible) for running the platform without provider keys.
// Every tool sends the JSON schema of the answer it expects (lib/llm.ts); the
// mock builds a valid answer from that schema, filling strings with a short,
// clearly-marked placeholder. So the whole AI path (proxy, keys, tags, cost,
// validation) runs end to end, and nobody mistakes the output for real AI.
import http from "node:http";

const PORT = Number(process.env.PORT ?? 4099);

export function schemaFromPrompt(text) {
  const i = text.indexOf("must match this JSON schema:");
  if (i < 0) return null;
  const rest = text.slice(i + "must match this JSON schema:".length).trimStart();
  let depth = 0;
  for (let j = 0; j < rest.length; j++) {
    if (rest[j] === "{") depth++;
    else if (rest[j] === "}" && --depth === 0) { try { return JSON.parse(rest.slice(0, j + 1)); } catch { return null; } }
  }
  return null;
}

export function example(schema, key = "value") {
  if (!schema || typeof schema !== "object") return null;
  if (schema.default !== undefined) return schema.default;
  if (schema.enum) return schema.enum[0];
  if (schema.const !== undefined) return schema.const;
  const anyOf = schema.anyOf ?? schema.oneOf;
  if (anyOf) return example(anyOf.find((s) => s.type !== "null") ?? anyOf[0], key);
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type;
  switch (type) {
    case "object": return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([k, s]) => [k, example(s, k)]));
    case "array": return Array.from({ length: Math.max(1, Math.min(schema.minItems ?? 1, 2)) }, () => example(schema.items ?? { type: "string" }, key));
    case "string": return `[mock ${key}]`;
    case "number": case "integer": return schema.minimum ?? 0;
    case "boolean": return false;
    default: return null;
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && (req.url === "/health" || req.url === "/v1/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ object: "list", data: [{ id: "mock", object: "model" }] }));
  }
  if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) { res.writeHead(404); return res.end("not found"); }
  let raw = "";
  for await (const c of req) raw += c;
  const body = JSON.parse(raw || "{}");
  const system = (body.messages ?? []).filter((m) => m.role === "system").map((m) => m.content).join("\n");
  const answer = example(schemaFromPrompt(system) ?? { type: "object", properties: { text: { type: "string" } } });
  const content = JSON.stringify(answer);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: `mock-${Date.now()}`, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "mock",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: Math.ceil(content.length / 4), total_tokens: Math.ceil((raw.length + content.length) / 4) },
  }));
});
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) server.listen(PORT, () => console.log(`mock LLM on :${PORT}`));
export { server };
