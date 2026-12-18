import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Task } from "@moonlighter/agents";
import { Ledger, type Night } from "./ledger.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-ledger-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

const task = (id: string): Task =>
  ({ id, kind: "sonar-fix", title: id, risk: "low", path: "src/a.ts", prompt: "p", value: 1, estimatedTokens: 100 }) as Task;

const night = (id: string, startedAt: string, tasks: Task[] = [task("t1"), task("t2")]): Night => ({
  id,
  startedAt,
  budgetTokens: 1000,
  tasks,
});

let ledger: Ledger;
let count = 0;
beforeEach(() => {
  ledger = new Ledger(join(root, `sub${count++}`, "ledger.db"));
});
afterEach(() => ledger.close());

describe("nights", () => {
  it("has no night when empty", () => {
    expect(ledger.activeNight()).toBeNull();
    expect(ledger.latestNight()).toBeNull();
  });

  it("stores a running night and updates its status", () => {
    const n = night("n1", "2026-01-01T00:00:00.000Z");
    ledger.createNight(n);
    expect(ledger.activeNight()).toEqual(n);
    ledger.setNightStatus("n1", "finished");
    expect(ledger.activeNight()).toBeNull();
    expect(ledger.latestNight()).toEqual({ ...n, status: "finished" });
  });

  it("returns the most recently started night as latest", () => {
    ledger.createNight(night("old", "2026-01-01T00:00:00.000Z"));
    ledger.createNight(night("new", "2026-02-01T00:00:00.000Z"));
    expect(ledger.latestNight()?.id).toBe("new");
  });
});

describe("steps", () => {
  it("runs work once and replays the recorded result", async () => {
    let runs = 0;
    const work = async () => {
      runs++;
      return { value: 42 };
    };
    expect(await ledger.once("n", "t", "s", work)).toEqual({ value: 42 });
    expect(await ledger.once("n", "t", "s", work)).toEqual({ value: 42 });
    expect(runs).toBe(1);
    expect(ledger.step("n", "t", "s")).toEqual({ value: 42 });
    expect(ledger.events("n").filter((e) => e.kind === "step.start")).toHaveLength(1);
  });

  it("returns undefined for an unknown step and lists completed steps in order", async () => {
    expect(ledger.step("n", "t", "missing")).toBeUndefined();
    await ledger.once("n", "t", "b", async () => 1);
    await ledger.once("n", "t", "a", async () => 2);
    await ledger.once("n", "other", "c", async () => 3);
    expect(ledger.completedSteps("n", "t")).toEqual(["b", "a"]);
  });

  it("does not run work again when the recorded result is falsy", async () => {
    let runs = 0;
    const work = async () => {
      runs++;
      return 0;
    };
    await ledger.once("n", "t", "s", work);
    await ledger.once("n", "t", "s", work);
    expect(runs).toBe(1);
  });
});

describe("spend", () => {
  it("is zero when nothing was recorded", () => {
    expect(ledger.spent("n")).toEqual({ tokens: 0, estimated: false });
  });

  it("sums per task and per night and tracks the estimated flag", () => {
    ledger.addSpend("n", "t1", 100, false);
    ledger.addSpend("n", "t1", 50, false);
    ledger.addSpend("n", "t2", 25, true);
    expect(ledger.spent("n", "t1")).toEqual({ tokens: 150, estimated: false });
    expect(ledger.spent("n", "t2")).toEqual({ tokens: 25, estimated: true });
    expect(ledger.spent("n")).toEqual({ tokens: 175, estimated: true });
  });
});

describe("events", () => {
  it("returns events in insertion order", () => {
    ledger.event("n", "a", "first");
    ledger.event("n", "b", "second");
    ledger.event("other", "c", "third");
    expect(ledger.events("n").map((e) => [e.kind, e.detail])).toEqual([
      ["a", "first"],
      ["b", "second"],
    ]);
  });
});

describe("budget", () => {
  it("is the original budget without top-ups", () => {
    ledger.createNight(night("b", "2026-01-01T00:00:00.000Z"));
    expect(ledger.budget("b")).toBe(1000);
    expect(ledger.budget("unknown")).toBe(0);
  });

  it("adds approved top-ups of that night only and ignores malformed ones", () => {
    ledger.createNight(night("b", "2026-01-01T00:00:00.000Z"));
    ledger.createNight(night("c", "2026-01-02T00:00:00.000Z"));
    ledger.event("b", "topup", JSON.stringify({ tokens: 200 }));
    ledger.event("b", "topup", JSON.stringify({ tokens: 50 }));
    ledger.event("b", "topup", "not json");
    ledger.event("b", "topup", JSON.stringify({ tokens: -5 }));
    ledger.event("b", "topup-request", JSON.stringify({ needed: 999, tasks: [] }));
    ledger.event("c", "topup", JSON.stringify({ tokens: 7 }));
    expect(ledger.budget("b")).toBe(1250);
    expect(ledger.budget("c")).toBe(1007);
  });
});

