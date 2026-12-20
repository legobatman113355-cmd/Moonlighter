import type { Adapter, DeploySpec } from "./adapter.ts";

export interface FakeResource {
  id: string;
  name: string;
  updates: number;
}

export interface FakeOptions {
  /** The nth call (1-based, across all methods) throws before it has any effect. */
  failOnCall?: number;
  /** `find` never sees existing resources, so a retried create makes a second one. */
  duplicateOnRetry?: boolean;
  /** The nth call takes effect, then throws as if the response was lost. */
  timeoutOnCall?: number;
}

export interface FakeAdapter extends Adapter<FakeResource> {
  calls: string[];
  resources: FakeResource[];
}

export function fakeAdapter(name: string, options: FakeOptions = {}): FakeAdapter {
  const calls: string[] = [];
  const resources: FakeResource[] = [];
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
    async find(spec: DeploySpec) {
      const call = enter("find");
      const found = options.duplicateOnRetry ? undefined : resources.find((r) => r.name === spec.name);
      leave(call);
      return found ?? null;
    },
    async create(spec: DeploySpec) {
      const call = enter("create");
      const resource: FakeResource = { id: `${name}-${next++}`, name: spec.name, updates: 0 };
      resources.push(resource);
      leave(call);
      return resource;
    },
    async update(_spec: DeploySpec, resource: FakeResource) {
      const call = enter("update");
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
  };
}
