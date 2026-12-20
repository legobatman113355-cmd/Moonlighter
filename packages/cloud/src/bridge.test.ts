import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Task } from "@moonlighter/agents";
import { Ledger, STOP_FLAG, takeInbox } from "@moonlighter/daemon";
import { CloudBridge } from "./bridge.ts";
import type { Row } from "./client.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-cloud-"));
const openLedgers: { close(): void }[] = [];
afterAll(() => {
  for (const l of openLedgers) l.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
});

const task = (id: string, title = `Title ${id}`): Task =>
  ({ id, kind: "sonar-fix", title, risk: "low", path: "src/a.ts", prompt: "SECRET PROMPT", value: 1, estimatedTokens: 100 }) as Task;

/** An in-memory stand-in for the three tables. */
class FakeCloud {
  sessions: Row[] = [];
  events: Row[] = [];
  commands: Row[] = [];
  failEventInserts = 0;
  failAll = false;
  calls = 0;
  private next = 1;

  private table(name: string): Row[] {
    return (this as any)[name];
  }
  private matches(row: Row, filter: Record<string, string>): boolean {
    return Object.entries(filter).every(([key, value]) => !value.startsWith("eq.") || String(row[key]) === value.slice(3));
  }
  async select(table: string, query: Record<string, string> = {}): Promise<Row[]> {
    this.calls++;
    if (this.failAll) throw new Error("network down");
    return this.table(table).filter((r) => this.matches(r, query)).slice(0, Number(query.limit ?? 1000));
  }
  async insert(table: string, row: Row | Row[]): Promise<Row[]> {
    this.calls++;
    if (this.failAll) throw new Error("network down");
    if (table === "events" && this.failEventInserts > 0) {
      this.failEventInserts--;
      throw new Error("insert failed");
    }
    const rows = (Array.isArray(row) ? row : [row]).map((r) => ({ id: `id-${this.next++}`, ...r }));
    this.table(table).push(...rows);
    return rows;
  }
  async update(table: string, filter: Record<string, string>, patch: Row): Promise<Row[]> {
    this.calls++;
    if (this.failAll) throw new Error("network down");
    const hit = this.table(table).filter((r) => this.matches(r, filter));
    for (const r of hit) Object.assign(r, patch);
    return hit;
  }
}

let count = 0;
function setup(tasks: Task[] = [task("t1"), task("t2")]) {
  const dir = join(root, `b${count++}`);
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const ledgerPath = join(stateDir, "ledger.db");
  const ledger = new Ledger(ledgerPath);
  openLedgers.push(ledger);
  ledger.createNight({ id: "n1", startedAt: "2026-03-04T01:00:00.000Z", budgetTokens: 1000, tasks });
  ledger.event("n1", "night.start", `${tasks.length} tasks`);
  const cloud = new FakeCloud();
  const logs: string[] = [];
  const make = (client: any = cloud, intervalMs = 5) =>
    new CloudBridge({ client, stateDir, ledgerPath, intervalMs, maxTopupTokens: 1000, log: (w, m) => logs.push(`${w}: ${m}`) });
  return { stateDir, ledger, cloud, logs, make, ledgerPath };
}

const command = (cloud: FakeCloud, type: string, payload: unknown = {}, id = `c${cloud.commands.length}`) =>
  cloud.commands.push({ id, type, payload, status: "pending", created_at: id });

