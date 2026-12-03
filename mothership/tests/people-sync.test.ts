// Accounts follow HR: who gets one, who is linked, who is switched off (server/people-sync.ts, without a database).
import { describe, expect, it } from "vitest";
import { plan, type HrPerson } from "../server/people-sync.js";

const hr = (o: Partial<HrPerson>): HrPerson => ({ id: "E1", name: "A", email: "a@ledgerline.com", title: "", team: "sales", status: "active", is_lead: false, ...o });
const teams = new Set(["operations", "finance", "sales", "support"]);

describe("people sync", () => {
  it("creates accounts for everyone in HR without one, links the rest, and switches off leavers", () => {
    const people = [
      hr({ id: "E101", name: "Owen Castellano", email: "owen.castellano@ledgerline.com", team: "sales" }),
      hr({ id: "E102", name: "Maya Lindqvist", email: "maya.lindqvist@ledgerline.com", team: "operations", is_lead: true }),
      hr({ id: "E103", name: "Maria Devlin", email: "maria.devlin@ledgerline.com", team: "support", status: "left" }),
      hr({ id: "E104", name: "Dana Ruiz", email: "dana.ruiz@ledgerline.com", team: "finance", status: "left" }),
      hr({ id: "E105", name: "New Person", email: "new.person@ledgerline.com", team: "engineering", status: "starting" }),
    ];
    const users = [
      { id: 1, email: "admin@company.local", name: "Maya Lindqvist", role: "admin", active: true, hr_id: "" },
      { id: 2, email: "maria.devlin@ledgerline.com", name: "Maria Devlin", role: "member", active: true, hr_id: "" },
      { id: 3, email: "finance.lead@company.local", name: "Dana Ruiz", role: "admin", active: true, hr_id: "E104" },
    ];
    const p = plan(people, users, teams);
    expect(p.create.map((x) => [x.name, x.team])).toEqual([["Owen Castellano", "sales"], ["New Person", "operations"]]); // no engineering team here: operations
    expect(p.link).toEqual([{ id: 1, hr_id: "E102" }, { id: 2, hr_id: "E103" }]); // demo account matched by name, keeps its email
    expect(p.off).toEqual([{ id: 2, name: "Maria Devlin", email: "maria.devlin@ledgerline.com" }]);
    expect(p.flag.join(" ")).toMatch(/Dana Ruiz left the company .* admin/); // admins are never switched off by the sync
  });
  it("does nothing twice", () => {
    const people = [hr({ id: "E101", name: "Owen Castellano", email: "owen.castellano@ledgerline.com" })];
    const users = [{ id: 9, email: "owen.castellano@ledgerline.com", name: "Owen Castellano", role: "member", active: false, hr_id: "E101" }];
    expect(plan(people, users, teams)).toEqual({ create: [], link: [], off: [], flag: [] });
  });
});
