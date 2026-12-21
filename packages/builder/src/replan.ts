import { orderMilestones, type BuildPlan, type Milestone } from "./plan.ts";

export type Action =
  | { kind: "skip"; id: string }
  | { kind: "retry"; id: string }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "add"; text: string }
  | { kind: "repair-rounds"; rounds: number }
  | { kind: "note"; text: string };

export interface HistoryEntry {
  version: number;
  at: string;
  action: Action;
  summary: string;
}

export interface PlanState {
  version: number;
  plan: BuildPlan;
  skipped: string[];
  retry: string[];
  paused: boolean;
  repairRounds: number;
  proposed: string[];
  history: HistoryEntry[];
}

const MAX_NOTE_CHARS = 1000;
const MAX_ADD_CHARS = 500;
const MIN_REPAIR_ROUNDS = 1;
const MAX_REPAIR_ROUNDS = 5;

const SKIP_PATTERN = /^skip\s+([a-z0-9]{1,12})$/i;
const RETRY_PATTERN = /^retry\s+([a-z0-9]{1,12})$/i;
const ADD_PREFIX = /^add\s+milestone:/i;
const ROUNDS_PATTERN = /^raise\s+repair\s+rounds\s+to\s+(\d{1,9})$/i;

function note(text: string): Action {
  return { kind: "note", text: text.slice(0, MAX_NOTE_CHARS) };
}

function parseAdd(text: string): Action {
  const prefix = ADD_PREFIX.exec(text);
  if (!prefix) return note(text);
  const body = text.slice(prefix[0].length).trim();
  if (body.length < 1 || body.length > MAX_ADD_CHARS) return note(text);
  return { kind: "add", text: body };
}

/** Reads one line of instruction text. Only an exact command becomes an action; everything else is a note. Never throws. */
export function parseInstruction(text: string): Action {
  const trimmed = String(text).trim();
  const skip = SKIP_PATTERN.exec(trimmed);
  if (skip?.[1]) return { kind: "skip", id: skip[1].toUpperCase() };
  const retry = RETRY_PATTERN.exec(trimmed);
  if (retry?.[1]) return { kind: "retry", id: retry[1].toUpperCase() };
  const lower = trimmed.toLowerCase();
  if (lower === "pause") return { kind: "pause" };
  if (lower === "resume") return { kind: "resume" };
  const rounds = ROUNDS_PATTERN.exec(trimmed);
  if (rounds?.[1]) {
    const count = Number(rounds[1]);
    return count >= MIN_REPAIR_ROUNDS && count <= MAX_REPAIR_ROUNDS ? { kind: "repair-rounds", rounds: count } : note(trimmed);
  }
  return parseAdd(trimmed);
}

export function startState(plan: BuildPlan, repairRounds: number): PlanState {
  return { version: 1, plan, skipped: [], retry: [], paused: false, repairRounds, proposed: [], history: [] };
}

function findMilestone(plan: BuildPlan, id: string): Milestone | undefined {
  const wanted = id.toLowerCase();
  return plan.milestones.find((milestone) => milestone.id.toLowerCase() === wanted);
}

/** The ids of every milestone that depends on `rootId`, directly or through others, in plan order. */
export function dependants(plan: BuildPlan, rootId: string): string[] {
  const reached = new Set<string>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const milestone of plan.milestones) {
      if (!reached.has(milestone.id) && milestone.dependsOn.some((dependency) => reached.has(dependency))) {
        reached.add(milestone.id);
        grew = true;
      }
    }
  }
  return plan.milestones.filter((milestone) => milestone.id !== rootId && reached.has(milestone.id)).map((milestone) => milestone.id);
}

interface Change {
  patch: Partial<Omit<PlanState, "version" | "history">>;
  summary: string;
}

function applySkip(state: PlanState, id: string, finished: string[]): Change {
  const target = findMilestone(state.plan, id);
  if (!target) return { patch: {}, summary: `Milestone ${id} is not in the plan, so nothing was skipped.` };
  if (finished.includes(target.id)) {
    return { patch: {}, summary: `Milestone ${target.id} is already finished, so it was not skipped.` };
  }
  const affected = [target.id, ...dependants(state.plan, target.id).filter((dependant) => !finished.includes(dependant))];
  const added = affected.filter((entry) => !state.skipped.includes(entry));
  if (added.length === 0) return { patch: {}, summary: `Milestone ${target.id} and its dependants were already skipped.` };
  const followers = added.filter((entry) => entry !== target.id);
  const tail = followers.length > 0 ? ` and the milestones that depend on it: ${followers.join(", ")}` : "";
  return {
    patch: { skipped: [...state.skipped, ...added], retry: state.retry.filter((entry) => !added.includes(entry)) },
    summary: `Skipped milestone ${target.id}${tail}.`,
  };
}

function applyRetry(state: PlanState, id: string, finished: string[]): Change {
  const target = findMilestone(state.plan, id);
  if (!target) return { patch: {}, summary: `Milestone ${id} is not in the plan, so nothing was queued for a retry.` };
  if (finished.includes(target.id)) {
    return { patch: {}, summary: `Milestone ${target.id} is already finished and done, so it will not be retried.` };
  }
  if (state.retry.includes(target.id)) return { patch: {}, summary: `Milestone ${target.id} was already queued for a retry.` };
  const stillSkipped = state.skipped.includes(target.id) ? " It is still skipped, so it will not run." : "";
  return { patch: { retry: [...state.retry, target.id] }, summary: `Queued milestone ${target.id} for a retry.${stillSkipped}` };
}

function change(state: PlanState, action: Action, finished: string[]): Change {
  switch (action.kind) {
    case "skip":
      return applySkip(state, action.id, finished);
    case "retry":
      return applyRetry(state, action.id, finished);
    case "pause":
      return { patch: { paused: true }, summary: "Paused the build; no new milestone starts until it is resumed." };
    case "resume":
      return { patch: { paused: false }, summary: "Resumed the build." };
    case "add":
      return {
        patch: { proposed: [...state.proposed, action.text] },
        summary: "Recorded the new milestone as a proposal; it is only listed in the report and is not run because it has no machine-checkable acceptance yet.",
      };
    case "repair-rounds":
      return { patch: { repairRounds: action.rounds }, summary: `Set the repair rounds to ${action.rounds}.` };
    case "note":
      return { patch: {}, summary: "Recorded the note; it changes nothing in the plan." };
  }
}

/** Applies one action and returns a new state; the old state and finished results are never touched. */
export function applyReplan(
  state: PlanState,
  action: Action,
  finished: string[],
  at: string,
): { state: PlanState; summary: string } {
  const { patch, summary } = change(state, action, finished);
  const version = state.version + 1;
  const next: PlanState = {
    ...state,
    skipped: [...state.skipped],
    retry: [...state.retry],
    proposed: [...state.proposed],
    ...patch,
    version,
    history: [...state.history, { version, at, action, summary }],
  };
  return { state: next, summary };
}

/** The milestones still to run, in dependency order: not skipped, and not finished unless queued for a retry. */
export function remainingMilestones(state: PlanState, finished: string[]): Milestone[] {
  return orderMilestones(state.plan).filter(
    (milestone) => !state.skipped.includes(milestone.id) && (!finished.includes(milestone.id) || state.retry.includes(milestone.id)),
  );
}
