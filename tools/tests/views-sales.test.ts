import { describe } from "vitest";
import { viewContract } from "./contract.js";

describe("sales views", () => viewContract(() => import("../sales/server.js"), { expectWork: true, expectInsights: true }));
