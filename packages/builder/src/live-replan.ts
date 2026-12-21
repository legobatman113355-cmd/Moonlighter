import type { Outcome } from "@moonlighter/agents";
import type { Ledger, ReplanControl, ReplanInput } from "@moonlighter/daemon";
import { milestoneTaskId } from "./milestones.ts";
import type { BuildPlan } from "./plan.ts";
import { applyReplan, dependants, parseInstruction, startState, type Action, type PlanState } from "./replan.ts";

/** What happened to one phone or cloud message. Written once per inbox message id, which makes applying it idempotent. */
export interface ReplanRecord {
  messageId: string;
  device?: string;
  text: string;
  result: "applied" | "rejected" | "ignored";
  summary: string;
  at: string;
  action: Action;
  version: number;
  skipped: string[];
  retry: string[];
  paused: boolean;
  repairRounds: number;
  proposed: string[];
  /** Task ids that were queued to run again by this message. */
  requeue: string[];
}

export const REPLAN_STATE_EVENT = "replan-state";
const MAX_TEXT = 200;
const COMMAND_WORD = /^(skip|retry|raise|add\s+milestone)\b/i;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
}

function isRecord(value: unknown): value is ReplanRecord {
  const v = value as Partial<ReplanRecord> | null;
  return (
    typeof v === "object" && v !== null && typeof v.messageId === "string" && typeof v.version === "number" &&
    Array.isArray(v.skipped) && Array.isArray(v.retry) && Array.isArray(v.proposed) && Array.isArray(v.requeue) &&
    typeof v.paused === "boolean" && typeof v.repairRounds === "number"
  );
}

/** Every message already handled in this night, oldest first. */
export function readReplans(ledger: Ledger, nightId: string): ReplanRecord[] {
  const records: ReplanRecord[] = [];
  for (const event of ledger.events(nightId)) {
    if (event.kind !== REPLAN_STATE_EVENT) continue;
    try {
      const value: unknown = JSON.parse(event.detail);
      if (isRecord(value)) records.push(value);
    } catch {
      // An unreadable record is not one we can rebuild from.
    }
  }
  return records;
}

/** The plan state after every applied message. Version 1 is the plan as parsed. */
export function rebuildState(plan: BuildPlan, repairRounds: number, records: ReplanRecord[]): PlanState {
  const start = startState(plan, repairRounds);
  const applied = records.filter((record) => record.result === "applied");
  const last = applied[applied.length - 1];
  if (last === undefined) return start;
  return {
    ...start,
    version: last.version,
    skipped: last.skipped,
    retry: last.retry,
    paused: last.paused,
    repairRounds: last.repairRounds,
    proposed: last.proposed,
    history: applied.map((record) => ({ version: record.version, at: record.at, action: record.action, summary: record.summary })),
  };
}

function taskOf(milestoneId: string): string {
  return milestoneTaskId({ id: milestoneId });
}

function doneMilestones(plan: BuildPlan, ledger: Ledger, nightId: string): string[] {
  return plan.milestones
    .filter((milestone) => ledger.step<Outcome>(nightId, taskOf(milestone.id), "record")?.status === "done")
    .map((milestone) => milestone.id);
}

/** The unfinished milestone to run again, plus the dependants that only ended because it did. Never a done one. */
function requeueFor(plan: BuildPlan, ledger: Ledger, nightId: string, id: string, skipped: string[]): string[] {
  const target = plan.milestones.find((milestone) => milestone.id.toLowerCase() === id.toLowerCase());
  if (target === undefined || skipped.includes(target.id)) return [];
  const queued: string[] = [];
  const own = ledger.step<Outcome>(nightId, taskOf(target.id), "record");
  if (own !== undefined && own.status !== "done") queued.push(taskOf(target.id));
  for (const dependant of dependants(plan, target.id)) {
    const outcome = ledger.step<Outcome>(nightId, taskOf(dependant), "record");
    const byDependency = outcome?.status === "needs_you" && outcome.reason.startsWith("skipped:");
    if (byDependency && !skipped.includes(dependant)) queued.push(taskOf(dependant));
  }
  return queued;
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

interface Handled {
  record: ReplanRecord;
  state: PlanState;
}

function fields(state: PlanState): Pick<ReplanRecord, "version" | "skipped" | "retry" | "paused" | "repairRounds" | "proposed"> {
  return { version: state.version, skipped: state.skipped, retry: state.retry, paused: state.paused, repairRounds: state.repairRounds, proposed: state.proposed };
}

function handle(plan: BuildPlan, ledger: Ledger, nightId: string, state: PlanState, entry: ReplanInput["entries"][number], at: string): Handled {
  const text = entry.message.text;
  const base = { messageId: entry.id, text: oneLine(text), at, ...(entry.message.device === undefined ? {} : { device: entry.message.device }) };
  const action = parseInstruction(text);
  if (action.kind === "note") {
    const command = COMMAND_WORD.test(text.trim());
    const result = command ? "rejected" : "ignored";
    const summary = command ? "Not a valid command, so nothing changed." : "Stored as a note; it changes nothing.";
    return { state, record: { ...base, result, summary, action: { kind: "note", text: oneLine(text) }, ...fields(state), requeue: [] } };
  }
  const next = applyReplan(state, action, doneMilestones(plan, ledger, nightId), at);
  const listChecked = action.kind === "skip" || action.kind === "retry";
  const noEffect = listChecked && sameList(state.skipped, next.state.skipped) && sameList(state.retry, next.state.retry);
  if (noEffect) {
    return { state, record: { ...base, result: "rejected", summary: next.summary, action, ...fields(state), requeue: [] } };
  }
  const requeue = action.kind === "retry" ? requeueFor(plan, ledger, nightId, action.id, next.state.skipped) : [];
  return { state: next.state, record: { ...base, result: "applied", summary: next.summary, action, ...fields(next.state), requeue } };
}

function describe(record: ReplanRecord): string {
  const who = record.device === undefined ? "" : ` from ${record.device}`;
  const version = record.result === "applied" ? ` (plan v${record.version})` : "";
  const label = record.result.charAt(0).toUpperCase() + record.result.slice(1);
  return `${label}${version}${who}: "${record.text}". ${record.summary}`;
}

/** The lines for the build report's "Changes during the night" section. */
export function changeLines(records: ReplanRecord[]): string[] {
  return records.map(describe);
}

/**
 * The replan hook for `runNight`. Each inbox message is parsed strictly, applied to the plan as a new version
 * and written to the ledger under its inbox id; a message whose id is already there is never applied again.
 * The state is rebuilt from the ledger on every call, so a restart changes nothing.
 */
export function liveReplanner(plan: BuildPlan, repairRounds: number, now: () => Date = () => new Date()): (input: ReplanInput) => ReplanControl {
  return ({ ledger, night, entries }) => {
    const records = readReplans(ledger, night.id);
    let state = rebuildState(plan, repairRounds, records);
    const seen = new Set(records.map((record) => record.messageId));
    for (const entry of entries) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      const handled = handle(plan, ledger, night.id, state, entry, now().toISOString());
      ledger.event(night.id, REPLAN_STATE_EVENT, JSON.stringify(handled.record));
      ledger.event(night.id, "replan", describe(handled.record));
      records.push(handled.record);
      state = handled.state;
    }
    return {
      skip: state.skipped.map(taskOf),
      requeue: records.flatMap((record) => record.requeue.map((task) => ({ task, token: record.messageId }))),
      paused: state.paused,
    };
  };
}
