import { afterEach, describe, expect, it, vi } from "vitest";
import { notify } from "./dispatcher.ts";
import { planTasks } from "./planner.ts";
import { renderReport, type NightReport } from "./reporter.ts";
import { SonarClient, type SonarIssue } from "./sonar.ts";
import { tokensFromUsage } from "./worker.ts";

const issue = (key: string, path: string, type = "CODE_SMELL"): SonarIssue => ({
  key, path, type, rule: "ts:S1", severity: "MAJOR", message: "tidy this", line: 3,
});

describe("Planner", () => {
  it("groups safe issues by file and leaves vulnerabilities for a human", () => {
    const tasks = planTasks([issue("a", "src/x.ts"), issue("b", "src/x.ts"), issue("c", "src/y.ts", "VULNERABILITY")], [], 10);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: "fix-src-x-ts", value: 10, risk: "low" });
  });

  it("adds test tasks only for under-covered source files", () => {
    const tasks = planTasks([], [
      { path: "src/pay.ts", coverage: 20, uncoveredLines: 90 },
      { path: "src/ok.ts", coverage: 95, uncoveredLines: 90 },
      { path: "test/pay.test.ts", coverage: 0, uncoveredLines: 90 },
    ], 10);
    expect(tasks.map((t) => t.path)).toEqual(["src/pay.ts"]);
  });
});

describe("SonarClient", () => {
  const client = (responses: Record<string, unknown>) =>
    new SonarClient("https://sonar.test", "proj", "t", (async (input: string) => {
      const body = responses[new URL(input).pathname];
      return body ? Response.json(body) : new Response("", { status: 404 });
    }) as typeof fetch);

  it("maps issues to repo paths", async () => {
    const issues = await client({
      "/api/issues/search": { issues: [{ key: "k", rule: "r", component: "proj:src/a.ts", line: 7 }] },
    }).openIssues();
    expect(issues[0]).toMatchObject({ path: "src/a.ts", line: 7 });
  });

  it("reads per-file coverage", async () => {
    const files = await client({
      "/api/measures/component_tree": {
        components: [
          { path: "src/a.ts", measures: [{ metric: "coverage", value: "41.5" }, { metric: "uncovered_lines", value: "12" }] },
          { path: "README.md", measures: [] },
        ],
      },
    }).fileCoverage();
    expect(files).toEqual([{ path: "src/a.ts", coverage: 41.5, uncoveredLines: 12 }]);
  });

  it("does not report a gate result for an older commit", async () => {
    const c = client({
      "/api/project_pull_requests/list": { pullRequests: [{ key: "4", commit: { sha: "old" } }] },
      "/api/qualitygates/project_status": { projectStatus: { status: "OK" } },
    });
    expect(await c.pullRequestGate(4, "new")).toBeNull();
    expect(await c.pullRequestGate(4, "old")).toBe("OK");
  });

  it("throws on an HTTP error", async () => {
    await expect(client({}).openIssues()).rejects.toThrow(/answered 404/);
  });
});

describe("Worker usage parsing", () => {
  it("reads either key style and returns null when there is none", () => {
    expect(tokensFromUsage({ input_tokens: 100, output_tokens: 20, cost: 3 })).toBe(120);
    expect(tokensFromUsage({ inputTokens: 5, outputTokens: 5 })).toBe(10);
    expect(tokensFromUsage({ cost: 3 })).toBeNull();
    expect(tokensFromUsage(undefined)).toBeNull();
  });
});

