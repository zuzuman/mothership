import { z } from "zod";

// Tool manifest v2 (TOOL_CONTRACT.md). Validation is lenient on the UI block:
// the renderer ignores what it does not understand, so tools can evolve
// without a mothership release.
export const ManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/),
  name: z.string().min(1),
  description: z.string().default(""),
  version: z.string().default("0.0.0"),
  processId: z.string().default(""),
  team: z.string().default("operations"),
  allowedRoles: z.array(z.enum(["admin", "lead", "member"])).default(["admin", "lead", "member"]),
  icon: z.string().default("tool"),
  owner: z.string().default(""),
  llm: z.object({ enabled: z.boolean().default(false), defaultModel: z.string().optional(), budgetUsd: z.number().optional() }).default({ enabled: false }),
  /** Paths other tools may call through the mothership (GET /api/platform/tools/<id>/<path>). */
  exports: z.array(z.string()).default([]),
  /** Paths a visitor without an account may call through /api/public/<id>/<path> (forms, links in emails, webhooks). */
  public: z.array(z.string()).default([]),
  /** Every signed-in user may open the tool (e.g. Software Requests), whatever their team. */
  openToAllTeams: z.boolean().default(false),
  policies: z.array(z.object({ method: z.string().default("*"), path: z.string(), roles: z.array(z.string()) })).default([]),
  summary: z.any().optional(),
  config: z.any().optional(),
  ui: z.any().optional(),
  /** Work-centred views the tool feeds: { work, insights, panels, kinds[] } (tools/lib/views). */
  // processes: plain-language catalogue for the Processes page (tools/lib/views/catalog.ts).
  views: z.object({ work: z.boolean().default(false), insights: z.boolean().default(false), panels: z.boolean().default(false), kinds: z.array(z.any()).default([]), processes: z.array(z.any()).default([]) }).optional(),
});
export type Manifest = z.infer<typeof ManifestSchema>;

/** Glob-ish path match: '*' matches one segment, a trailing '*' matches the rest. */
export function pathMatches(pattern: string, path: string): boolean {
  const esc = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*?$/, ".*").replace(/\*/g, "[^/]+");
  return new RegExp(`^${esc}$`).test(path);
}
export function policyAllows(m: Manifest | null, method: string, path: string, role: string): boolean {
  if (!m || role === "admin") return true;
  for (const p of m.policies ?? []) {
    if ((p.method === "*" || p.method.toUpperCase() === method.toUpperCase()) && pathMatches(p.path, path)) {
      return p.roles.includes(role);
    }
  }
  return true;
}
