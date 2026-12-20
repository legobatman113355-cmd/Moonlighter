import type { Outcome } from "@moonlighter/agents";
import type { Ledger } from "./ledger.ts";

export interface SessionSummary {
  id: string;
  startedAt: string;
  /** A prompt session is a night holding exactly one task made from a prompt. */
  kind: "night" | "prompt";
  status: string;
  done: number;
  total: number;
  tokens: number;
  title: string;
}

/** Every session in the ledger, newest first. */
export function listSessions(ledger: Ledger): SessionSummary[] {
  return ledger.nights().map((night) => {
    const prompt = night.tasks.length === 1 && night.tasks[0]?.id.startsWith("prompt-");
    const done = night.tasks.filter((t) => ledger.step<Outcome>(night.id, t.id, "record")?.status === "done").length;
    return {
      id: night.id,
      startedAt: night.startedAt,
      kind: prompt ? "prompt" : "night",
      status: night.status,
      done,
      total: night.tasks.length,
      tokens: ledger.spent(night.id).tokens,
      title: prompt ? (night.tasks[0]?.title ?? "") : `${night.tasks.length} planned task${night.tasks.length === 1 ? "" : "s"}`,
    };
  });
}

/** One line per session for the terminal. */
export function describeSessions(sessions: SessionSummary[]): string[] {
  if (sessions.length === 0) return ["No sessions yet."];
  return sessions.map(
    (s) =>
      `${s.id}  ${s.startedAt.slice(0, 10)}  ${s.kind.padEnd(6)}  ${s.status.padEnd(9)}  ${s.done}/${s.total} done  ${s.tokens.toLocaleString("en-US")} tokens  ${s.title}`,
  );
}