describe("CloudBridge sessions", () => {
  it("inserts a night session, then updates without a title", async () => {
    const { ledger, cloud, make } = setup();
    const bridge = make();
    expect(await bridge.tick()).toBe(true);
    expect(cloud.sessions).toHaveLength(1);
    expect(cloud.sessions[0]).toMatchObject({ night_id: "n1", kind: "night", title: "Night 2026-03-04", budget_tokens: 1000 });
    cloud.sessions[0]!.title = "Renamed";
    ledger.event("n1", "topup", JSON.stringify({ tokens: 500 }));
    ledger.addSpend("n1", "t1", 42, false);
    await bridge.tick();
    expect(cloud.sessions[0]).toMatchObject({ title: "Renamed", budget_tokens: 1500, tokens_used: 42, status: "running" });
  });

  it("makes a prompt session from a single prompt- task", async () => {
    const { cloud, make } = setup([task("prompt-1", "Fix C:\\Users\\bob\\x please")]);
    await make().tick();
    expect(cloud.sessions[0]).toMatchObject({ kind: "prompt", title: "Fix ~\\x please" });
  });

  it("reports finished, tripwire and stopped nights", async () => {
    const a = setup();
    await a.make().tick();
    a.ledger.step("n1", "t1", "record");
    a.ledger.setNightStatus("n1", "finished");
    await a.make().tick();
    expect(a.cloud.sessions[0]).toMatchObject({ status: "done" });
    expect(a.cloud.sessions[0]!.ended_at).toBeTruthy();

    const b = setup();
    await b.make().tick();
    b.ledger.setNightStatus("n1", "tripwire");
    await b.make().tick();
    expect(b.cloud.sessions[0]).toMatchObject({ status: "failed" });

    const c = setup();
    await c.make().tick();
    c.ledger.event("n1", "stop", "stopped");
    await c.make().tick();
    expect(c.cloud.sessions[0]).toMatchObject({ status: "stopped" });
  });

  it("counts done and needs-you tasks", async () => {
    const { ledger, cloud, make } = setup();
    await ledger.once("n1", "t1", "record", async () => ({ status: "done", branch: "b", sha: "s", files: [], gate: { status: "passed" } }));
    await ledger.once("n1", "t2", "record", async () => ({ status: "needs_you", reason: "why" }));
    await make().tick();
    await make().tick();
    expect(cloud.sessions[0]).toMatchObject({ tasks_done: 1, tasks_needs_you: 1 });
  });

  it("never syncs or revives a deleted session", async () => {
    const { ledger, cloud, make } = setup();
    const bridge = make();
    await bridge.tick();
    cloud.sessions[0]!.deleted_at = "2026-03-05T00:00:00Z";
    const before = { ...cloud.sessions[0]! };
    ledger.event("n1", "restart", "x");
    await bridge.tick();
    expect(cloud.sessions).toEqual([before]);
    expect(cloud.sessions).toHaveLength(1);
    expect(cloud.events.filter((e) => e.text.includes("restarted"))).toHaveLength(0);
  });

  it("does nothing without a ledger or a night", async () => {
    const { cloud, make } = setup();
    const missing = new CloudBridge({ client: cloud, stateDir: root, ledgerPath: join(root, "none.db"), intervalMs: 5, maxTopupTokens: 1, log: () => {} });
    expect(await missing.tick()).toBe(true);
    const dir = join(root, `empty${count++}`);
    mkdirSync(dir);
    const empty = join(dir, "ledger.db");
    new Ledger(empty).close();
    const bridge = new CloudBridge({ client: cloud, stateDir: dir, ledgerPath: empty, intervalMs: 5, maxTopupTokens: 1, log: () => {} });
    expect(await bridge.tick()).toBe(true);
    expect(cloud.sessions).toHaveLength(0);
    void make;
  });
});

