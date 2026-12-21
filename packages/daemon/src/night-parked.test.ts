import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config, Task } from "@moonlighter/agents";

const mocks = vi.hoisted(() => ({ runTask: vi.fn() }));

vi.mock("@moonlighter/agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@moonlighter/agents")>()),
  notify: async () => {},
}));
vi.mock("@moonlighter/policy", () => ({ loadPolicy: () => ({}) }));
vi.mock("./task.ts", () => ({ runTask: mocks.runTask, STEPS: [] }));

import { Ledger } from "./ledger.ts";
import { ledgerPath, runNight, type Clock } from "./night.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-parked-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

const WALL_CLOCK_MINUTES = 90;

/** A clock that only moves when the test says so. */
class FakeClock implements Clock {
  now = 0;
  private timers: { at: number; fire: () => void }[] = [];

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = { at: this.now + ms, fire: resolve };
      this.timers.push(timer);
      signal?.addEventListener("abort", () => {
        this.timers = this.timers.filter((t) => t !== timer);
        reject(new Error("aborted"));
      });
    });
  }

  advance(ms: number): void {
    this.now += ms;
    const due = this.timers.filter((t) => t.at <= this.now);
    this.timers = this.timers.filter((t) => t.at > this.now);
    for (const timer of due) timer.fire();
  }
}

const task = (id: string, value: number, extra: Partial<Task> = {}): Task =>
  ({ id, kind: "custom", title: id, risk: "low", path: ".", prompt: "p", value, estimatedTokens: 100, ...extra }) as Task;

let n = 0;
function makeConfig(): Config {
  const dir = join(root, `c${n++}`);
  return {
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    guardrailsFile: join(dir, "guardrails.yaml"),
    budgetTokens: 10_000,
    topupWaitMinutes: 0,
    maxTopupTokens: 0,
    maxTasks: 10,
    awake: false,
    sonar: { url: "https://sonar.example", projectKey: "key", gateTimeoutMinutes: 1 },
  } as Config;
}

interface Call {
  id: string;
  stackOn: string | undefined;
}

/**
 * Fake runTask. A task listed in `stuck` runs until the wall clock expires, that many times; every other
 * task is done at once.
 */
function fakeTasks(clock: FakeClock, stuck: Record<string, number>): Call[] {
  const calls: Call[] = [];
  const attempts = new Map<string, number>();
  mocks.runTask.mockImplementation(async ({ ledger, night, task: t, signal }: any) => {
    calls.push({ id: t.id, stackOn: t.stackOn });
    const attempt = (attempts.get(t.id) ?? 0) + 1;
    attempts.set(t.id, attempt);
    if (attempt <= (stuck[t.id] ?? 0)) {
      await new Promise((resolve) => setImmediate(resolve));
      clock.advance(WALL_CLOCK_MINUTES * 60_000);
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("parked"))));
    }
    const outcome = { status: "done", branch: "b", sha: `sha-${t.id}`, files: [], gate: { status: "not_run", reason: "" } };
    return ledger.once(night.id, t.id, "record", async () => outcome);
  });
  return calls;
}

function readNight(config: Config) {
  const ledger = new Ledger(ledgerPath(config));
  try {
    const night = ledger.latestNight()!;
    const records = new Map<string, { status: string; reason?: string } | undefined>();
    for (const task of night.tasks) records.set(task.id, ledger.step<{ status: string; reason?: string }>(night.id, task.id, "record"));
    return {
      events: ledger.events(night.id),
      record: (id: string) => records.get(id),
    };
  } finally {
    ledger.close();
  }
}

beforeEach(() => {
  mocks.runTask.mockReset();
});

describe("wall-clock cap in the night loop", () => {
  const plan = async () => [task("a", 30), task("b", 20, { stackOn: "a" }), task("c", 10, { dependsOn: ["a"] })];

  it("parks a stuck task, continues with independent ones, retries it at the end, then runs its dependant", async () => {
    const clock = new FakeClock();
    const calls = fakeTasks(clock, { a: 1 });
    const config = makeConfig();
    expect(await runNight(config, { plan, wallClockMinutes: WALL_CLOCK_MINUTES, clock })).toBe("finished");

    expect(calls.map((c) => c.id)).toEqual(["a", "b", "a", "c"]);
    const seen = readNight(config);
    const kinds = seen.events.map((e) => e.kind);
    expect(kinds.filter((k) => k === "parked")).toHaveLength(1);
    expect(kinds.filter((k) => k === "parked-retry")).toHaveLength(1);
    expect(seen.record("a")?.status).toBe("done");
    expect(seen.record("b")?.status).toBe("done");
    // The dependant waited for the parked task. It was not failed or skipped.
    expect(seen.record("c")?.status).toBe("done");
  });

  it("builds on the newest finished task while a parked task leaves a gap, and stacks the retry on it", async () => {
    const clock = new FakeClock();
    const calls = fakeTasks(clock, { a: 1 });
    await runNight(makeConfig(), { plan, wallClockMinutes: WALL_CLOCK_MINUTES, clock });
    expect(calls.find((c) => c.id === "b")?.stackOn).toBeUndefined();
    expect(calls.filter((c) => c.id === "a")[1]?.stackOn).toBe("b");
  });

  it("does not fail a dependant while its dependency is parked", async () => {
    const clock = new FakeClock();
    const calls = fakeTasks(clock, { a: 1 });
    await runNight(makeConfig(), { plan, wallClockMinutes: WALL_CLOCK_MINUTES, clock });
    const firstA = calls.findIndex((c) => c.id === "a");
    const c = calls.findIndex((x) => x.id === "c");
    expect(c).toBeGreaterThan(firstA + 1);
    expect(calls.filter((x) => x.id === "c")).toHaveLength(1);
  });

  it("ends a task that is stuck again on the retry as needs you, and skips its dependant", async () => {
    const clock = new FakeClock();
    const calls = fakeTasks(clock, { a: 2 });
    const config = makeConfig();
    expect(await runNight(config, { plan, wallClockMinutes: WALL_CLOCK_MINUTES, clock })).toBe("finished");

    expect(calls.map((c) => c.id)).toEqual(["a", "b", "a"]);
    const seen = readNight(config);
    expect(seen.record("a")).toMatchObject({ status: "needs_you", reason: expect.stringContaining("parked:") });
    expect(seen.record("b")?.status).toBe("done");
    expect(seen.record("c")).toMatchObject({ status: "needs_you", reason: expect.stringContaining("dependency a did not finish") });
  });

  it("has no wall-clock cap unless one is given", async () => {
    const clock = new FakeClock();
    const calls = fakeTasks(clock, {});
    await runNight(makeConfig(), { plan, clock });
    expect(calls.map((c) => c.id)).toEqual(["a", "b", "c"]);
  });
});
