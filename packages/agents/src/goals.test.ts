import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { describeGoals, evaluateGoals, loadGoals, parseGoals, type Goal } from "./goals.ts";
import { planTasks, type Task } from "./planner.ts";
import type { FileCoverage, SonarIssue } from "./sonar.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-goals-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

const cov: Goal = { kind: "coverage", title: "Cover policy", path: "packages/policy", target: 80 };
const iss: Goal = { kind: "issues", title: "No serious", severities: ["BLOCKER", "CRITICAL"], maxOpen: 0 };

const issue = (key: string, severity: string, path = "src/x.ts"): SonarIssue => ({
  key, path, severity, type: "CODE_SMELL", rule: "ts:S1", message: "m", line: 1,
});
const file = (path: string, coverage: number, uncoveredLines = 5): FileCoverage => ({ path, coverage, uncoveredLines });

describe("parseGoals", () => {
  it("reads both kinds", () => {
    const goals = parseGoals(`
goals:
  - title: Cover the policy engine
    kind: coverage
    path: packages/policy/
    target: 80
  - title: No serious issues left
    kind: issues
    severities: [blocker, Critical]
    max_open: 0
`);
    expect(goals).toEqual([
      { kind: "coverage", title: "Cover the policy engine", path: "packages/policy", target: 80 },
      { kind: "issues", title: "No serious issues left", severities: ["BLOCKER", "CRITICAL"], maxOpen: 0 },
    ]);
  });

  it("gives [] for an empty file or no goals key", () => {
    expect(parseGoals("")).toEqual([]);
    expect(parseGoals("other: 1")).toEqual([]);
  });

  const bad = (entry: string, message: string) =>
    expect(() => parseGoals(`goals:\n${entry}`)).toThrow(message);

  it("rejects invalid goals with a message naming the goal", () => {
    expect(() => parseGoals("goals: nope")).toThrow('"goals" must be a list');
    bad("  - kind: coverage", 'goal 1: "title" is required');
    bad("  - 5", 'goal 1: "title" is required');
    bad("  - title: T\n    kind: wat", 'goal 1 ("T"): unknown kind "wat"');
    bad("  - title: T\n    kind: coverage\n    target: 80", '"path" is required');
    bad("  - title: T\n    kind: coverage\n    path: /abs\n    target: 80", "relative to the repo");
    bad("  - title: T\n    kind: coverage\n    path: C:/abs\n    target: 80", "relative to the repo");
    bad("  - title: T\n    kind: coverage\n    path: a/../b\n    target: 80", '".."');
    bad("  - title: T\n    kind: coverage\n    path: a\n    target: 0", "from 1 to 100");
    bad("  - title: T\n    kind: coverage\n    path: a\n    target: 101", "from 1 to 100");
    bad("  - title: T\n    kind: coverage\n    path: a\n    target: high", "from 1 to 100");
    bad("  - title: T\n    kind: issues\n    severities: []\n    max_open: 0", "non-empty list");
    bad("  - title: T\n    kind: issues\n    max_open: 0", "non-empty list");
    bad("  - title: T\n    kind: issues\n    severities: [MAJOR]\n    max_open: -1", "non-negative integer");
    bad("  - title: T\n    kind: issues\n    severities: [MAJOR]\n    max_open: 1.5", "non-negative integer");
    bad("  - title: T\n    kind: issues\n    severities: [MAJOR]", "non-negative integer");
  });
});

describe("loadGoals", () => {
  it("returns [] for null and for a missing file", () => {
    expect(loadGoals(null)).toEqual([]);
    expect(loadGoals(join(root, "missing.yaml"))).toEqual([]);
  });

  it("loads a valid file and throws on an invalid one", () => {
    const ok = join(root, "ok.yaml");
    writeFileSync(ok, "goals:\n  - title: T\n    kind: issues\n    severities: [MAJOR]\n    max_open: 2\n");
    expect(loadGoals(ok)).toHaveLength(1);
    const broken = join(root, "broken.yaml");
    writeFileSync(broken, "goals:\n  - kind: issues\n");
    expect(() => loadGoals(broken)).toThrow(/broken\.yaml.*"title" is required/);
  });
});

