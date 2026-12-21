import { describe, expect, it } from "vitest";
import { estimateMilestoneTokens, milestoneTasks } from "./milestones.ts";
import { parsePlan, type BuildPlan } from "./plan.ts";
import { SAMPLE } from "./sample-plan.ts";

const THREE = `---
name: demo
stack:
  backend: node-express
---

## Schema
users(id, email)

## Milestones
### M2 Dashboard (area: frontend)
Depends on: M1
Acceptance:
- \`npm run build\` succeeds
### M1 Auth (area: backend)
Depends on: none
Acceptance:
- \`npm test -- auth\` passes
- POST /signup returns 201
### M3 Polish (area: frontend)
Depends on: M1, M2
Acceptance:
- looks good
`;

function plan(): BuildPlan {
  return parsePlan(THREE);
}

describe("milestoneTasks", () => {
  it("returns one task per milestone in dependency order with ids and values", () => {
    const tasks = milestoneTasks(plan());
    expect(tasks.map((t) => t.id)).toEqual(["m-m1", "m-m2", "m-m3"]);
    expect(tasks.map((t) => t.value)).toEqual([100, 95, 90]);
    expect(tasks.every((t) => t.kind === "build-milestone" && t.risk === "medium" && t.path === ".")).toBe(true);
    // The estimate follows each milestone's size in the plan, not a flat number.
    const bySize = new Map(plan().milestones.map((m) => [`m-${m.id.toLowerCase()}`, estimateMilestoneTokens(m)]));
    expect(tasks.map((t) => t.estimatedTokens)).toEqual(tasks.map((t) => bySize.get(t.id)));
    expect(tasks[0]?.title).toBe("Auth");
  });

  it("never lets a value fall below 1", () => {
    const milestones = Array.from({ length: 25 }, (_, i) => ({
      id: `M${i + 1}`,
      title: `Step ${i + 1}`,
      area: "backend" as const,
      dependsOn: i === 0 ? [] : [`M${i}`],
      acceptance: [],
      body: "",
    }));
    const tasks = milestoneTasks({ ...plan(), milestones });
    expect(tasks[24]?.value).toBe(1);
  });

  it("chains stackOn through the order and maps dependsOn to task ids", () => {
    const tasks = milestoneTasks(plan());
    expect(tasks.map((t) => t.stackOn)).toEqual([undefined, "m-m1", "m-m2"]);
    expect(tasks.map((t) => t.dependsOn)).toEqual([[], ["m-m1"], ["m-m1", "m-m2"]]);
  });

  it("takes checks only from backticked commands", () => {
    const tasks = milestoneTasks(plan());
    expect(tasks.map((t) => t.checks)).toEqual([["npm test -- auth"], ["npm run build"], []]);
  });

  it("puts the schema, acceptance lines and the building rules in the prompt", () => {
    const [first] = milestoneTasks(plan());
    expect(first?.prompt).toContain("users(id, email)");
    expect(first?.prompt).toContain("POST /signup returns 201");
    expect(first?.prompt).toContain("`npm test -- auth` passes");
    expect(first?.prompt).toContain("demo");
    expect(first?.prompt).toContain("backend: node-express");
    expect(first?.prompt).toContain("Do not commit, push");
    expect(first?.prompt).toContain(".env");
  });

  it("works on the sample plan", () => {
    const tasks = milestoneTasks(parsePlan(SAMPLE));
    expect(tasks.map((t) => t.id)).toEqual(["m-m1", "m-m2"]);
  });
});