describe("CloudBridge events", () => {
  it("sends readable lines once, in order, with no prompts", async () => {
    const { ledger, cloud, make } = setup();
    await ledger.once("n1", "t1", "tirion", async () => "out");
    await ledger.once("n1", "t1", "record", async () => ({ status: "done", branch: "b", sha: "s", files: [], gate: { status: "passed" } }));
    ledger.event("n1", "topup", JSON.stringify({ tokens: 500000 }));
    ledger.event("n1", "restart", "x");
    ledger.event("n1", "error", "t1: failed in C:\\Users\\bob\\repo");
    ledger.event("n1", "goals", "[]");
    const bridge = make();
    await bridge.tick();
    await bridge.tick();
    const texts = cloud.events.map((e) => e.text);
    expect(texts).toEqual([
      "Night started with 2 tasks",
      'Task "Title t1" step 3 of 7: tirion',
      'Task "Title t1" finished: done',
      '{"type":"topup","result":"granted","tokens":500000}',
      "Night restarted after an interruption",
      "Error: t1: failed in ~\\repo",
    ]);
    expect(cloud.events[1]).toMatchObject({ kind: "step", task_id: "t1" });
    // Supabase refuses a batch whose rows have different keys, so every row must carry the same ones.
    const keys = new Set(cloud.events.map((e) => Object.keys(e).sort().join(",")));
    expect(keys.size).toBe(1);
    expect(cloud.events[0]).toMatchObject({ task_id: null });
    expect(JSON.stringify(cloud.events)).not.toContain("SECRET PROMPT");
  });

  it("covers the remaining event kinds and caps text", async () => {
    const { ledger, cloud, make } = setup();
    for (const [kind, detail] of [
      ["topup-request", JSON.stringify({ needed: 5 })],
      ["topup-request", "garbage"],
      ["topup-expired", ""],
      ["topup-capped", ""],
      ["retry", "x"],
      ["provider-wait", "x"],
      ["resume", "x"],
      ["power-pause", "x"],
      ["power-resume", "x"],
      ["instruction", "{}"],
      ["stop", ""],
      ["tripwire", ""],
      ["step.start", "unknown tirion"],
      ["step.start", "t1 nonsense"],
      ["error", "e".repeat(500)],
    ] as const) ledger.event("n1", kind, detail);
    await make().tick();
    // night.start plus 13 mapped events; the two unreadable step.start lines are skipped on purpose.
    expect(cloud.events).toHaveLength(14);
    expect(cloud.events.every((e) => e.text.length <= 200)).toBe(true);
    expect(cloud.events.filter((e) => e.kind === "escalation")).toHaveLength(2);
    expect(cloud.events.filter((e) => e.kind === "escalation-done")).toHaveLength(2);
  });

  it("turns a top-up request into a structured escalation with a deadline", async () => {
    const { ledger, cloud, stateDir, ledgerPath } = setup();
    ledger.event("n1", "topup-request", JSON.stringify({ needed: 1_200_000, tasks: ["t1", "t2", "t3"] }));
    ledger.event("n1", "topup-request", JSON.stringify({ needed: 500_000, tasks: ["t1"] }));
    ledger.event("n1", "topup-request", "garbage");
    const at = ledger.events("n1").find((e) => e.kind === "topup-request")!.at;
    const bridge = new CloudBridge({
      client: cloud,
      stateDir,
      ledgerPath,
      intervalMs: 5,
      maxTopupTokens: 1000,
      topupWaitMinutes: 10,
      log: () => {},
    });
    await bridge.tick();
    const rows = cloud.events.filter((e) => e.kind === "escalation");
    expect(rows).toHaveLength(3);
    const first = JSON.parse(rows[0]!.text);
    expect(first).toEqual({
      type: "topup",
      needed: 1_200_000,
      tasks: 3,
      recommended: 1_250_000,
      options: [250_000, 500_000, 1_000_000],
      deadline: new Date(Date.parse(at) + 10 * 60_000).toISOString(),
    });
    expect(JSON.parse(rows[1]!.text)).toMatchObject({ needed: 500_000, tasks: 1, recommended: 500_000 });
    expect(JSON.parse(rows[2]!.text)).toMatchObject({ needed: 0, tasks: 0, recommended: 250_000 });
    expect(rows.every((r) => r.text.length < 2000)).toBe(true);
  });

  it("waits 30 minutes for an answer unless told otherwise", async () => {
    const { ledger, cloud, make } = setup();
    ledger.event("n1", "topup-request", JSON.stringify({ needed: 1, tasks: ["t1"] }));
    const at = ledger.events("n1").find((e) => e.kind === "topup-request")!.at;
    await make().tick();
    const row = cloud.events.find((e) => e.kind === "escalation");
    expect(JSON.parse(row!.text).deadline).toBe(new Date(Date.parse(at) + 30 * 60_000).toISOString());
  });

  it("reports how a top-up request ended", async () => {
    const { ledger, cloud, make } = setup();
    ledger.event("n1", "topup", JSON.stringify({ tokens: 500000 }));
    ledger.event("n1", "topup", "garbage");
    ledger.event("n1", "topup-expired", "no answer within 1800s");
    ledger.event("n1", "topup-capped", "900000 requested, 400000 applied, limit 1000000");
    ledger.event("n1", "topup-capped", "2 requested, 0 applied, limit 1");
    ledger.event("n1", "topup-capped", "odd");
    await make().tick();
    const done = cloud.events.filter((e) => e.kind === "escalation-done").map((e) => JSON.parse(e.text));
    expect(done).toEqual([
      { type: "topup", result: "granted", tokens: 500000 },
      { type: "topup", result: "granted" },
      { type: "topup", result: "expired" },
      { type: "topup", result: "capped", tokens: 400000 },
      { type: "topup", result: "capped", tokens: 0 },
      { type: "topup", result: "capped" },
    ]);
    expect(cloud.events.some((e) => e.kind === "budget")).toBe(false);
  });

  it("waits for the outcome of a running record step", async () => {
    const { ledger, cloud, make } = setup();
    ledger.event("n1", "step.start", "t1 record");
    const bridge = make();
    await bridge.tick();
    expect(cloud.events.map((e) => e.text)).toEqual(["Night started with 2 tasks"]);
    await ledger.once("n1", "t1", "record", async () => ({ status: "needs_you", reason: "r" }));
    await bridge.tick();
    expect(cloud.events.map((e) => e.text)).toContain('Task "Title t1" finished: needs you (r)');
  });

  it("sends more than one batch", async () => {
    const { ledger, cloud, make } = setup();
    for (let i = 0; i < 250; i++) ledger.event("n1", "retry", "x");
    await make().tick();
    expect(cloud.events).toHaveLength(251);
  });

  it("keeps its cursor across a restart", async () => {
    const { stateDir, ledger, cloud, make } = setup();
    await make().tick();
    const sent = cloud.events.length;
    expect(JSON.parse(readFileSync(join(stateDir, "cloud-cursor.json"), "utf8"))).toMatchObject({ nightId: "n1", lastEventId: 1 });
    ledger.event("n1", "restart", "x");
    await make().tick();
    expect(cloud.events).toHaveLength(sent + 1);
    expect(existsSync(join(stateDir, "cloud-cursor.json.tmp"))).toBe(false);
  });

  it("retries a failed insert with no gap and no duplicate", async () => {
    const { ledger, cloud, make, logs } = setup();
    const bridge = make();
    await bridge.tick();
    ledger.event("n1", "restart", "x");
    ledger.event("n1", "stop", "x");
    cloud.failEventInserts = 1;
    expect(await bridge.tick()).toBe(false);
    expect(await bridge.tick()).toBe(true);
    expect(cloud.events.map((e) => e.text)).toEqual(["Night started with 2 tasks", "Night restarted after an interruption", "Night stopped on request"]);
    expect(logs.filter((l) => l.includes("insert failed"))).toHaveLength(1);
    expect(logs).toContain("cloud: sync restored");
  });

  it("starts a new cursor for a new night", async () => {
    const { stateDir, ledger, cloud, make } = setup();
    await make().tick();
    ledger.setNightStatus("n1", "finished");
    ledger.createNight({ id: "n2", startedAt: "2026-03-05T01:00:00.000Z", budgetTokens: 5, tasks: [task("x")] });
    ledger.event("n2", "night.start", "1 tasks");
    await make().tick();
    expect(cloud.sessions.map((s) => s.night_id)).toEqual(["n1", "n2"]);
    expect(JSON.parse(readFileSync(join(stateDir, "cloud-cursor.json"), "utf8")).nightId).toBe("n2");
    expect(cloud.events.filter((e) => e.session_id === cloud.sessions[1]!.id)).toHaveLength(1);
  });
});

