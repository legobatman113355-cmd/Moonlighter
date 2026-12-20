import type { Adapter, DeploySpec } from "./adapter.ts";

export interface FakeResource {
  id: string;
  name: string;
  updates: number;
  url?: string;
}

export interface FakeOptions {
  /** The nth call (1-based, across all methods) throws before it has any effect. */
  failOnCall?: number;
  /** `find` never sees existing resources, so a retried create makes a second one. */
  duplicateOnRetry?: boolean;
  /** The nth call takes effect, then throws as if the response was lost. */
  timeoutOnCall?: number;
  /** Created resources carry this URL. */
  url?: string;
}

export interface FakeAdapter extends Adapter<FakeResource> {
  calls: string[];
  resources: FakeResource[];
  /** Every spec passed to `create` or `update`, in order. */
  specs: DeploySpec[];
  /** Resources `rollback` was called on, in order. */
  rollbacks: FakeResource[];
}

export function fakeAdapter(name: string, options: FakeOptions = {}): FakeAdapter {
  const calls: string[] = [];
  const resources: FakeResource[] = [];
  const specs: DeploySpec[] = [];
  const rollbacks: FakeResource[] = [];
  let count = 0;
  let next = 1;

  function enter(method: string): number {
    count++;
    calls.push(method);
    if (options.failOnCall === count) throw new Error(`injected failure on call ${count}`);
    return count;
  }

  function leave(call: number): void {
    if (options.timeoutOnCall === call) throw new Error(`injected timeout on call ${call}`);
  }

  return {
    name,
    calls,
    resources,
    specs,
    rollbacks,
    async find(spec: DeploySpec) {
      const call = enter("find");
      const found = options.duplicateOnRetry ? undefined : resources.find((r) => r.name === spec.name);
      leave(call);
      return found ?? null;
    },
    async create(spec: DeploySpec) {
      const call = enter("create");
      const resource: FakeResource = { id: `${name}-${next++}`, name: spec.name, updates: 0 };
      if (options.url !== undefined) resource.url = options.url;
      specs.push(spec);
      resources.push(resource);
      leave(call);
      return resource;
    },
    async update(spec: DeploySpec, resource: FakeResource) {
      const call = enter("update");
      specs.push(spec);
      resource.updates++;
      leave(call);
      return resource;
    },
    async health(resource: FakeResource) {
      const call = enter("health");
      leave(call);
      return { ok: resources.includes(resource), detail: "fake" };
    },
    async destroy(resource: FakeResource) {
      const call = enter("destroy");
      const index = resources.indexOf(resource);
      if (index >= 0) resources.splice(index, 1);
      leave(call);
    },
    async rollback(resource: FakeResource) {
      const call = enter("rollback");
      rollbacks.push(resource);
      leave(call);
    },
  };
}
