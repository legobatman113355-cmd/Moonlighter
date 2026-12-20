import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Task } from "@moonlighter/agents";
import { Ledger } from "./ledger.ts";
import { describeSessions, listSessions } from "./sessions.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-sessions-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

const task = (id: string): Task =>
  ({ id, kind: id.startsWith("prompt-") ? "custom" : "sonar-fix", title: `T ${id}`, risk: "low", path: ".", prompt: "p", value: 1, estimatedTokens: 1 }) as Task;

describe("sessions", () => {
  it("prints a friendly line for an empty ledger", () => {
    expect(describeSessions([])).toEqual(["No sessions yet."]);
  });

  it("lists newest first and tells prompt sessions from nights", async () => {
    const ledger = new Ledger(join(root, "l.db"));
    try {
      expect(listSessions(ledger)).toEqual([]);
      ledger.createNight({ id: "n1", startedAt: "2026-01-01T00:00:00Z", budgetTokens: 10, tasks: [task("a"), task("b")] });
      ledger.setNightStatus("n1", "finished");
      await ledger.once("n1", "a", "record", async () => ({ status: "needs_you", reason: "x" }));
      await ledger.once("n1", "b", "record", async () => ({ status: "done" }));
      ledger.addSpend("n1", "a", 50, false);
      ledger.createNight({ id: "p1", startedAt: "2026-01-02T00:00:00Z", budgetTokens: 10, tasks: [task("prompt-12345678")] });
      const list = listSessions(ledger);
      expect(list.map((s) => [s.id, s.kind, s.status, s.done, s.total, s.tokens])).toEqual([
        ["p1", "prompt", "running", 0, 1, 0],
        ["n1", "night", "finished", 1, 2, 50],
      ]);
      expect(list[0]!.title).toBe("T prompt-12345678");
      expect(list[1]!.title).toBe("2 planned tasks");
      const lines = describeSessions(list);
      expect(lines[0]).toContain("2026-01-02");
      expect(lines[1]).toContain("1/2 done");
    } finally {
      ledger.close();
    }
  });
});
