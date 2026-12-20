import { describe, expect, it } from "vitest";
import type { BuildPlan, Milestone } from "./plan.ts";
import { applyReplan, parseInstruction, remainingMilestones, startState, type Action } from "./replan.ts";

const AT = "2026-01-01T00:00:00.000Z";

function milestone(id: string, dependsOn: string[] = []): Milestone {
  return { id, title: `Title ${id}`, area: "backend", dependsOn, acceptance: [], body: "" };
}

const plan: BuildPlan = {
  name: "demo",
  stack: {},
  deploy: {},
  env: {},
  schema: "",
  milestones: [
    milestone("M5", ["M4", "M2"]),
    milestone("M1"),
    milestone("M2", ["M1"]),
    milestone("M3", ["M1"]),
    milestone("M4", ["M3"]),
    milestone("M6"),
  ],
  smokeTests: [],
};

const ids = (list: Milestone[]): string[] => list.map((m) => m.id);

describe("parseInstruction grammar", () => {
  it.each(["skip M3", "SKIP M3", "Skip m3", "sKiP M3", "  skip    m3  ", "\tskip\tM3\n"])("reads %j as skip M3", (text) => {
    expect(parseInstruction(text)).toEqual({ kind: "skip", id: "M3" });
  });

  it.each(["retry M2", "RETRY M2", "Retry m2", "  retry   M2 "])("reads %j as retry M2", (text) => {
    expect(parseInstruction(text)).toEqual({ kind: "retry", id: "M2" });
  });

  it.each(["pause", "PAUSE", "Pause", "  pause  "])("reads %j as pause", (text) => {
    expect(parseInstruction(text)).toEqual({ kind: "pause" });
  });

  it.each(["resume", "RESUME", "Resume", "  resume  "])("reads %j as resume", (text) => {
    expect(parseInstruction(text)).toEqual({ kind: "resume" });
  });

  it.each(["add milestone: Build search", "ADD MILESTONE: Build search", "Add   Milestone:   Build search  "])(
    "reads %j as an added milestone",
    (text) => {
      expect(parseInstruction(text)).toEqual({ kind: "add", text: "Build search" });
    },
  );

  it.each([
    ["raise repair rounds to 1", 1],
    ["RAISE REPAIR ROUNDS TO 5", 5],
    ["Raise  Repair  Rounds  To  3", 3],
  ])("reads %j as repair rounds", (text, rounds) => {
    expect(parseInstruction(text)).toEqual({ kind: "repair-rounds", rounds });
  });

  it.each([
    "please skip M3",
    "skip M3 and M4",
    "skip M3.",
    "skip",
    "skip M-3",
    "retry",
    "retry M2 now",
    "pause now",
    "do not pause",
    "resumed",
    "add milestone:",
    "add milestone:    ",
    "add milestone Build search",
    "raise repair rounds to 0",
    "raise repair rounds to 6",
    "raise repair rounds to 99999999999999999999",
    "raise repair rounds to two",
    "raise repair rounds to 3 please",
    "",
  ])("keeps %j as a note", (text) => {
    expect(parseInstruction(text)).toEqual({ kind: "note", text: text.trim() });
  });
});

describe("parseInstruction limits", () => {
  it("accepts a milestone id of 1 to 12 characters and no more", () => {
    expect(parseInstruction("skip A")).toEqual({ kind: "skip", id: "A" });
    expect(parseInstruction("skip abcdefghij12")).toEqual({ kind: "skip", id: "ABCDEFGHIJ12" });
    expect(parseInstruction("skip abcdefghij123").kind).toBe("note");
    expect(parseInstruction("retry abcdefghij123").kind).toBe("note");
  });

  it("accepts added text of 1 to 500 characters and no more", () => {
    expect(parseInstruction(`add milestone: ${"a".repeat(500)}`)).toEqual({ kind: "add", text: "a".repeat(500) });
    expect(parseInstruction("add milestone: a")).toEqual({ kind: "add", text: "a" });
    expect(parseInstruction(`add milestone: ${"a".repeat(501)}`).kind).toBe("note");
  });

  it("cuts a note to 1000 characters", () => {
    const action = parseInstruction("n".repeat(5000));
    expect(action.kind).toBe("note");
    expect(action.kind === "note" && action.text.length).toBe(1000);
  });

  it("never throws on strange input and never reads free text as a command", () => {
    const strange = [
      "",
      " ",
      "\u0000",
      "skip\u0000M3",
      "skip M3\u0007",
      "\u001b[31mpause",
      " ".repeat(100_000),
      `skip${" ".repeat(100_000)}x y`,
      `add milestone:${" ".repeat(100_000)}`,
      "a".repeat(1_000_000),
      "\n\n\r\n",
      "raise repair rounds to ",
      "\ud800",
    ];
    for (const text of strange) {
      const action = parseInstruction(text);
      expect(["skip", "retry", "pause", "resume", "add", "repair-rounds", "note"]).toContain(action.kind);
    }
    expect(parseInstruction("skip\u0000M3").kind).toBe("note");
    expect(parseInstruction("\u001b[31mpause").kind).toBe("note");
  });

  it("reads a command with a line break inside the spaces", () => {
    expect(parseInstruction("skip\nM3")).toEqual({ kind: "skip", id: "M3" });
  });
});

