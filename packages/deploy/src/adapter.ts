export interface DeploySpec {
  name: string;
  env: Record<string, string>;
  repo?: string;
  branch?: string;
  rootDir?: string;
  buildCommand?: string;
  startCommand?: string;
  migrations?: { file: string; sql: string }[];
  region?: string;
}

export interface Adapter<R> {
  name: string;
  find(spec: DeploySpec): Promise<R | null>;
  create(spec: DeploySpec): Promise<R>;
  update(spec: DeploySpec, resource: R): Promise<R>;
  health(resource: R): Promise<{ ok: boolean; detail: string }>;
  destroy?(resource: R): Promise<void>;
  /** Puts the previous deploy back in service after a bad redeploy. */
  rollback?(resource: R): Promise<void>;
}

export interface IntentStore {
  intent(key: string): void;
  resource(key: string): string | null;
  record(key: string, id: string): void;
  has(key: string): boolean;
}

/**
 * Idempotent create-or-update. The intent is written before anything is sent; because `find` looks the
 * resource up by its deterministic name, a crash between "create sent" and "id recorded" is repaired by
 * the next run finding the resource instead of creating a second one. `destroy` is never called here.
 */
export async function ensure<R extends { id: string }>(
  adapter: Adapter<R>,
  spec: DeploySpec,
  store: IntentStore,
): Promise<{ resource: R; created: boolean }> {
  const key = `${adapter.name}:${spec.name}`;
  store.intent(key);
  const existing = await adapter.find(spec);
  if (existing) {
    const resource = await adapter.update(spec, existing);
    store.record(key, resource.id);
    return { resource, created: false };
  }
  const resource = await adapter.create(spec);
  store.record(key, resource.id);
  return { resource, created: true };
}

export class MemoryIntentStore implements IntentStore {
  private readonly intents = new Set<string>();
  private readonly ids = new Map<string, string>();

  intent(key: string): void {
    this.intents.add(key);
  }

  resource(key: string): string | null {
    return this.ids.get(key) ?? null;
  }

  record(key: string, id: string): void {
    this.intents.add(key);
    this.ids.set(key, id);
  }

  has(key: string): boolean {
    return this.intents.has(key);
  }
}

export interface PollOptions {
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  maxPolls?: number;
}

/** Calls `check` until it returns a value, sleeping between calls; throws `message` when the limit is reached. */
export async function pollUntil<T>(check: () => Promise<T | null>, options: PollOptions, message: string): Promise<T> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const interval = options.pollIntervalMs ?? 5000;
  const limit = options.maxPolls ?? 120;
  for (let i = 0; i < limit; i++) {
    const value = await check();
    if (value !== null) return value;
    await sleep(interval);
  }
  throw new Error(message);
}
