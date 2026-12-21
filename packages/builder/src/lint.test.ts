import { describe, expect, it } from "vitest";
import { lintPlan, preview } from "./lint.ts";
import type { LintIssue } from "./lint.ts";
import { parsePlan } from "./plan.ts";
import type { BuildPlan, Milestone } from "./plan.ts";
import { SAMPLE } from "./sample-plan.ts";

function sample(): BuildPlan {
  return parsePlan(SAMPLE);
}

function firstMilestone(plan: BuildPlan): Milestone {
  const milestone = plan.milestones[0];
  if (!milestone) throw new Error("sample has no milestones");
  return milestone;
}

function rules(issues: LintIssue[]): string[] {
  return issues.map((issue) => issue.rule);
}

describe("lintPlan", () => {
  it("passes the sample plan", () => {
    expect(lintPlan(sample(), { rawText: SAMPLE })).toEqual([]);
  });

  it("flags prose-only acceptance", () => {
    const plan = sample();
    plan.milestones = [{ ...firstMilestone(plan), acceptance: ["It feels fast"] }];
    expect(rules(lintPlan(plan))).toContain("acceptance-checkable");
  });

  it("flags a milestone with no acceptance", () => {
    const plan = sample();
    plan.milestones = [{ ...firstMilestone(plan), acceptance: [] }];
    expect(rules(lintPlan(plan))).toContain("acceptance-checkable");
  });

  it("reports a dependency cycle", () => {
    const plan = sample();
    const [m1, m2] = plan.milestones;
    if (!m1 || !m2) throw new Error("sample needs two milestones");
    plan.milestones = [
      { ...m1, dependsOn: ["M2"] },
      { ...m2, dependsOn: ["M1"] },
    ];
    expect(rules(lintPlan(plan))).toEqual(["dependency-cycle"]);
  });

  it("reports a missing dependency", () => {
    const plan = sample();
    plan.milestones = [{ ...firstMilestone(plan), dependsOn: ["M9"] }];
    expect(rules(lintPlan(plan))).toEqual(["dependency-missing"]);
  });

  it("flags undeclared env names", () => {
    const plan = sample();
    plan.milestones = [{ ...firstMilestone(plan), body: "Uses SUPABASE_ANON_KEY here" }];
    const issues = lintPlan(plan);
    expect(rules(issues)).toEqual(["env-declared"]);
    expect(issues[0]?.milestone).toBe("M1");
  });

  it("accepts declared env names", () => {
    const plan = sample();
    plan.milestones = [{ ...firstMilestone(plan), body: "Uses SUPABASE_URL and VITE_API_URL" }];
    expect(lintPlan(plan)).toEqual([]);
  });

  it("flags unsupported stack and deploy values", () => {
    const plan = sample();
    plan.stack = { ...plan.stack, backend: "rails" };
    plan.deploy = { ...plan.deploy, frontend: "netlify" };
    const issues = lintPlan(plan);
    expect(rules(issues)).toEqual(["stack-supported", "stack-supported"]);
  });

  it("requires a smoke test", () => {
    const plan = sample();
    plan.smokeTests = [];
    expect(rules(lintPlan(plan))).toEqual(["smoke-test-present"]);
  });

  it("flags duplicate milestone ids", () => {
    const plan = sample();
    const m1 = firstMilestone(plan);
    plan.milestones = [m1, { ...m1 }];
    expect(rules(lintPlan(plan))).toEqual(["milestone-ids-unique"]);
  });

  it("warns when the estimate exceeds the budget", () => {
    const issues = lintPlan(sample(), { budgetTokens: 300000 });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.rule).toBe("size-estimate");
    expect(issues[0]?.severity).toBe("warning");
  });

  it("does not warn within the budget", () => {
    expect(lintPlan(sample(), { budgetTokens: 500000 })).toEqual([]);
  });

  it("flags secret values in raw text", () => {
    const raw = `${SAMPLE}\nJWT_SECRET=abcdefghijklmnop\n`;
    const issues = lintPlan(sample(), { rawText: raw });
    expect(rules(issues)).toEqual(["secret-value"]);
  });

  it("ignores secret-like text when raw text is not given", () => {
    expect(lintPlan(sample())).toEqual([]);
  });
});

describe("lintPlan run-valid", () => {
  function withRun(run: BuildPlan["run"]): BuildPlan {
    const plan = sample();
    if (run) plan.run = run;
    return plan;
  }

  const good = { name: "backend", command: "node server.js", cwd: "backend" };

  it("accepts a plan without a run block", () => {
    expect(rules(lintPlan(withRun(undefined)))).toEqual([]);
  });

  it("accepts a valid run block", () => {
    const plan = withRun({
      services: [good, { ...good, name: "frontend", cwd: "frontend/app" }],
      e2e: { command: "npm run e2e", cwd: "." },
    });
    expect(lintPlan(plan)).toEqual([]);
  });

  it("flags duplicate service names", () => {
    const issues = lintPlan(withRun({ services: [good, { ...good }] }));
    expect(rules(issues)).toEqual(["run-valid"]);
    expect(issues[0]?.message).toContain("more than once");
  });

  it("flags an empty or odd service name", () => {
    expect(rules(lintPlan(withRun({ services: [{ ...good, name: "" }] })))).toEqual(["run-valid"]);
    expect(rules(lintPlan(withRun({ services: [{ ...good, name: "a b" }] })))).toEqual(["run-valid"]);
  });

  it("flags an empty command, for a service and for e2e", () => {
    expect(rules(lintPlan(withRun({ services: [{ ...good, command: "  " }] })))).toEqual(["run-valid"]);
    const e2e = { services: [good], e2e: { command: "", cwd: "." } };
    expect(rules(lintPlan(withRun(e2e)))).toEqual(["run-valid"]);
  });

  it.each(["/etc", "C:\\work", "C:/work", "\\share", "..", "a/../b", "a\\..\\b", ""])(
    "flags the unsafe cwd %j",
    (cwd) => {
      expect(rules(lintPlan(withRun({ services: [{ ...good, cwd }] })))).toEqual(["run-valid"]);
      const e2e = { services: [good], e2e: { command: "x", cwd } };
      expect(rules(lintPlan(withRun(e2e)))).toEqual(["run-valid"]);
    },
  );

  it("accepts a dotted folder name that is not a parent segment", () => {
    expect(lintPlan(withRun({ services: [{ ...good, cwd: "..hidden/x" }] }))).toEqual([]);
  });
});

describe("preview", () => {
  it("lists ordered milestones and the estimate", () => {
    const expected = [
      "1. M1 Auth and user table [backend] depends on: none",
      "   - `npm test -- auth` passes",
      "   - POST /signup returns 201 and a session",
      "2. M2 Dashboard page [frontend] depends on: M1",
      "   - `npm run build` succeeds",
      '   - e2e: login then see "Welcome"',
      "Estimated tokens: 375000",
    ].join("\n");
    expect(preview(sample())).toBe(expected);
  });

  it("includes the budget when given", () => {
    expect(preview(sample(), { budgetTokens: 1000000 })).toContain("Budget tokens: 1000000");
  });
});