describe("startState", () => {
  it("starts at version 1 with nothing changed", () => {
    const state = startState(plan, 2);
    expect(state).toEqual({ version: 1, plan, skipped: [], retry: [], paused: false, repairRounds: 2, proposed: [], history: [] });
  });
});

describe("applyReplan", () => {
  it("skips a milestone and everything that depends on it, through a chain", () => {
    const { state, summary } = applyReplan(startState(plan, 2), { kind: "skip", id: "M3" }, [], AT);
    expect(state.skipped).toEqual(["M3", "M5", "M4"]);
    expect(summary).toContain("M3");
    expect(summary).toContain("M4");
    expect(summary).toContain("M5");
  });

  it("skips only the milestone when nothing depends on it", () => {
    const { state } = applyReplan(startState(plan, 2), { kind: "skip", id: "M6" }, [], AT);
    expect(state.skipped).toEqual(["M6"]);
  });

  it("matches the id without regard to case", () => {
    const { state } = applyReplan(startState(plan, 2), { kind: "skip", id: "m6" }, [], AT);
    expect(state.skipped).toEqual(["M6"]);
  });

  it("refuses to skip a finished milestone and changes only the history", () => {
    const before = startState(plan, 2);
    const { state, summary } = applyReplan(before, { kind: "skip", id: "M1" }, ["M1"], AT);
    expect(summary).toContain("already finished");
    expect(state.skipped).toEqual([]);
    expect(state.version).toBe(2);
    expect(state.history).toHaveLength(1);
    expect({ ...state, version: 1, history: [] }).toEqual(before);
  });

  it("does not mark a finished dependant as skipped", () => {
    const { state } = applyReplan(startState(plan, 2), { kind: "skip", id: "M3" }, ["M4"], AT);
    expect(state.skipped).toEqual(["M3", "M5"]);
  });

  it("refuses an unknown milestone", () => {
    const skip = applyReplan(startState(plan, 2), { kind: "skip", id: "M99" }, [], AT);
    expect(skip.summary).toContain("not in the plan");
    expect(skip.state.skipped).toEqual([]);
    const retry = applyReplan(startState(plan, 2), { kind: "retry", id: "M99" }, [], AT);
    expect(retry.summary).toContain("not in the plan");
    expect(retry.state.retry).toEqual([]);
  });

  it("says so when a milestone was already skipped", () => {
    const first = applyReplan(startState(plan, 2), { kind: "skip", id: "M6" }, [], AT);
    const second = applyReplan(first.state, { kind: "skip", id: "M6" }, [], AT);
    expect(second.state.skipped).toEqual(["M6"]);
    expect(second.summary).toContain("already skipped");
  });

  it("queues a retry once and refuses a finished milestone", () => {
    const first = applyReplan(startState(plan, 2), { kind: "retry", id: "M2" }, [], AT);
    expect(first.state.retry).toEqual(["M2"]);
    const again = applyReplan(first.state, { kind: "retry", id: "M2" }, [], AT);
    expect(again.state.retry).toEqual(["M2"]);
    expect(again.summary).toContain("already queued");
    const finished = applyReplan(startState(plan, 2), { kind: "retry", id: "M1" }, ["M1"], AT);
    expect(finished.state.retry).toEqual([]);
    expect(finished.summary).toContain("already finished");
  });

  it("drops a queued retry when the milestone is then skipped", () => {
    const queued = applyReplan(startState(plan, 2), { kind: "retry", id: "M4" }, [], AT);
    const skipped = applyReplan(queued.state, { kind: "skip", id: "M3" }, [], AT);
    expect(skipped.state.retry).toEqual([]);
  });

  it("notes that a skipped milestone queued for a retry is still skipped", () => {
    const skipped = applyReplan(startState(plan, 2), { kind: "skip", id: "M6" }, [], AT);
    const retried = applyReplan(skipped.state, { kind: "retry", id: "M6" }, [], AT);
    expect(retried.state.retry).toEqual(["M6"]);
    expect(retried.summary).toContain("still skipped");
  });

  it("pauses and resumes", () => {
    const paused = applyReplan(startState(plan, 2), { kind: "pause" }, [], AT);
    expect(paused.state.paused).toBe(true);
    const resumed = applyReplan(paused.state, { kind: "resume" }, [], AT);
    expect(resumed.state.paused).toBe(false);
  });

  it("lists an added milestone as a proposal only", () => {
    const { state, summary } = applyReplan(startState(plan, 2), { kind: "add", text: "Build search" }, [], AT);
    expect(state.proposed).toEqual(["Build search"]);
    expect(state.plan.milestones).toHaveLength(plan.milestones.length);
    expect(summary).toContain("not run");
    expect(ids(remainingMilestones(state, []))).not.toContain("Build search");
  });

  it("sets the repair rounds", () => {
    const { state, summary } = applyReplan(startState(plan, 2), { kind: "repair-rounds", rounds: 4 }, [], AT);
    expect(state.repairRounds).toBe(4);
    expect(summary).toContain("4");
  });

  it("records a note and changes nothing else", () => {
    const before = startState(plan, 2);
    const { state } = applyReplan(before, { kind: "note", text: "looks good" }, [], AT);
    expect(state).toEqual({ ...before, version: 2, history: state.history });
    expect(state.history).toHaveLength(1);
  });

  it("counts versions and keeps a history of every action", () => {
    const actions: Action[] = [{ kind: "pause" }, { kind: "resume" }, { kind: "note", text: "hi" }, { kind: "skip", id: "M6" }];
    let state = startState(plan, 2);
    for (const [index, action] of actions.entries()) {
      const result = applyReplan(state, action, [], `${AT}-${index}`);
      expect(result.summary.endsWith(".")).toBe(true);
      state = result.state;
    }
    expect(state.version).toBe(5);
    expect(state.history.map((h) => h.version)).toEqual([2, 3, 4, 5]);
    expect(state.history.map((h) => h.action.kind)).toEqual(["pause", "resume", "note", "skip"]);
    expect(state.history[0]?.at).toBe(`${AT}-0`);
    expect(state.history.every((h) => h.summary.length > 0)).toBe(true);
  });

  it("never changes the old state or the finished list", () => {
    const before = startState(plan, 2);
    const snapshot = structuredClone(before);
    const finished = ["M1"];
    applyReplan(before, { kind: "skip", id: "M3" }, finished, AT);
    applyReplan(before, { kind: "retry", id: "M2" }, finished, AT);
    applyReplan(before, { kind: "add", text: "x" }, finished, AT);
    applyReplan(before, { kind: "pause" }, finished, AT);
    expect(before).toEqual(snapshot);
    expect(finished).toEqual(["M1"]);
  });
});