describe("CloudBridge commands", () => {
  it("acts on prompt, topup and stop commands", async () => {
    const { stateDir, cloud, make } = setup();
    command(cloud, "prompt", { text: "do the thing" });
    command(cloud, "topup", { tokens: 500 });
    command(cloud, "stop");
    await make().tick();
    expect(cloud.commands.map((c) => c.status)).toEqual(["done", "done", "done"]);
    expect(takeInbox(stateDir, ["task"])).toMatchObject([{ type: "task", text: "do the thing" }]);
    expect(takeInbox(stateDir, ["topup"])).toMatchObject([{ type: "topup", tokens: 500 }]);
    expect(existsSync(join(stateDir, STOP_FLAG))).toBe(true);
  });

  it("rejects invalid commands with a note", async () => {
    const { stateDir, cloud, make } = setup();
    command(cloud, "prompt", { text: "" });
    command(cloud, "prompt", { text: "x".repeat(2001) });
    command(cloud, "prompt", { text: 5 });
    command(cloud, "prompt", null);
    command(cloud, "topup", { tokens: 1001 });
    command(cloud, "topup", { tokens: 0 });
    command(cloud, "topup", { tokens: 1.5 });
    command(cloud, "topup", { tokens: "5" });
    command(cloud, "reboot");
    await make().tick();
    expect(cloud.commands.every((c) => c.status === "rejected" && typeof c.note === "string" && c.note.length > 0)).toBe(true);
    expect(takeInbox(stateDir)).toEqual([]);
    expect(existsSync(join(stateDir, STOP_FLAG))).toBe(false);
  });

  it("claims a command once: a second bridge loses the claim", async () => {
    const { stateDir, cloud, make } = setup();
    command(cloud, "topup", { tokens: 5 });
    const second = make({
      select: async () => [{ ...cloud.commands[0] }],
      insert: cloud.insert.bind(cloud),
      update: cloud.update.bind(cloud),
    });
    const first = make();
    await first.tick();
    await second.tick();
    expect(takeInbox(stateDir, ["topup"])).toHaveLength(1);
  });

  it("does not act twice when marking done fails", async () => {
    const { stateDir, cloud, make, logs } = setup();
    command(cloud, "topup", { tokens: 5 });
    const flaky = {
      select: cloud.select.bind(cloud),
      insert: cloud.insert.bind(cloud),
      update: async (table: string, filter: Record<string, string>, patch: Row) => {
        if (patch.status === "done") throw new Error("lost connection");
        return cloud.update(table, filter, patch);
      },
    };
    const bridge = make(flaky);
    await bridge.tick();
    await bridge.tick();
    expect(takeInbox(stateDir, ["topup"])).toHaveLength(1);
    expect(cloud.commands[0]!.status).toBe("taken");
    expect(logs.some((l) => l.includes("could not mark"))).toBe(true);
  });

  it("rejects a command whose action throws", async () => {
    const { stateDir, cloud, make } = setup();
    void stateDir;
    command(cloud, "stop");
    const bridge = new CloudBridge({
      client: cloud,
      stateDir: join(root, "no-such", "\0bad"),
      ledgerPath: join(root, "nothing.db"),
      intervalMs: 5,
      maxTopupTokens: 1,
      log: () => {},
    });
    await bridge.tick();
    expect(cloud.commands[0]).toMatchObject({ status: "rejected" });
    expect(typeof cloud.commands[0]!.note).toBe("string");
  });
});

