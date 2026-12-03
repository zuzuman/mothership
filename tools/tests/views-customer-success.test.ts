import { describe } from "vitest";
import { viewContract } from "./contract.js";

describe("customer-success views", () => viewContract(() => import("../customer-success/server.js"), { expectWork: true, expectInsights: true }));
