import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Outcome } from "@moonlighter/agents";
import { Ledger, type InstructionEntry, type Night } from "@moonlighter/daemon";
import { changeLines, liveReplanner, readReplans, rebuildState } from "./live-replan.ts";
import { parsePlan } from "./plan.ts";

const PLAN = [
  "---",
  "name: Todo app",
  "stack:",
  "  backend: node-express",
  "deploy:",
  "  backend: render",
  "---",
  "## Schema",
  "todos(id, title)",
  "## Milestones",
  "### M1 One (area: backend)",
  "Depends on: none",
  "write src/m1.js",
  "Acceptance:",
  "- `node -e \"process.exit(0)\"` passes",
  "### M2 Two (area: backend)",
  "Depends on: M1",
  "write src/m2.js",
  "Acceptance:",
  "- `node -e \"process.exit(0)\"` passes",
  "### M3 Three (area: backend)",
  "Depends on: M2",
  "write src/m3.js",
  "Acceptance:",
  "- `node -e \"process.exit(0)\"` passes",
  "## Smoke tests",
  "- GET {BACKEND_URL}/health returns 200",
  "",
].join("\n");

const plan = parsePlan(PLAN);
const night: Night = { id: "n1", startedAt: "2026-12-20T00:00:00.000Z", budgetTokens: 1000, tasks: [] };
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
});

function ledger(): Ledger {
  const root = mkdtempSync(join(tmpdir(), "moonlighter-replan-"));
  roots.push(root);
  return new Ledger(join(root, "ledger.db"));
}

const entry = (id: string, text: string, device?: string): InstructionEntry => ({
  id,
  message: { type: "instruction", kind: "instruction", text, at: "2026-12-20T01:00:00.000Z", ...(device === undefined ? {} : { device }) },
});

const done: Outcome = { status: "done", branch: "b", sha: "abcdef1234567", files: [], gate: { status: "not_run", reason: "test" } };
const failed: Outcome = { status: "needs_you", reason: "verification failed" };
const skippedByDependency: Outcome = { status: "needs_you", reason: "skipped: dependency m-m2 did not finish" };

async function record(l: Ledger, task: string, outcome: Outcome): Promise<void> {
  await l.once(night.id, task, "record", async () => outcome);
}

describe("liveReplanner", () => {
  it("skips a milestone and its dependants and keeps finished work", async () => {
    const l = ledger();
    await record(l, "m-m1", done);
    const replan = liveReplanner(plan, 3);
    const control = replan({ ledger: l, night, entries: [entry("a.json", "skip M2", "Tom's phone")] });
    expect(control).toEqual({ skip: ["m-m2", "m-m3"], requeue: [], paused: false });
    expect(l.step("n1", "m-m1", "record")).toEqual(done);
    const [saved] = readReplans(l, night.id);
    expect(saved).toMatchObject({ result: "applied", version: 2, device: "Tom's phone" });
    expect(changeLines(readReplans(l, night.id))[0]).toContain("from Tom's phone");
    l.close();
  });

  it("rejects a skip of a finished milestone and an unknown one", async () => {
    const l = ledger();
    await record(l, "m-m1", done);
    const control = liveReplanner(plan, 3)({ ledger: l, night, entries: [entry("a", "skip M1"), entry("b", "skip M9")] });
    expect(control.skip).toEqual([]);
    expect(readReplans(l, night.id).map((r) => r.result)).toEqual(["rejected", "rejected"]);
    expect(rebuildState(plan, 3, readReplans(l, night.id)).version).toBe(1);
    l.close();
  });

  it("queues a failed milestone and its dependency-skipped dependants for a retry, never a done one", async () => {
    const l = ledger();
    await record(l, "m-m1", done);
    await record(l, "m-m2", failed);
    await record(l, "m-m3", skippedByDependency);
    const control = liveReplanner(plan, 3)({ ledger: l, night, entries: [entry("r1", "retry M2"), entry("r2", "retry M1")] });
    expect(control.requeue).toEqual([
      { task: "m-m2", token: "r1" },
      { task: "m-m3", token: "r1" },
    ]);
    expect(readReplans(l, night.id).map((r) => r.result)).toEqual(["applied", "rejected"]);
    l.close();
  });

  it("does not queue a dependant that was skipped on purpose", async () => {
    const l = ledger();
    await record(l, "m-m2", failed);
    await record(l, "m-m3", skippedByDependency);
    const control = liveReplanner(plan, 3)({ ledger: l, night, entries: [entry("s", "skip M3"), entry("r", "retry M2")] });
    expect(control.requeue).toEqual([{ task: "m-m2", token: "r" }]);
    expect(control.skip).toEqual(["m-m3"]);
    l.close();
  });

  it("applies a message once, even after a restart", async () => {
    const l = ledger();
    const first = liveReplanner(plan, 3)({ ledger: l, night, entries: [entry("same.json", "skip M3")] });
    const restarted = liveReplanner(plan, 3)({ ledger: l, night, entries: [entry("same.json", "skip M3")] });
    expect(restarted).toEqual(first);
    expect(readReplans(l, night.id)).toHaveLength(1);
    expect(l.events(night.id).filter((e) => e.kind === "replan")).toHaveLength(1);
    expect(rebuildState(plan, 3, readReplans(l, night.id)).version).toBe(2);
    l.close();
  });

  it("pauses and resumes", () => {
    const l = ledger();
    const replan = liveReplanner(plan, 3);
    expect(replan({ ledger: l, night, entries: [entry("p", "pause")] }).paused).toBe(true);
    expect(replan({ ledger: l, night, entries: [] }).paused).toBe(true);
    expect(replan({ ledger: l, night, entries: [entry("q", "resume")] }).paused).toBe(false);
    l.close();
  });

  it("records a note without acting, and an out of range repair setting as rejected", () => {
    const l = ledger();
    const replan = liveReplanner(plan, 3);
    replan({
      ledger: l,
      night,
      entries: [entry("n", "please make it blue"), entry("o", "raise repair rounds to 9"), entry("k", "raise repair rounds to 4"), entry("m", "add milestone: search")],
    });
    const records = readReplans(l, night.id);
    expect(records.map((r) => r.result)).toEqual(["ignored", "rejected", "applied", "applied"]);
    const state = rebuildState(plan, 3, records);
    expect(state).toMatchObject({ version: 3, repairRounds: 4, proposed: ["search"] });
    expect(state.history).toHaveLength(2);
    l.close();
  });
});
