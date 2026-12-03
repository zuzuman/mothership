// What the mothership keeps from a tool's manifest. A field it drops silently breaks a feature (public links: 404).
import { describe, expect, it } from "vitest";
import { ManifestSchema, pathMatches } from "../server/manifest.js";

describe("tool manifest", () => {
  it("keeps the public paths, so links without an account reach the tool", () => {
    const m = ManifestSchema.parse({ id: "software-requests", name: "Software Requests", public: ["/public/form", "/public/requests", "/public/confirm/*"] });
    expect(m.public).toEqual(["/public/form", "/public/requests", "/public/confirm/*"]);
    expect(ManifestSchema.parse({ id: "finance", name: "Finance" }).public).toEqual([]);
  });
  it("matches public paths the way the relay does", () => {
    expect(pathMatches("/public/confirm/*", "/public/confirm/abc.def")).toBe(true);
    expect(pathMatches("/public/form", "/public/form")).toBe(true);
    expect(pathMatches("/public/form", "/requests")).toBe(false);
  });
});
