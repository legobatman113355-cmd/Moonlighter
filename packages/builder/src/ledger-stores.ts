import type { IntentStore } from "@moonlighter/deploy";
import type { Ledger } from "@moonlighter/daemon";
import type { StepStore } from "./stages.ts";

const INTENT_EVENT = "deploy-intent";
const RESOURCE_EVENT = "deploy-resource";

function taskOf(stage: string): string {
  return `deploy:${stage}`;
}

/** Keeps each deploy step's result in the night's ledger, so a restart never repeats a finished step. */
export class LedgerStepStore implements StepStore {
  constructor(
    private readonly ledger: Ledger,
    private readonly night: string,
  ) {}

  once<T>(stage: string, step: string, fn: () => Promise<T>): Promise<T> {
    return this.ledger.once(this.night, taskOf(stage), step, fn);
  }
}

interface KeyedDetail {
  key: string;
  id?: string;
}

function parseDetail(detail: string): KeyedDetail | null {
  try {
    const value: unknown = JSON.parse(detail);
    if (typeof value !== "object" || value === null) return null;
    const { key, id } = value as { key?: unknown; id?: unknown };
    if (typeof key !== "string") return null;
    return typeof id === "string" ? { key, id } : { key };
  } catch {
    return null;
  }
}

/** Remembers which resources were requested and created, as ledger events that survive a restart. */
export class LedgerIntentStore implements IntentStore {
  constructor(
    private readonly ledger: Ledger,
    private readonly night: string,
  ) {}

  private entries(kind: string): KeyedDetail[] {
    return this.ledger
      .events(this.night)
      .filter((event) => event.kind === kind)
      .map((event) => parseDetail(event.detail))
      .filter((entry): entry is KeyedDetail => entry !== null);
  }

  intent(key: string): void {
    if (this.has(key)) return;
    this.ledger.event(this.night, INTENT_EVENT, JSON.stringify({ key }));
  }

  resource(key: string): string | null {
    const found = this.entries(RESOURCE_EVENT).filter((entry) => entry.key === key);
    return found[found.length - 1]?.id ?? null;
  }

  record(key: string, id: string): void {
    this.ledger.event(this.night, RESOURCE_EVENT, JSON.stringify({ key, id }));
  }

  has(key: string): boolean {
    return this.entries(INTENT_EVENT).some((entry) => entry.key === key) || this.resource(key) !== null;
  }
}
