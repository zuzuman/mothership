import { describe } from "vitest";
import { viewContract } from "./contract.js";

describe("marketing views", () => viewContract(() => import("../marketing/server.js"), { expectWork: true, expectInsights: true }));
