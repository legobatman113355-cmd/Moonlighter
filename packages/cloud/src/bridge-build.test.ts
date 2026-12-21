import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Task } from "@moonlighter/agents";
import { Ledger } from "@moonlighter/daemon";
import { CloudBridge } from "./bridge.ts";
import type { Row } from "./client.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-cloud-build-"));
const openLedgers: { close(): void }[] = [];
afterAll(() => {
  for (const l of openLedgers) l.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
});

const milestone = (id: string, title: string): Task =>
  ({ id, kind: "build-milestone", title, risk: "medium", path: ".", prompt: "SECRET PROMPT", value: 1, estimatedTokens: 100 }) as Task;

class FakeCloud {
  sessions: Row[] = [];
  events: Row[] = [];
  commands: Row[] = [];
  private next = 1;
  private table(name: string): Row[] {
    return (this as any)[name];
  }
  async select(table: string, query: Record<string, string> = {}): Promise<Row[]> {
    return this.table(table).filter((r) => Object.entries(query).every(([k, v]) => !v.startsWith("eq.") || String(r[k]) === v.slice(3)));
  }
  async insert(table: string, row: Row | Row[]): Promise<Row[]> {
    const rows = (Array.isArray(row) ? row : [row]).map((r) => ({ id: `id-${this.next++}`, ...r }));
    this.table(table).push(...rows);
    return rows;
  }
  async update(): Promise<Row[]> {
    return [];
  }
}

let count = 0;
function setup(tasks: Task[]) {
  const dir = join(root, `b${count++}`);
  mkdirSync(dir, { recursive: true });
  const ledgerPath = join(dir, "ledger.db");
  const ledger = new Ledger(ledgerPath);
  openLedgers.push(ledger);
  ledger.createNight({ id: "n1", startedAt: "2026-12-20T01:00:00.000Z", budgetTokens: 1000, tasks });
  ledger.event("n1", "night.start", `${tasks.length} tasks`);
  const cloud = new FakeCloud();
  const bridge = new CloudBridge({ client: cloud as any, stateDir: dir, ledgerPath, intervalMs: 5, maxTopupTokens: 1000, log: () => {} });
  const bodies = (type: string): Record<string, unknown>[] =>
    cloud.events.filter((e) => e.kind === "build").map((e) => JSON.parse(e.text)).filter((b) => b.type === type);
  return { ledger, cloud, bridge, bodies };
}

describe("CloudBridge build events", () => {
  it("announces every milestone and the four stages as pending, with the same keys in every row", async () => {
    const { cloud, bridge, bodies } = setup([milestone("m-m1", "Auth"), milestone("m-m2", "Dashboard")]);
    await bridge.tick();
    expect(bodies("milestone")).toEqual([
      { type: "milestone", state: "pending", title: "Auth" },
      { type: "milestone", state: "pending", title: "Dashboard" },
    ]);
    expect(cloud.events.filter((e) => e.kind === "build" && e.task_id !== null).map((e) => e.task_id)).toEqual(["m-m1", "m-m2"]);
    expect(bodies("stage").map((b) => b.stage)).toEqual(["supabase", "render", "vercel", "smoke"]);
    expect(new Set(cloud.events.map((e) => Object.keys(e).sort().join(","))).size).toBe(1);
    expect(JSON.stringify(cloud.events)).not.toContain("SECRET PROMPT");
  });

  it("sends stage progress with the live url once a stage is recorded", async () => {
    const { ledger, bridge, bodies } = setup([milestone("m-m1", "Auth")]);
    await ledger.once("n1", "deploy:render", "act", async () => ({ id: "r1" }));
    await ledger.once("n1", "deploy:render", "record", async () => ({ stage: "render", status: "done", url: "https://api.example.com", detail: "created r1" }));
    await ledger.once("n1", "deploy:vercel", "record", async () => ({ stage: "vercel", status: "needs_you", detail: "deploy failed" }));
    await bridge.tick();
    const stages = bodies("stage").slice(4);
    expect(stages).toEqual([
      { type: "stage", stage: "render", state: "running", url: "", detail: "" },
      { type: "stage", stage: "render", state: "done", url: "https://api.example.com", detail: "created r1" },
      { type: "stage", stage: "vercel", state: "needs_you", url: "", detail: "deploy failed" },
    ]);
  });

  it("waits for a stage record that is not written yet, instead of reporting the stage as running", async () => {
    const { ledger, bridge, bodies } = setup([milestone("m-m1", "Auth")]);
    ledger.event("n1", "step.start", "deploy:render record");
    await bridge.tick();
    expect(bodies("stage").slice(4)).toEqual([]);
    await ledger.once("n1", "deploy:render", "record", async () => ({ status: "done", url: "https://r.example.com", detail: "ok" }));
    await bridge.tick();
    const later = bodies("stage").slice(4);
    expect(later.length).toBeGreaterThan(0);
    expect(later.every((b) => b.stage === "render" && b.state === "done" && b.url === "https://r.example.com")).toBe(true);
  });

  it("sends approval requests and answers, skipped and parked milestones, and pause and resume", async () => {
    const { ledger, bridge, bodies, cloud } = setup([milestone("m-m1", "Auth"), milestone("m-m2", "Dash")]);
    ledger.event("n1", "approval-request", "render");
    ledger.event("n1", "approval-done", "render approve");
    ledger.event("n1", "skipped", "m-m2: skipped by you");
    ledger.event("n1", "parked", "m-m1: provider outage");
    ledger.event("n1", "paused", "1 task(s) are waiting");
    ledger.event("n1", "unpaused", "the night continues");
    ledger.event("n1", "skipped", "other-task: nothing");
    await bridge.tick();
    expect(bodies("approval")).toEqual([
      { type: "approval", stage: "render", state: "waiting" },
      { type: "approval", stage: "render", state: "approve" },
    ]);
    expect(bodies("milestone").slice(2)).toEqual([
      { type: "milestone", state: "skipped", title: "Dash" },
      { type: "milestone", state: "parked", title: "Auth" },
    ]);
    expect(bodies("control")).toEqual([{ type: "control", paused: true }, { type: "control", paused: false }]);
    expect(cloud.events.every((e) => e.text.length <= 2000)).toBe(true);
  });

  it("cleans a milestone title and leaves other nights' events as they were", async () => {
    const long = `x${"y".repeat(300)} C:\\Users\\bob\\secret`;
    const build = setup([milestone("m-m1", long)]);
    await build.bridge.tick();
    const title = String(build.bodies("milestone")[0]?.title);
    expect(title.length).toBeLessThanOrEqual(80);
    expect(title).not.toContain("bob");

    const plain = setup([{ id: "t1", kind: "sonar-fix", title: "Fix", risk: "low", path: "a.ts", prompt: "p", value: 1, estimatedTokens: 1 } as Task]);
    plain.ledger.event("n1", "paused", "1 task(s) are waiting");
    await plain.bridge.tick();
    expect(plain.cloud.events.filter((e) => e.kind === "build")).toEqual([]);
  });
});
