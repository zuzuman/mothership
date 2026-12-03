import { describe } from "vitest";
import { viewContract } from "./contract.js";

describe("finance views", () => viewContract(() => import("../finance/server.js"), { expectWork: true, expectInsights: true }));