describe("CloudBridge instruction and approval commands", () => {
  it("posts an instruction, an approval and a rejection to the inbox and marks them done", async () => {
    const { stateDir, cloud, make } = setup();
    command(cloud, "instruction", { text: "skip M3" });
    command(cloud, "approve", { stage: "stage-1" });
    command(cloud, "reject", { stage: "M2" });
    await make().tick();
    expect(cloud.commands.map((c) => c.status)).toEqual(["done", "done", "done"]);
    expect(takeInbox(stateDir, ["instruction"])).toMatchObject([{ type: "instruction", kind: "instruction", text: "skip M3" }]);
    expect(takeInbox(stateDir, ["approval"])).toMatchObject([
      { type: "approval", stage: "stage-1", decision: "approve" },
      { type: "approval", stage: "M2", decision: "reject" },
    ]);
  });

  it("cleans the instruction text and cuts it to 1000 characters", async () => {
    const { stateDir, cloud, make } = setup();
    command(cloud, "instruction", { text: "  fix   C:\\Users\\bob\\x \n now " });
    command(cloud, "instruction", { text: "y".repeat(5000) });
    await make().tick();
    expect(cloud.commands.map((c) => c.status)).toEqual(["done", "done"]);
    const messages = takeInbox(stateDir, ["instruction"]);
    expect(messages).toHaveLength(2);
    expect(messages[0]!.text).toBe("fix ~\\x now");
    expect(messages[1]!.text.length).toBeLessThanOrEqual(1000);
    expect(messages[1]!.text.length).toBeGreaterThan(900);
  });

  it("rejects bad instruction, approve and reject payloads with a note", async () => {
    const { stateDir, cloud, make } = setup();
    command(cloud, "instruction", { text: "" });
    command(cloud, "instruction", { text: "   " });
    command(cloud, "instruction", { text: 5 });
    command(cloud, "instruction", null);
    command(cloud, "approve", {});
    command(cloud, "approve", { stage: "" });
    command(cloud, "approve", { stage: "a".repeat(41) });
    command(cloud, "approve", { stage: "bad stage" });
    command(cloud, "reject", { stage: 7 });
    command(cloud, "reject", { stage: "../etc" });
    await make().tick();
    expect(cloud.commands).toHaveLength(10);
    expect(cloud.commands.every((c) => c.status === "rejected" && typeof c.note === "string" && c.note.length > 0)).toBe(true);
    expect(takeInbox(stateDir)).toEqual([]);
  });

  it("never runs anything from the instruction text", async () => {
    const { stateDir, cloud, make } = setup();
    command(cloud, "instruction", { text: "stop" });
    await make().tick();
    expect(existsSync(join(stateDir, STOP_FLAG))).toBe(false);
    expect(takeInbox(stateDir)).toMatchObject([{ type: "instruction", text: "stop" }]);
  });
});

