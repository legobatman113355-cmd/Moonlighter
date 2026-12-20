import { describe, expect, it } from "vitest";
import { orderMilestones, parsePlan } from "./plan.ts";
import { SAMPLE } from "./sample-plan.ts";

function withMilestones(milestones: string): string {
  return `---\nname: x\n---\n## Milestones\n${milestones}\n`;
}

describe("parsePlan", () => {
  it("parses a good plan", () => {
    const plan = parsePlan(SAMPLE);
    expect(plan.name).toBe("my-hackathon-app");
    expect(plan.stack.backend).toBe("node-express");
    expect(plan.deploy.frontend).toBe("vercel");
    expect(plan.env.backend).toEqual(["SUPABASE_URL", "JWT_SECRET"]);
    expect(plan.schema).toBe("users(id, email)");
    expect(plan.milestones.map((m) => m.id)).toEqual(["M1", "M2"]);
    expect(plan.milestones[0]?.title).toBe("Auth and user table");
    expect(plan.milestones[0]?.area).toBe("backend");
    expect(plan.milestones[0]?.dependsOn).toEqual([]);
    expect(plan.milestones[1]?.dependsOn).toEqual(["M1"]);
    expect(plan.milestones[0]?.acceptance).toEqual([
      "`npm test -- auth` passes",
      "POST /signup returns 201 and a session",
    ]);
    expect(plan.smokeTests).toEqual([
      "GET {BACKEND_URL}/health returns 200",
      "Open {FRONTEND_URL}, sign up, see the dashboard",
    ]);
  });

  it("accepts CRLF line endings", () => {
    const plan = parsePlan(SAMPLE.replace(/\n/g, "\r\n"));
    expect(plan.milestones).toHaveLength(2);
    expect(plan.smokeTests).toHaveLength(2);
  });

  it("rejects missing front matter", () => {
    expect(() => parsePlan("## Milestones\n")).toThrow(/Missing front matter/);
  });

  it("rejects unclosed front matter", () => {
    expect(() => parsePlan("---\nname: x\n")).toThrow(/not closed/);
  });

  it("rejects invalid YAML", () => {
    expect(() => parsePlan("---\nname: [unclosed\n---\n")).toThrow(/Invalid YAML/);
  });

  it("rejects a heading without an area", () => {
    const text = withMilestones("### M1 Auth\nDepends on: none");
    expect(() => parsePlan(text)).toThrow(/Line 5.*area/);
  });

  it("rejects a heading without an id", () => {
    const text = withMilestones("### Auth (area: backend)\nDepends on: none");
    expect(() => parsePlan(text)).toThrow(/Line 5.*no id/);
  });

  it("rejects an unknown area", () => {
    const text = withMilestones("### M1 Auth (area: mobile)\nDepends on: none");
    expect(() => parsePlan(text)).toThrow(/unknown area "mobile"/);
  });

  it("rejects a missing Depends on line", () => {
    const text = withMilestones("### M1 Auth (area: backend)\nAcceptance:\n- `x`");
    expect(() => parsePlan(text)).toThrow(/Line 5.*Depends on/);
  });
});

function withFront(extra: string): string {
  return `---\nname: x\n${extra}\n---\n## Milestones\n`;
}

describe("parsePlan run block", () => {
  it("has no run block when the plan does not declare one", () => {
    expect(parsePlan(SAMPLE).run).toBeUndefined();
  });

  it("parses services and e2e", () => {
    const text = withFront(
      [
        "run:",
        "  services:",
        '    - { name: backend, command: "node server.js", cwd: backend, healthPath: /health }',
        '    - { name: frontend, command: "npm run preview -- --port {PORT}", cwd: frontend, port: 5173, env: { A: b } }',
        '  e2e: { command: "npm run e2e", cwd: . }',
      ].join("\n"),
    );
    expect(parsePlan(text).run).toEqual({
      services: [
        { name: "backend", command: "node server.js", cwd: "backend", healthPath: "/health" },
        { name: "frontend", command: "npm run preview -- --port {PORT}", cwd: "frontend", port: 5173, env: { A: "b" } },
      ],
      e2e: { command: "npm run e2e", cwd: "." },
    });
  });

  it("defaults a missing cwd to the project root", () => {
    const run = parsePlan(withFront('run:\n  services:\n    - { name: a, command: x }')).run;
    expect(run?.services[0]?.cwd).toBe(".");
  });

  it.each([
    ["run: 5", /'run' must be a mapping/],
    ["run:\n  services: 5", /'run.services' must be a list/],
    ["run:\n  services: [5]", /entry 1 must be a mapping/],
    ["run:\n  e2e: 5", /'run.e2e' must be a mapping/],
  ])("rejects a malformed run block %#", (extra, message) => {
    expect(() => parsePlan(withFront(extra))).toThrow(message);
  });
});

describe("orderMilestones", () => {
  it("orders by dependency and keeps original order for ties", () => {
    const text = withMilestones(
      [
        "### M1 A (area: backend)",
        "Depends on: M3",
        "### M2 B (area: frontend)",
        "Depends on: none",
        "### M3 C (area: database)",
        "Depends on: none",
      ].join("\n"),
    );
    const ids = orderMilestones(parsePlan(text)).map((m) => m.id);
    expect(ids).toEqual(["M2", "M3", "M1"]);
  });

  it("orders the sample plan", () => {
    const ids = orderMilestones(parsePlan(SAMPLE)).map((m) => m.id);
    expect(ids).toEqual(["M1", "M2"]);
  });

  it("throws on a cycle", () => {
    const text = withMilestones(
      [
        "### M1 A (area: backend)",
        "Depends on: M2",
        "### M2 B (area: backend)",
        "Depends on: M1",
      ].join("\n"),
    );
    expect(() => orderMilestones(parsePlan(text))).toThrow(/cycle/);
  });

  it("throws on a missing dependency", () => {
    const text = withMilestones("### M1 A (area: backend)\nDepends on: M9");
    expect(() => orderMilestones(parsePlan(text))).toThrow(/unknown milestone M9/);
  });
});