describe("report", () => {
  const setup = async () => {
    const n = night("n", "2026-01-01T00:00:00.000Z", [task("done"), task("started"), task("untouched")]);
    ledger.createNight(n);
    ledger.event("n", "night.start", "3 tasks");
    ledger.event("n", "tripwire", "boom");
    await ledger.once("n", "done", "record", async () => ({ status: "done" }));
    await ledger.once("n", "started", "branch", async () => "x");
    ledger.addSpend("n", "done", 10, false);
    return n;
  };

  it("lists started tasks, drops untouched ones on a finished night and hides noise events", async () => {
    const n = await setup();
    const report = ledger.report(n, "finished");
    expect(report.tasks.map((t) => t.task.id)).toEqual(["done", "started"]);
    expect(report.tasks[0]).toMatchObject({ outcome: { status: "done" }, tokens: 10, tokensEstimated: false });
    expect(report.tasks[1]?.outcome).toBeNull();
    expect(report.dropped.map((t) => t.id)).toEqual(["untouched"]);
    expect(report.events.map((e) => e.kind)).toEqual(["tripwire"]);
    expect(report).toMatchObject({ id: "n", status: "finished", budgetTokens: 1000 });
  });

  it("shows the effective budget and the top-up", async () => {
    const n = await setup();
    expect(ledger.report(n, "finished").toppedUpTokens).toBeUndefined();
    ledger.event("n", "topup", JSON.stringify({ tokens: 250 }));
    expect(ledger.report(n, "finished")).toMatchObject({ budgetTokens: 1250, toppedUpTokens: 250 });
  });

  it("does not drop untouched tasks when the night was not finished", async () => {
    const n = await setup();
    expect(ledger.report(n, "tripwire").dropped).toEqual([]);
  });
});

describe("eventsAfter", () => {
  it("returns the latest night's events after a rowid, oldest first, with a limit", () => {
    ledger.createNight(night("old", "2026-01-01T00:00:00.000Z"));
    ledger.createNight(night("new", "2026-02-01T00:00:00.000Z"));
    ledger.event("old", "x", "other night");
    ledger.event("new", "a", "1");
    ledger.event("new", "b", "2");
    ledger.event("new", "c", "3");
    const all = ledger.eventsAfter(0);
    expect(all.map((e) => e.kind)).toEqual(["a", "b", "c"]);
    expect(all[0]).toMatchObject({ night: "new", detail: "1" });
    expect(all[1]!.id).toBeGreaterThan(all[0]!.id);
    expect(ledger.eventsAfter(all[0]!.id).map((e) => e.kind)).toEqual(["b", "c"]);
    expect(ledger.eventsAfter(0, 2).map((e) => e.kind)).toEqual(["a", "b"]);
    expect(ledger.eventsAfter(all[2]!.id)).toEqual([]);
  });

  it("is empty without a night, and recentEvents returns the tail", () => {
    expect(ledger.eventsAfter(0)).toEqual([]);
    expect(ledger.recentEvents(5)).toEqual([]);
    ledger.createNight(night("n", "2026-01-01T00:00:00.000Z"));
    for (const kind of ["a", "b", "c"]) ledger.event("n", kind, "");
    expect(ledger.recentEvents(2).map((e) => e.kind)).toEqual(["b", "c"]);
  });
});

describe("read-only ledger", () => {
  it("reads what another connection writes and refuses to write or to create a file", () => {
    const file = join(root, "ro", "ledger.db");
    const writer = new Ledger(file);
    const reader = new Ledger(file, { readonly: true });
    try {
      writer.createNight(night("n", "2026-01-01T00:00:00.000Z"));
      writer.event("n", "a", "1");
      expect(reader.latestNight()?.id).toBe("n");
      expect(reader.eventsAfter(0).map((e) => e.kind)).toEqual(["a"]);
      expect(() => reader.event("n", "b", "2")).toThrow();
    } finally {
      reader.close();
      writer.close();
    }
    expect(() => new Ledger(join(root, "ro", "missing.db"), { readonly: true })).toThrow();
  });
});

describe("report messages", () => {
  it("lists instruction events as messages and keeps them out of the notable events", () => {
    const n = night("m", "2026-01-01T00:00:00.000Z");
    ledger.createNight(n);
    ledger.event("m", "instruction", JSON.stringify({ kind: "goal", text: "ship it" }));
    ledger.event("m", "instruction", "not json");
    ledger.event("m", "instruction", JSON.stringify({ kind: "weird", text: "hi" }));
    const report = ledger.report(n, "finished");
    expect(report.messages).toMatchObject([{ kind: "goal", text: "ship it" }, { kind: "instruction", text: "hi" }]);
    expect(report.events).toEqual([]);
    expect(ledger.report(night("none", "2026-01-02T00:00:00.000Z"), "finished").messages).toBeUndefined();
  });
});