describe("CloudBridge loop", () => {
  it("never overlaps ticks and stop() resolves", async () => {
    const { make } = setup();
    let active = 0;
    let max = 0;
    let runs = 0;
    const slow = {
      select: async () => {
        active++;
        max = Math.max(max, active);
        runs++;
        await new Promise((r) => setTimeout(r, 15));
        active--;
        return [];
      },
      insert: async () => [{ id: "s" }],
      update: async () => [],
    };
    const bridge = make(slow, 1);
    bridge.start();
    bridge.start();
    await new Promise((r) => setTimeout(r, 120));
    await bridge.stop();
    const after = runs;
    await new Promise((r) => setTimeout(r, 30));
    expect(max).toBe(1);
    expect(runs).toBeGreaterThan(2);
    expect(runs).toBe(after);
    expect(active).toBe(0);
  });

  it("stop() syncs once more so a finished night is not left as running", async () => {
    const { ledger, cloud, make } = setup();
    const bridge = make(cloud, 1000);
    bridge.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(cloud.sessions).toHaveLength(1);
    expect(cloud.sessions[0]!.ended_at ?? null).toBeNull();
    ledger.event("n1", "task.note", "last event");
    ledger.setNightStatus("n1", "finished");
    await bridge.stop();
    expect(cloud.sessions[0]).toMatchObject({ status: "done" });
    expect(cloud.sessions[0]!.ended_at).not.toBeNull();
  });

  it("backs off after errors and recovers", async () => {
    const { cloud, make, logs } = setup();
    cloud.failAll = true;
    const bridge = make(cloud, 10);
    bridge.start();
    await new Promise((r) => setTimeout(r, 250));
    const failing = cloud.calls;
    expect(failing).toBeLessThan(10);
    expect(logs.filter((l) => l.includes("network down"))).toHaveLength(1);
    cloud.failAll = false;
    await new Promise((r) => setTimeout(r, 400));
    await bridge.stop();
    expect(cloud.calls).toBeGreaterThan(failing);
    expect(logs).toContain("cloud: sync restored");
    expect(cloud.sessions).toHaveLength(1);
  });

  it("tick shares a running tick and stop() works before start", async () => {
    const { cloud, make } = setup();
    const bridge = make();
    const [a, b] = await Promise.all([bridge.tick(), bridge.tick()]);
    expect(a && b).toBe(true);
    expect(cloud.sessions).toHaveLength(1);
    await bridge.stop();
  });

  it("logs an unknown error as a message", async () => {
    const { make, logs } = setup();
    const bridge = make({
      select: async () => {
        throw "plain string";
      },
    });
    expect(await bridge.tick()).toBe(false);
    expect(logs.some((l) => l.includes("unknown error"))).toBe(true);
  });
});
