// Central config. Every value has a dev default so `npm run dev` works with
// nothing but DATABASE_URL; production must override the secrets.
export const env = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? "postgresql://platform:platform@localhost:5433/platform",
  authSecret: process.env.AUTH_SECRET ?? "dev-auth-secret-change-me",
  toolJwtSecret: process.env.TOOL_JWT_SECRET ?? "dev-secret-change-me",
  llmProxyUrl: process.env.LLM_PROXY_URL ?? "http://localhost:4000",
  llmProxyPublicUrl: process.env.LLM_PROXY_PUBLIC_URL ?? "http://localhost:4000",
  litellmMasterKey: process.env.LITELLM_MASTER_KEY ?? "",
  cookieSecure: process.env.COOKIE_SECURE === "true",
  staticDir: process.env.STATIC_DIR ?? "dist",
  pollMs: Number(process.env.TOOL_POLL_MS ?? 30000),
  version: process.env.npm_package_version ?? "2.0.0",
};

export const ROLES = ["admin", "lead", "member"] as const;
export type Role = (typeof ROLES)[number];
