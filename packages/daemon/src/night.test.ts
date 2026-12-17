import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config, Task } from "@moonlighter/agents";

const mocks = vi.hoisted(() => ({
  notify: vi.fn(async () => {}),
  openIssues: vi.fn(async () => [] as unknown[]),
  fileCoverage: vi.fn(async () => [] as unknown[]),
  planTasks: vi.fn((): unknown[] => []),
  runTask: vi.fn(),
}));

vi.mock("@moonlighter/agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@moonlighter/agents")>()),
  notify: mocks.notify,
  planTasks: mocks.planTasks,
  SonarClient: class {
    openIssues = mocks.openIssues;
    fileCoverage = mocks.fileCoverage;
  },
}));
vi.mock("@moonlighter/policy", () => ({ loadPolicy: () => ({}) }));
vi.mock("./task.ts", () => ({ runTask: mocks.runTask, STEPS: [] }));

import { Ledger } from "./ledger.ts";
import { ledgerPath, planFromSonar, reportDir, runNight } from "./night.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-night-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

const task = (id: string, estimatedTokens = 100): Task =>
  ({ id, kind: "sonar-fix", title: id, risk: "low", path: "src/a.ts", prompt: "p", value: 1, estimatedTokens }) as Task;

let n = 0;
function makeConfig(over: Partial<Config> = {}): Config {
  const dir = join(root, `c${n++}`);
  return {
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    guardrailsFile: join(dir, "guardrails.yaml"),
    budgetTokens: 1000,
    maxTasks: 5,
    sonar: { url: "https://sonar.example", projectKey: "key", gateTimeoutMinutes: 1 },
    ...over,
  } as Config;
}

/** Stand-in for runTask that records the task so the loop moves on. */
function recordWith(status: string, spend = 0) {
  mocks.runTask.mockImplementation(async ({ ledger, night, task }: any) => {
    if (spend) ledger.addSpend(night.id, task.id, spend, false);
    const outcome =
      status === "done"
        ? { status, branch: "b", sha: "abcdef1234567", files: ["src/a.ts"], gate: { status: "passed", pr: 1, url: "u" } }
        : { status, violations: [{ rule: "no_secrets", action: "block", detail: ".env" }] };
    await ledger.once(night.id, task.id, "record", async () => outcome);
    return outcome;
  });
}

beforeEach(() => {
  mocks.runTask.mockReset();
  mocks.notify.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("helpers", () => {
  it("builds the ledger path and report directory", () => {
    const config = makeConfig({ stateDir: "/s", runsDir: "/r" });
    expect(ledgerPath(config)).toBe(join("/s", "ledger.db"));
    expect(reportDir(config, { id: "abc", startedAt: "2026-03-04T05:06:07.000Z", budgetTokens: 1, tasks: [] })).toBe(
      join("/r", "2026-03-04-abc"),
    );
  });

  it("refuses to plan without a sonar project key", async () => {
    const config = makeConfig({ sonar: { url: "u", projectKey: null, gateTimeoutMinutes: 1 } });
    await expect(planFromSonar(config)).rejects.toThrow("sonar.project_key is not set");
  });

  it("plans from sonar issues and coverage", async () => {
    mocks.openIssues.mockResolvedValue(["issue"]);
    mocks.fileCoverage.mockResolvedValue(["cov"]);
    mocks.planTasks.mockReturnValue([task("x")]);
    const config = makeConfig({ maxTasks: 3 });
    expect(await planFromSonar(config)).toEqual([task("x")]);
    expect(mocks.planTasks).toHaveBeenCalledWith(["issue"], ["cov"], 3);
  });
});

describe("runNight", () => {
  it("runs every task, writes a report and releases the lock", async () => {
    recordWith("done");
    const config = makeConfig();
    const plan = vi.fn(async () => [task("a"), task("b")]);
    expect(await runNight(config, { plan })).toBe("finished");
    expect(mocks.runTask).toHaveBeenCalledTimes(2);
    expect(mocks.notify).toHaveBeenCalledWith(expect.stringContaining("2 of 2 tasks done"));
    expect(existsSync(join(config.stateDir, "daemon.lock"))).toBe(false);

    const ledger = new Ledger(ledgerPath(config));
    try {
      const night = ledger.latestNight()!;
      expect(night.status).toBe("finished");
      const report = join(reportDir(config, night), "report.md");
      expect(readFileSync(report, "utf8").length).toBeGreaterThan(0);
    } finally {
      ledger.close();
    }
  });

  it("limits the plan to maxTasks", async () => {
    recordWith("done");
    const config = makeConfig({ maxTasks: 1 });
    await runNight(config, { plan: async () => [task("a"), task("b")] });
    expect(mocks.runTask).toHaveBeenCalledTimes(1);
  });

  it("stops at a tripwire", async () => {
    recordWith("tripwire");
    const config = makeConfig();
    expect(await runNight(config, { plan: async () => [task("a"), task("b")] })).toBe("tripwire");
    expect(mocks.runTask).toHaveBeenCalledTimes(1);
    const ledger = new Ledger(ledgerPath(config));
    try {
      const night = ledger.latestNight()!;
      expect(night.status).toBe("tripwire");
      expect(ledger.events(night.id).some((e) => e.kind === "tripwire")).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("stops when the remaining tasks do not fit in the budget", async () => {
    recordWith("done");
    const config = makeConfig({ budgetTokens: 10 });
    expect(await runNight(config, { plan: async () => [task("big", 1_000_000)] })).toBe("finished");
    expect(mocks.runTask).not.toHaveBeenCalled();
  });

  it("resumes an interrupted night without planning again", async () => {
    recordWith("done");
    const config = makeConfig();
    const ledger = new Ledger(ledgerPath(config));
    ledger.createNight({ id: "old1", startedAt: "2026-01-01T00:00:00.000Z", budgetTokens: 1000, tasks: [task("a"), task("b")] });
    // "a" was interrupted mid-way, so it is finished before "b" is started.
    await ledger.once("old1", "a", "branch", async () => "x");
    ledger.close();

    const plan = vi.fn(async () => [task("never")]);
    expect(await runNight(config, { plan })).toBe("finished");
    expect(plan).not.toHaveBeenCalled();
    expect(mocks.runTask.mock.calls.map((c) => c[0].task.id)).toEqual(["a", "b"]);

    const check = new Ledger(ledgerPath(config));
    try {
      expect(check.events("old1").some((e) => e.kind === "restart")).toBe(true);
    } finally {
      check.close();
    }
  });

  it("schedules one pull-the-plug kill within the window", async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      recordWith("done");
      const inner = mocks.runTask.getMockImplementation()!;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      mocks.runTask.mockImplementation(async (arg: unknown) => {
        await gate;
        return inner(arg);
      });
      const config = makeConfig();
      const run = runNight(config, { plan: async () => [task("a")], pullThePlugWithinMinutes: 1 });
      await vi.advanceTimersByTimeAsync(61_000);
      release();
      await run;
      expect(kill).toHaveBeenCalledWith(process.pid, "SIGKILL");

      const ledger = new Ledger(ledgerPath(config));
      try {
        const night = ledger.latestNight()!;
        expect(ledger.events(night.id).filter((e) => e.kind === "pull-the-plug")).toHaveLength(1);
      } finally {
        ledger.close();
      }
    } finally {
      kill.mockRestore();
    }
  });
});