describe("evaluateGoals", () => {
  it("checks coverage per file and ignores test files", () => {
    const files = [
      file("packages/policy/a.ts", 90),
      file("packages/policy/b.ts", 50),
      file("packages/policy/c.ts", 70),
      file("packages/policy/a.test.ts", 0),
      file("packages/policy-other/z.ts", 0),
    ];
    const [status] = evaluateGoals([cov], [], files);
    expect(status).toMatchObject({ met: false, detail: "2 of 3 files below 80%, lowest packages/policy/b.ts (50%)" });
    expect(evaluateGoals([cov], [], [file("packages/policy/a.ts", 80), file("packages/policy/a.test.ts", 1)])[0]).toMatchObject({
      met: true,
    });
  });

  it("is not met without matching files", () => {
    const [status] = evaluateGoals([cov], [], [file("packages/policy/a.test.ts", 100), file("other/a.ts", 100)]);
    expect(status).toMatchObject({ met: false, detail: "no coverage data for packages/policy" });
  });

  it("counts open issues of the listed severities", () => {
    const issues = [issue("a", "BLOCKER"), issue("b", "MAJOR"), issue("c", "CRITICAL")];
    expect(evaluateGoals([iss], issues, [])[0]).toMatchObject({ met: false, detail: "2 open (max 0)" });
    expect(evaluateGoals([{ ...iss, maxOpen: 2 }], issues, [])[0]).toMatchObject({ met: true });
    expect(evaluateGoals([iss], [issue("b", "MAJOR")], [])[0]).toMatchObject({ met: true, detail: "0 open (max 0)" });
  });
});

describe("planTasks with goals", () => {
  const files = [
    file("packages/policy/low.ts", 40, 4),
    file("packages/policy/high.ts", 95, 40),
    file("packages/policy/low.test.ts", 0, 50),
    file("src/big.ts", 10, 90),
  ];

  it("plans exactly as before without goals", () => {
    const tasks = planTasks([issue("a", "MAJOR")], files, 10);
    expect(tasks.map((t) => t.id)).toEqual(["test-src-big-ts", "fix-src-x-ts"]);
    expect(tasks.some((t) => t.goal !== undefined)).toBe(false);
  });

  it("boosts tasks serving an unmet coverage goal and skips files at target", () => {
    const tasks = planTasks([], files, 10, [cov]);
    const low = tasks.find((t) => t.path === "packages/policy/low.ts")!;
    expect(low).toMatchObject({ goal: "Cover policy", value: 3 }); // 4 uncovered lines: no floor, value 1 x 3
    expect(tasks.map((t) => t.path)).toEqual(["src/big.ts", "packages/policy/low.ts"]);
    expect(tasks.find((t) => t.path === "src/big.ts")!.goal).toBeUndefined();
  });

  it("boosts fix tasks that cover a listed severity", () => {
    const issues = [issue("a", "CRITICAL", "src/a.ts"), issue("b", "MAJOR", "src/b.ts"), issue("c", "MAJOR", "src/b.ts"), issue("d", "MAJOR", "src/b.ts")];
    const tasks = planTasks(issues, [], 10, [iss]);
    expect(tasks.find((t) => t.path === "src/a.ts")).toMatchObject({ goal: "No serious", value: 24, severities: ["CRITICAL"] });
    expect(tasks.find((t) => t.path === "src/b.ts")).toMatchObject({ value: 15 });
    expect(tasks[0]?.path).toBe("src/a.ts");
  });

  it("does not boost anything for a met goal and keeps the cut to maxTasks", () => {
    const met: Goal = { ...cov, target: 30 };
    const tasks = planTasks([], files, 10, [met]);
    expect(tasks.some((t) => t.goal !== undefined)).toBe(false);
    expect(tasks.map((t) => t.path)).toEqual(["src/big.ts"]);
    expect(planTasks([], files, 1, [cov])).toHaveLength(1);
  });
});

describe("describeGoals", () => {
  const task = (id: string, goal: string | undefined, estimatedTokens: number): Task => ({
    id, kind: "add-tests", title: id, risk: "low", path: "p", prompt: "", value: 3, estimatedTokens, goal,
  });
  const statuses = evaluateGoals([cov, iss], [], [file("packages/policy/a.ts", 10)]);

  it("says so when there are no goals", () => {
    expect(describeGoals([], [], 1)).toBe("No goals configured.");
  });

  it("lists serving tasks and says they fit", () => {
    const text = describeGoals(statuses, [task("t1", "Cover policy", 1000), task("t2", undefined, 5)], 5000);
    expect(text).toContain("[ ] Cover policy: 1 of 1 files below 80%, lowest packages/policy/a.ts (10%)");
    expect(text).toContain("[x] No serious: 0 open (max 0)");
    expect(text).toContain("t1  ~1,000 tokens");
    expect(text).not.toContain("t2");
    expect(text).toContain("fits in budget");
  });

  it("says how many tokens are missing", () => {
    const text = describeGoals(statuses, [task("t1", "Cover policy", 1000), task("t3", "Cover policy", 1000)], 1500);
    expect(text).toContain("needs 500 more tokens");
  });

  it("says when no task serves a goal", () => {
    expect(describeGoals(statuses, [task("t2", undefined, 5)], 100)).toContain("No planned task serves an unmet goal.");
  });
});
