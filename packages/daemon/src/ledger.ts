import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type { GoalReport, MessageReport, NightReport, Outcome, Task, TaskReport } from "@moonlighter/agents";
import { killPoint } from "./chaos.ts";

export interface Night {
  id: string;
  startedAt: string;
  budgetTokens: number;
  tasks: Task[];
}

/** Append-mostly record of the night. Every write is committed before the call returns. */
export class Ledger {
  private readonly db: Database.Database;

  /** `readonly` opens an existing ledger without writing to it (no schema changes, no journal mode). */
  constructor(file: string, options: { readonly?: boolean } = {}) {
    if (options.readonly) {
      this.db = new Database(file, { readonly: true, fileMustExist: true });
      return;
    }
    mkdirSync(dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS nights (
        id TEXT PRIMARY KEY, started_at TEXT NOT NULL, status TEXT NOT NULL,
        budget INTEGER NOT NULL, tasks TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS steps (
        night TEXT NOT NULL, task TEXT NOT NULL, step TEXT NOT NULL,
        output TEXT NOT NULL, hash TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY (night, task, step));
      CREATE TABLE IF NOT EXISTS spend (
        night TEXT NOT NULL, task TEXT NOT NULL, tokens INTEGER NOT NULL, estimated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        night TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
    `);
  }

  close(): void {
    this.db.close();
  }

  activeNight(): Night | null {
    const row: any = this.db.prepare("SELECT * FROM nights WHERE status = 'running'").get();
    return row ? toNight(row) : null;
  }

  latestNight(): (Night & { status: string }) | null {
    const row: any = this.db.prepare("SELECT * FROM nights ORDER BY started_at DESC LIMIT 1").get();
    return row ? { ...toNight(row), status: row.status } : null;
  }

  /** Every night, newest first. */
  nights(): (Night & { status: string })[] {
    const rows = this.db.prepare("SELECT * FROM nights ORDER BY started_at DESC, rowid DESC").all() as any[];
    return rows.map((row) => ({ ...toNight(row), status: row.status }));
  }

  createNight(night: Night): void {
    this.db
      .prepare("INSERT INTO nights VALUES (?, ?, 'running', ?, ?)")
      .run(night.id, night.startedAt, night.budgetTokens, JSON.stringify(night.tasks));
  }

  setNightStatus(id: string, status: "finished" | "tripwire"): void {
    this.db.prepare("UPDATE nights SET status = ? WHERE id = ?").run(status, id);
  }

  step<T>(night: string, task: string, step: string): T | undefined {
    const row: any = this.db
      .prepare("SELECT output FROM steps WHERE night = ? AND task = ? AND step = ?")
      .get(night, task, step);
    return row ? (JSON.parse(row.output) as T) : undefined;
  }

  completedSteps(night: string, task: string): string[] {
    return this.db
      .prepare("SELECT step FROM steps WHERE night = ? AND task = ? ORDER BY rowid")
      .all(night, task)
      .map((row: any) => row.step as string);
  }

  /**
   * Runs `work` unless this step already has a recorded result, in which case that result is returned.
   * This is what makes a kill between "the step finished" and "Omega saved its checkpoint" harmless.
   */
  async once<T>(night: string, task: string, step: string, work: () => Promise<T>): Promise<T> {
    const recorded = this.step<T>(night, task, step);
    if (recorded !== undefined) return recorded;
    killPoint(step, "before");
    this.event(night, "step.start", `${task} ${step}`);
    const result = await work();
    killPoint(step, "during");
    const output = JSON.stringify(result);
    this.db
      .prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)")
      .run(night, task, step, output, createHash("sha256").update(output).digest("hex"), new Date().toISOString());
    killPoint(step, "after");
    return result;
  }

  /** Forgets every recorded step of one task so it can run again. Spend and events stay. Used only to retry a task that did not finish. */
  forgetTask(night: string, task: string): void {
    this.db.prepare("DELETE FROM steps WHERE night = ? AND task = ?").run(night, task);
  }

  addSpend(night: string, task: string, tokens: number, estimated: boolean): void {
    this.db.prepare("INSERT INTO spend VALUES (?, ?, ?, ?)").run(night, task, tokens, estimated ? 1 : 0);
  }

  spent(night: string, task?: string): { tokens: number; estimated: boolean } {
    const row: any = this.db
      .prepare(
        `SELECT COALESCE(SUM(tokens), 0) AS tokens, COALESCE(MAX(estimated), 0) AS estimated
         FROM spend WHERE night = @night AND (@task IS NULL OR task = @task)`,
      )
      .get({ night, task: task ?? null });
    return { tokens: row.tokens, estimated: row.estimated === 1 };
  }

  event(night: string, kind: string, detail: string): void {
    this.db.prepare("INSERT INTO events VALUES (?, ?, ?, ?)").run(night, new Date().toISOString(), kind, detail);
  }

  events(night: string): { at: string; kind: string; detail: string }[] {
    return this.db.prepare("SELECT at, kind, detail FROM events WHERE night = ? ORDER BY rowid").all(night) as any;
  }

  /** The last `count` events of the latest night, oldest first. */
  recentEvents(count: number): { id: number; night: string; at: string; kind: string; detail: string }[] {
    const night: any = this.db.prepare("SELECT id FROM nights ORDER BY started_at DESC LIMIT 1").get();
    if (!night) return [];
    const rows = this.db
      .prepare("SELECT rowid AS id, night, at, kind, detail FROM events WHERE night = ? ORDER BY rowid DESC LIMIT ?")
      .all(night.id, count) as any[];
    return rows.reverse();
  }

  /** The latest night's events after the given rowid, oldest first. */
  eventsAfter(afterId: number, limit = 200): { id: number; night: string; at: string; kind: string; detail: string }[] {
    const night: any = this.db.prepare("SELECT id FROM nights ORDER BY started_at DESC LIMIT 1").get();
    if (!night) return [];
    return this.db
      .prepare(
        "SELECT rowid AS id, night, at, kind, detail FROM events WHERE night = ? AND rowid > ? ORDER BY rowid LIMIT ?",
      )
      .all(night.id, afterId, limit) as any;
  }

  /** The night's effective budget: the original plus every approved top-up. */
  budget(night: string): number {
    const row: any = this.db.prepare("SELECT budget FROM nights WHERE id = ?").get(night);
    let total: number = row?.budget ?? 0;
    for (const event of this.events(night)) {
      if (event.kind !== "topup") continue;
      try {
        const tokens = JSON.parse(event.detail).tokens;
        if (Number.isInteger(tokens) && tokens > 0) total += tokens;
      } catch {
        // A malformed detail adds nothing.
      }
    }
    return total;
  }

  report(night: Night, status: string): NightReport {
    const tasks: TaskReport[] = [];
    const dropped: Task[] = [];
    for (const task of night.tasks) {
      const outcome = this.step<Outcome>(night.id, task.id, "record") ?? null;
      const started = outcome !== null || this.completedSteps(night.id, task.id).length > 0;
      const spend = this.spent(night.id, task.id);
      if (started) tasks.push({ task, outcome, tokens: spend.tokens, tokensEstimated: spend.estimated });
      else if (status === "finished") dropped.push(task);
    }
    const events = this.events(night.id);
    const saved = events.find((e) => e.kind === "goals");
    const goals: GoalReport[] = saved
      ? (JSON.parse(saved.detail) as Omit<GoalReport, "planned">[]).map((g) => ({
          ...g,
          planned: night.tasks.filter((t) => t.goal === g.title).length,
        }))
      : [];
    const budgetTokens = this.budget(night.id);
    const toppedUp = budgetTokens - night.budgetTokens;
    const messages = events
      .filter((e) => e.kind === "instruction")
      .flatMap((e) => {
        try {
          const { kind, text } = JSON.parse(e.detail);
          return typeof text === "string" ? [{ at: e.at, kind: kind === "goal" ? "goal" : "instruction", text }] : [];
        } catch {
          return [];
        }
      }) as MessageReport[];
    const notable = events.filter((e) => !["step.start", "night.start", "goals", "instruction", "replan-state", "requeue"].includes(e.kind));
    const report: NightReport = { id: night.id, startedAt: night.startedAt, status, budgetTokens, tasks, dropped, events: notable };
    if (messages.length) report.messages = messages;
    if (toppedUp > 0) report.toppedUpTokens = toppedUp;
    return goals.length ? { ...report, goals } : report;
  }
}

function toNight(row: any): Night {
  return { id: row.id, startedAt: row.started_at, budgetTokens: row.budget, tasks: JSON.parse(row.tasks) };
}