describe("Reporter", () => {
  it("separates done, blocked and needs-you", () => {
    const task = (id: string) => ({ id, kind: "sonar-fix" as const, title: id, risk: "low" as const, path: "", prompt: "", value: 1, estimatedTokens: 1 });
    const night: NightReport = {
      id: "n1", startedAt: "2026-12-18T00:00:00Z", status: "finished", budgetTokens: 1000,
      dropped: [task("too-big")],
      events: [{ at: "03:12", kind: "restart", detail: "resumed" }],
      tasks: [
        { task: task("good"), tokens: 5, tokensEstimated: false, outcome: { status: "done", branch: "b", sha: "abc", files: ["src/a.ts"], gate: { status: "passed", pr: 2, url: "u" } } },
        { task: task("red"), tokens: 5, tokensEstimated: true, outcome: { status: "done", branch: "b", sha: "abc", files: [], gate: { status: "failed", pr: 3, url: "u" } } },
        { task: task("nope"), tokens: 5, tokensEstimated: false, outcome: { status: "blocked", violations: [{ rule: "no_secrets", action: "block", detail: ".env" }] } },
      ],
    };
    const md = renderReport(night);
    const part = (from: string, to: string) => md.slice(md.indexOf(from), md.indexOf(to));
    expect(part("## Done", "## Blocked")).toContain("good");
    expect(part("## Done", "## Blocked")).not.toContain("red");
    expect(part("## Blocked", "## Needs")).toContain("no_secrets");
    expect(part("## Needs", "## What")).toContain("too-big");
    expect(md).toContain("partly estimated");
    expect(md).not.toContain("## Goals");
  });

  it("shows a goals section with planned task counts", () => {
    const md = renderReport({
      id: "n2", startedAt: "2026-12-18T00:00:00Z", status: "finished", budgetTokens: 10, tasks: [], dropped: [], events: [],
      goals: [
        { title: "Cover it", met: false, detail: "2 files below 80%", planned: 2 },
        { title: "One fix", met: false, detail: "1 open (max 0)", planned: 1 },
        { title: "Clean", met: true, detail: "0 open (max 0)", planned: 0 },
      ],
    });
    expect(md).toContain("## Goals");
    expect(md).toContain("- [ ] Cover it — 2 files below 80% (planned: 2 tasks)");
    expect(md).toContain("- [ ] One fix — 1 open (max 0) (planned: 1 task)");
    expect(md).toContain("- [x] Clean — 0 open (max 0)\n");
  });

  it("shows the budget line only when the night was topped up", () => {
    const base: NightReport = { id: "n3", startedAt: "2026-12-18T00:00:00Z", status: "finished", budgetTokens: 1500, tasks: [], dropped: [], events: [] };
    expect(renderReport(base)).not.toContain("Budget:");
    const md = renderReport({ ...base, toppedUpTokens: 500 });
    expect(md).toContain("Budget: 1,500 tokens (original 1,000 + 500 topped up)");
    expect(md).toContain("of 1,500");
  });
});

describe("Dispatcher", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("does nothing without a topic and survives a network failure", async () => {
    vi.stubEnv("NTFY_TOPIC", "");
    expect(await notify("hi")).toBe(false);
    vi.stubEnv("NTFY_TOPIC", "t");
    expect(await notify("hi", (async () => { throw new Error("offline"); }) as typeof fetch)).toBe(false);
    expect(await notify("hi", (async () => new Response("")) as typeof fetch)).toBe(true);
  });
});

describe("renderReport messages", () => {
  const base: NightReport = { id: "n4", startedAt: "2026-12-18T00:00:00Z", status: "finished", budgetTokens: 10, tasks: [], dropped: [], events: [] };

  it("lists messages from the phone with the not-acted-on note, only when there are any", () => {
    expect(renderReport(base)).not.toContain("Messages from you");
    expect(renderReport({ ...base, messages: [] })).not.toContain("Messages from you");
    const md = renderReport({ ...base, messages: [{ at: "2026-12-18T01:00:00.000Z", kind: "goal", text: "line1\nline2" }] });
    expect(md).toContain("## Messages from you");
    expect(md).toContain("- 2026-12-18T01:00:00.000Z (goal): line1\n  line2");
    expect(md).toContain("Moonlighter saved these but does not act on them automatically yet.");
  });
});