describe("remainingMilestones", () => {
  it("returns every milestone in dependency order at the start", () => {
    const order = ids(remainingMilestones(startState(plan, 2), []));
    expect(order).toHaveLength(6);
    for (const m of plan.milestones) {
      for (const dependency of m.dependsOn) {
        expect(order.indexOf(dependency)).toBeLessThan(order.indexOf(m.id));
      }
    }
  });

  it("leaves out finished milestones", () => {
    const order = ids(remainingMilestones(startState(plan, 2), ["M1", "M6"]));
    expect(order).not.toContain("M1");
    expect(order).not.toContain("M6");
    expect(order).toHaveLength(4);
  });

  it("leaves out skipped milestones and their dependants", () => {
    const { state } = applyReplan(startState(plan, 2), { kind: "skip", id: "M3" }, ["M1"], AT);
    expect(ids(remainingMilestones(state, ["M1"]))).toEqual(expect.arrayContaining(["M2", "M6"]));
    expect(ids(remainingMilestones(state, ["M1"]))).toHaveLength(2);
  });

  it("keeps a finished milestone that is queued for a retry", () => {
    const queued = applyReplan(startState(plan, 2), { kind: "retry", id: "M2" }, [], AT);
    const order = ids(remainingMilestones(queued.state, ["M1", "M2"]));
    expect(order).toContain("M2");
    expect(order).not.toContain("M1");
  });
});
