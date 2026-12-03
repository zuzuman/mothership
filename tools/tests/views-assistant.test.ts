import { describe } from "vitest";
import { viewContract } from "./contract.js";

describe("assistant views", () => viewContract(() => import("../assistant/server.js"), { expectWork: false, expectInsights: false }));
