import { describe } from "vitest";
import { viewContract } from "./contract.js";

describe("support views", () => viewContract(() => import("../support/server.js"), { expectWork: true, expectInsights: true }));
