import { describe } from "vitest";
import { viewContract } from "./contract.js";

describe("operations views", () => viewContract(() => import("../operations/server.js"), { expectWork: true, expectInsights: true }));
