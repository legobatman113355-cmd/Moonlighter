import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

import { postToInbox, takeInbox } from "./inbox.ts";
import { Ledger } from "./ledger.ts";
import { goalStatuses, ledgerPath, planFromSonar, planWithGoals, reportDir, runNight, UnattendedError } from "./night.ts";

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
    topupWaitMinutes: 0,
    maxTopupTokens: 1_000_000,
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
    expect(mocks.planTasks).toHaveBeenCalledWith(["issue"], ["cov"], 3, []);
  });

  it("passes goals to the planner and evaluates them", async () => {
    const goalsFile = join(root, "goals.yaml");
    writeFileSync(goalsFile, "goals:\n  - title: G\n    kind: issues\n    severities: [MAJOR]\n    max_open: 0\n");
    mocks.openIssues.mockResolvedValue([{ severity: "MAJOR" }]);
    mocks.fileCoverage.mockResolvedValue([]);
    mocks.planTasks.mockReturnValue([]);
    const config = makeConfig({ goalsFile });
    const { goals } = await planWithGoals(config);
    expect(goals).toMatchObject([{ met: false, detail: "1 open (max 0)" }]);
    expect((mocks.planTasks.mock.calls.at(-1) as unknown[])[3]).toHaveLength(1);
    expect(await goalStatuses(config)).toHaveLength(1);
  });

  it("does not call sonar for goal statuses when there are no goals", async () => {
    mocks.openIssues.mockClear();
    expect(await goalStatuses(makeConfig({ goalsFile: null }))).toEqual([]);
    expect(mocks.openIssues).not.toHaveBeenCalled();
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

  it("records goal statuses once for a new night and shows them in the report", async () => {
    recordWith("done");
    const config = makeConfig();
    const goals = vi.fn(async () => [
      { goal: { kind: "issues" as const, title: "G", severities: ["MAJOR"], maxOpen: 0 }, met: false, detail: "1 open (max 0)" },
    ]);
    const plan = async () => [{ ...task("a"), goal: "G" }];
    await runNight(config, { plan, goals });
    expect(goals).toHaveBeenCalledTimes(1);
    const ledger = new Ledger(ledgerPath(config));
    try {
      const night = ledger.latestNight()!;
      const stored = ledger.events(night.id).filter((e) => e.kind === "goals");
      expect(stored.map((e) => JSON.parse(e.detail))).toEqual([[{ title: "G", met: false, detail: "1 open (max 0)" }]]);
      const report = ledger.report(night, "finished");
      expect(report.goals).toEqual([{ title: "G", met: false, detail: "1 open (max 0)", planned: 1 }]);
      expect(report.events.some((e) => e.kind === "goals")).toBe(false);
      expect(readFileSync(join(reportDir(config, night), "report.md"), "utf8")).toContain("- [ ] G — 1 open (max 0) (planned: 1 task)");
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

describe("budget top-up", () => {
  const WAIT = { topupWaitMs: 5000, topupPollMs: 5 };

  async function until(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 500 && !condition(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(condition()).toBe(true);
  }

  const post = (config: Config, tokens: number) =>
    postToInbox(config.stateDir, { type: "topup", tokens, at: new Date().toISOString() });

  /** What the ledger holds for the latest night. */
  function look(config: Config) {
    const ledger = new Ledger(ledgerPath(config));
    try {
      const night = ledger.latestNight()!;
      const events = ledger.events(night.id);
      const report = join(reportDir(config, night), "report.md");
      return {
        night,
        events,
        kinds: events.map((e) => e.kind),
        budget: ledger.budget(night.id),
        report: existsSync(report) ? readFileSync(report, "utf8") : null,
      };
    } finally {
      ledger.close();
    }
  }

  function interrupted(config: Config, ...kinds: string[]) {
    const ledger = new Ledger(ledgerPath(config));
    ledger.createNight({ id: "old1", startedAt: "2026-01-01T00:00:00.000Z", budgetTokens: 1000, tasks: [task("big", 1500)] });
    ledger.event("old1", "topup-request", JSON.stringify({ needed: 500, tasks: ["big"] }));
    for (const kind of kinds) ledger.event("old1", kind, "{}");
    ledger.close();
  }

  it("asks for a top-up, runs the dropped task once it arrives and reports the new budget", async () => {
    recordWith("done", 100);
    const config = makeConfig();
    const notify = vi.fn(async (_message: string) => {});
    const run = runNight(config, { plan: async () => [task("big", 1500)], notify, ...WAIT });
    await until(() => notify.mock.calls.length > 0);
    post(config, 600);
    expect(await run).toBe("finished");

    expect(mocks.runTask).toHaveBeenCalledTimes(1);
    const message = notify.mock.calls[0]![0];
    expect(message).toContain("big");
    expect(message).toContain("500 more tokens");
    expect(message).toContain("Reply with: moonlighter topup 500");
    const seen = look(config);
    expect(seen.events.find((e) => e.kind === "topup-request")!.detail).toBe(JSON.stringify({ needed: 500, tasks: ["big"] }));
    expect(seen.events.find((e) => e.kind === "topup")!.detail).toBe(JSON.stringify({ tokens: 600 }));
    expect(seen.budget).toBe(1600);
    expect(seen.report).toContain("Budget: 1,600 tokens (original 1,000 + 600 topped up)");
    expect(seen.report).not.toContain("did not fit");
  });

  it("ends the night when no answer arrives, lists the dropped tasks and survives a failing push", async () => {
    recordWith("done");
    const config = makeConfig();
    const notify = vi.fn(async () => { throw new Error("offline"); });
    const status = await runNight(config, { plan: async () => [task("big", 1500)], notify, topupWaitMs: 60, topupPollMs: 10 });
    expect(status).toBe("finished");
    expect(mocks.runTask).not.toHaveBeenCalled();
    const seen = look(config);
    expect(seen.kinds).toContain("topup-request");
    expect(seen.kinds).toContain("topup-expired");
    expect(seen.kinds).not.toContain("topup");
    expect(seen.report).toContain("Not started: it did not fit in the token budget.");
    expect(seen.report).not.toContain("Budget:");
  });

  it("does not ask or wait when topup_wait_minutes is 0", async () => {
    recordWith("done");
    const config = makeConfig({ topupWaitMinutes: 0 });
    const notify = vi.fn(async (_message: string) => {});
    post(config, 600);
    expect(await runNight(config, { plan: async () => [task("big", 1500)], notify })).toBe("finished");
    expect(notify).not.toHaveBeenCalled();
    expect(look(config).kinds).not.toContain("topup-request");
    expect(mocks.runTask).not.toHaveBeenCalled();
  });

  it("does not ask when the whole night's top-up limit is already used", async () => {
    recordWith("done");
    const config = makeConfig({ maxTopupTokens: 0 });
    const notify = vi.fn(async (_message: string) => {});
    expect(await runNight(config, { plan: async () => [task("big", 1500)], notify, ...WAIT })).toBe("finished");
    expect(notify).not.toHaveBeenCalled();
  });

  it("clamps top-ups to the per-night cap and ignores what is above it", async () => {
    recordWith("done");
    const config = makeConfig({ maxTopupTokens: 300 });
    const notify = vi.fn(async (_message: string) => {});
    post(config, 200);
    post(config, 500);
    post(config, 50);
    expect(await runNight(config, { plan: async () => [task("big", 1500)], notify, ...WAIT })).toBe("finished");
    // 1000 + 300 is still short of 1500, and the cap is spent, so the night ends without asking again.
    expect(mocks.runTask).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1); // the request only: the night-end message does not go through this injected notifier
    const seen = look(config);
    expect(seen.events.filter((e) => e.kind === "topup").map((e) => JSON.parse(e.detail).tokens)).toEqual([200, 100]);
    expect(seen.events.filter((e) => e.kind === "topup-capped")).toHaveLength(2);
    expect(seen.budget).toBe(1300);
    expect(seen.report).toContain("Budget: 1,300 tokens (original 1,000 + 300 topped up)");
  });

  it("scales the amount needed by how much finished tasks overran their estimates", async () => {
    recordWith("done", 300);
    const config = makeConfig();
    const notify = vi.fn(async (_message: string) => {});
    await runNight(config, { plan: async () => [task("a", 100), task("b", 1000)], notify, topupWaitMs: 30, topupPollMs: 10 });
    const request = look(config).events.find((e) => e.kind === "topup-request")!;
    // a cost 3x its estimate, so b counts as 3000 against the 700 left
    expect(JSON.parse(request.detail)).toEqual({ needed: 2300, tasks: ["b"] });
  });

  it("does not notify again when a resumed night still waits for its answer", async () => {
    recordWith("done", 100);
    const config = makeConfig();
    interrupted(config);
    const notify = vi.fn(async (_message: string) => {});
    const run = runNight(config, { plan: async () => [], notify, ...WAIT });
    await new Promise((r) => setTimeout(r, 50)); // still waiting the full time again
    post(config, 600);
    expect(await run).toBe("finished");
    expect(mocks.runTask).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls.filter(([m]) => String(m).includes("Reply with"))).toHaveLength(0);
    expect(look(config).kinds.filter((k) => k === "topup-request")).toHaveLength(1);
  });

  it("does not ask again after a recorded answer or expiry", async () => {
    recordWith("done");
    const config = makeConfig();
    interrupted(config, "topup-expired");
    const notify = vi.fn(async (_message: string) => {});
    expect(await runNight(config, { plan: async () => [], notify, ...WAIT })).toBe("finished");
    expect(mocks.runTask).not.toHaveBeenCalled();
    expect(notify.mock.calls.filter(([m]) => String(m).includes("Reply with"))).toHaveLength(0);
  });

  it("stops, leaving the night running, when a stop request comes during the wait", async () => {
    recordWith("done");
    const config = makeConfig();
    const notify = vi.fn(async (_message: string) => {});
    const run = runNight(config, { plan: async () => [task("big", 1500)], notify, ...WAIT });
    await until(() => notify.mock.calls.length > 0);
    writeFileSync(join(config.stateDir, "stop-requested"), "x");
    expect(await run).toBe("stopped");
    expect(mocks.runTask).not.toHaveBeenCalled();
    const seen = look(config);
    expect(seen.night.status).toBe("running");
    expect(seen.kinds).toContain("stop");
    expect(seen.report).toBeNull();
  });

  it("uses the real notifier and the configured minutes by default", async () => {
    recordWith("done");
    const config = makeConfig({ topupWaitMinutes: 0.0005 }); // 30 ms
    await runNight(config, { plan: async () => [task("big", 1500)], topupPollMs: 10 });
    expect(mocks.notify).toHaveBeenCalledWith(expect.stringContaining("moonlighter topup 500"));
    expect(look(config).kinds).toContain("topup-expired");
  });
});

describe("awake mode, power watchdog and stop", () => {
  const AWAKE_CONFIG = { awake: true, minBatteryPercent: 20 } as const;

  function fakeAwake(readings: { onBattery: boolean; percent: number | null }[]) {
    const release = vi.fn(async () => {});
    const startAwake = vi.fn(async (_options: { stateDir: string }) => ({ notes: ["awake test note"], release }));
    let i = 0;
    const readPower = vi.fn(async () => readings[Math.min(i++, readings.length - 1)]!);
    return { startAwake, readPower, release };
  }

  function kinds(config: Config) {
    const ledger = new Ledger(ledgerPath(config));
    try {
      const night = ledger.latestNight()!;
      return { night, kinds: ledger.events(night.id).map((e) => e.kind) };
    } finally {
      ledger.close();
    }
  }

  it("starts awake mode, logs its notes and releases it", async () => {
    recordWith("done");
    const config = makeConfig(AWAKE_CONFIG);
    const awake = fakeAwake([{ onBattery: false, percent: null }]);
    expect(await runNight(config, { plan: async () => [task("a")], awake })).toBe("finished");
    expect(awake.startAwake).toHaveBeenCalledWith({ stateDir: config.stateDir });
    expect(awake.release).toHaveBeenCalledTimes(1);
    const log = readFileSync(join(reportDir(config, kinds(config).night), "night.log"), "utf8");
    expect(log).toContain("awake test note");
  });

  it("does not start awake mode when the config turns it off", async () => {
    recordWith("done");
    const awake = fakeAwake([{ onBattery: true, percent: 1 }]);
    await runNight(makeConfig({ awake: false }), { plan: async () => [task("a")], awake });
    expect(awake.startAwake).not.toHaveBeenCalled();
    expect(awake.readPower).not.toHaveBeenCalled();
  });

  it("refuses the night when require_awake is on and awake mode is not confirmed", async () => {
    const awake = fakeAwake([{ onBattery: false, percent: null }]);
    awake.startAwake.mockResolvedValueOnce({ notes: ["could not read LIDACTION from powercfg; it is left alone"], release: awake.release });
    const plan = vi.fn(async () => [task("a")]);
    const config = makeConfig({ ...AWAKE_CONFIG, requireAwake: true });
    await expect(runNight(config, { plan, awake })).rejects.toBeInstanceOf(UnattendedError);
    expect(plan).not.toHaveBeenCalled();
    expect(awake.release).toHaveBeenCalledTimes(1);
  });

  it("refuses the night when require_awake is on but awake is off in the config", async () => {
    const awake = fakeAwake([{ onBattery: false, percent: null }]);
    const config = makeConfig({ awake: false, requireAwake: true });
    await expect(runNight(config, { plan: async () => [task("a")], awake })).rejects.toThrow(/awake: false/);
  });

  it("runs the night when require_awake is on and awake mode is confirmed", async () => {
    recordWith("done");
    const awake = fakeAwake([{ onBattery: false, percent: null }]);
    const config = makeConfig({ ...AWAKE_CONFIG, requireAwake: true });
    expect(await runNight(config, { plan: async () => [task("a")], awake })).toBe("finished");
  });

  it("releases awake mode even when the night throws", async () => {
    const awake = fakeAwake([{ onBattery: false, percent: null }]);
    await expect(runNight(makeConfig(AWAKE_CONFIG), { plan: async () => { throw new Error("no plan"); }, awake })).rejects.toThrow("no plan");
    expect(awake.release).toHaveBeenCalledTimes(1);
  });

  it("pauses before a task while on low battery, notifies once, and resumes", async () => {
    recordWith("done");
    const config = makeConfig(AWAKE_CONFIG);
    const low = { onBattery: true, percent: 10 };
    const awake = fakeAwake([low, low, low, { onBattery: true, percent: 50 }]);
    const status = await runNight(config, { plan: async () => [task("a")], awake, powerPollMs: 5 });
    expect(status).toBe("finished");
    expect((mocks.notify.mock.calls as unknown[][]).filter(([m]) => String(m).includes("paused"))).toHaveLength(1);
    const { kinds: k } = kinds(config);
    expect(k.filter((x) => x === "power-pause")).toHaveLength(1);
    expect(k.filter((x) => x === "power-resume")).toHaveLength(1);
    expect(k.indexOf("power-pause")).toBeLessThan(k.indexOf("power-resume"));
    expect(mocks.runTask).toHaveBeenCalledTimes(1);
  });

  it("treats a failing power probe as fine", async () => {
    recordWith("done");
    const awake = { ...fakeAwake([]), readPower: vi.fn(async () => { throw new Error("probe"); }) };
    expect(await runNight(makeConfig(AWAKE_CONFIG), { plan: async () => [task("a")], awake })).toBe("finished");
  });

  it("stops between tasks on a stop request, leaves the night running, and the next start resumes it", async () => {
    const config = makeConfig(AWAKE_CONFIG);
    const awake = fakeAwake([{ onBattery: false, percent: null }]);
    mocks.runTask.mockImplementation(async ({ ledger, night, task }: any) => {
      const outcome = { status: "done", branch: "b", sha: "abcdef1234567", files: ["src/a.ts"], gate: { status: "passed", pr: 1, url: "u" } };
      await ledger.once(night.id, task.id, "record", async () => outcome);
      writeFileSync(join(config.stateDir, "stop-requested"), "x"); // arrives while the first task runs
      return outcome;
    });
    expect(await runNight(config, { plan: async () => [task("a"), task("b")], awake })).toBe("stopped");
    expect(mocks.runTask).toHaveBeenCalledTimes(1);
    expect(awake.release).toHaveBeenCalledTimes(1);
    expect(existsSync(join(config.stateDir, "stop-requested"))).toBe(false);
    expect(existsSync(join(config.stateDir, "daemon.lock"))).toBe(false);
    const first = kinds(config);
    expect(first.kinds).toContain("stop");
    expect(existsSync(join(reportDir(config, first.night), "report.md"))).toBe(false);

    recordWith("done");
    expect(await runNight(config, { plan: async () => [], awake })).toBe("finished");
    expect(mocks.runTask).toHaveBeenCalledTimes(2);
    expect(kinds(config).night.id).toBe(first.night.id);
  });

  it("ignores a stale stop request left from before the daemon started", async () => {
    recordWith("done");
    const config = makeConfig(AWAKE_CONFIG);
    mkdirSync(config.stateDir, { recursive: true });
    writeFileSync(join(config.stateDir, "stop-requested"), "old");
    const awake = fakeAwake([{ onBattery: false, percent: null }]);
    expect(await runNight(config, { plan: async () => [task("a")], awake })).toBe("finished");
  });

  it("stops while paused for power", async () => {
    const config = makeConfig(AWAKE_CONFIG);
    const awake = fakeAwake([{ onBattery: true, percent: 5 }]);
    const run = runNight(config, { plan: async () => [task("a")], awake, powerPollMs: 20 });
    for (let i = 0; i < 200 && !existsSync(join(config.stateDir, "ledger.db")); i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(join(config.stateDir, "stop-requested"), "x");
    expect(await run).toBe("stopped");
    expect(mocks.runTask).not.toHaveBeenCalled();
    expect(kinds(config).kinds).toContain("power-pause");
  });
});

describe("instructions from the phone", () => {
  const events = (config: Config) => {
    const ledger = new Ledger(ledgerPath(config));
    try {
      return ledger.events(ledger.latestNight()!.id);
    } finally {
      ledger.close();
    }
  };
  const send = (config: Config, text: string, kind: "instruction" | "goal" = "instruction") =>
    postToInbox(config.stateDir, { type: "instruction", kind, text, at: "2026-12-18T01:00:00.000Z" });

  it("records instructions between tasks, shows them in the report and leaves top-ups in the inbox", async () => {
    const config = makeConfig();
    mocks.runTask.mockImplementation(async ({ ledger, night, task }: any) => {
      const outcome = { status: "done", branch: "b", sha: "abcdef1234567", files: ["src/a.ts"], gate: { status: "passed", pr: 1, url: "u" } };
      await ledger.once(night.id, task.id, "record", async () => outcome);
      if (task.id === "a") {
        send(config, "focus on the parser", "goal");
        postToInbox(config.stateDir, { type: "topup", tokens: 5, at: "x" });
      }
      return outcome;
    });
    expect(await runNight(config, { plan: async () => [task("a"), task("b")] })).toBe("finished");
    const saved = events(config).filter((e) => e.kind === "instruction");
    expect(saved.map((e) => JSON.parse(e.detail))).toEqual([{ kind: "goal", text: "focus on the parser" }]);
    expect(takeInbox(config.stateDir).map((m) => m.type)).toEqual(["topup"]);
    const ledger = new Ledger(ledgerPath(config));
    const night = ledger.latestNight()!;
    ledger.close();
    const report = readFileSync(join(reportDir(config, night), "report.md"), "utf8");
    expect(report).toContain("## Messages from you");
    expect(report).toContain("(goal): focus on the parser");
    expect(report).not.toContain("`instruction`");
  });

  it("does not take instructions while waiting for a top-up, but records them at the next checkpoint", async () => {
    recordWith("done");
    const config = makeConfig();
    mkdirSync(config.stateDir, { recursive: true });
    const run = runNight(config, { plan: async () => [task("big", 1500)], topupWaitMs: 5000, topupPollMs: 10 });
    for (let i = 0; i < 500 && !events0(config).includes("topup-request"); i++) await new Promise((r) => setTimeout(r, 10));
    send(config, "hello");
    postToInbox(config.stateDir, { type: "topup", tokens: 600, at: new Date().toISOString() });
    expect(await run).toBe("finished");
    const kinds = events(config).map((e) => e.kind);
    expect(kinds).toContain("topup");
    expect(kinds).toContain("instruction");
  });

  function events0(config: Config): string[] {
    if (!existsSync(ledgerPath(config))) return [];
    try {
      return events(config).map((e) => e.kind);
    } catch {
      return [];
    }
  }
});
