export interface Budgeted {
  id: string;
  /** Relative worth of finishing the task; higher is better. */
  value: number;
  estimatedTokens: number;
}

export interface Forecast<T extends Budgeted> {
  fits: T[];
  dropped: T[];
  plannedTokens: number;
  /** Extra tokens that would let every dropped task run. */
  topUpNeeded: number;
}

/** Fallback when the worker does not report usage: roughly four characters per token. */
export const tokensFromChars = (chars: number): number => Math.ceil(chars / 4);

/** Orders tasks by value per token and splits them into what fits and what does not. */
export function forecast<T extends Budgeted>(tasks: T[], availableTokens: number): Forecast<T> {
  const ordered = [...tasks].sort(
    (a, b) => b.value / b.estimatedTokens - a.value / a.estimatedTokens || a.id.localeCompare(b.id),
  );
  const fits: T[] = [];
  const dropped: T[] = [];
  let plannedTokens = 0;
  for (const task of ordered) {
    if (plannedTokens + task.estimatedTokens <= availableTokens) {
      fits.push(task);
      plannedTokens += task.estimatedTokens;
    } else {
      dropped.push(task);
    }
  }
  const droppedTokens = dropped.reduce((sum, t) => sum + t.estimatedTokens, 0);
  return {
    fits,
    dropped,
    plannedTokens,
    topUpNeeded: dropped.length === 0 ? 0 : Math.max(0, plannedTokens + droppedTokens - availableTokens),
  };
}

/**
 * How much estimates should be scaled by, given what finished tasks really cost.
 * Never drops below 1: one cheap task is not a reason to start work that might not fit.
 */
export function overrunFactor(history: { estimated: number; actual: number }[]): number {
  const estimated = history.reduce((sum, h) => sum + h.estimated, 0);
  const actual = history.reduce((sum, h) => sum + h.actual, 0);
  return estimated === 0 ? 1 : Math.max(1, actual / estimated);
}

/** The next task to start, re-forecast against actual spend, or null if nothing fits. */
export function nextTask<T extends Budgeted>(
  remaining: T[],
  budget: number,
  spent: number,
  history: { estimated: number; actual: number }[],
): T | null {
  const factor = overrunFactor(history);
  const scaled = remaining.map((t) => ({ ...t, estimatedTokens: Math.ceil(t.estimatedTokens * factor) }));
  const first = forecast(scaled, budget - spent).fits[0];
  return first ? remaining.find((t) => t.id === first.id)! : null;
}
