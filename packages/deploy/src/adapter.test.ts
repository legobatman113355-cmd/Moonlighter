import { describe, expect, it } from "vitest";
import { ensure, MemoryIntentStore, type DeploySpec } from "./adapter.ts";
import { fakeAdapter } from "./fakes.ts";

const spec: DeploySpec = { name: "app-abc123", env: {} };

describe("ensure", () => {
  it("creates once and updates on the second run", async () => {
    const adapter = fakeAdapter("fake");
    const store = new MemoryIntentStore();
    const first = await ensure(adapter, spec, store);
    const second = await ensure(adapter, spec, store);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(adapter.resources).toHaveLength(1);
    expect(adapter.calls.filter((c) => c === "create")).toHaveLength(1);
    expect(store.resource("fake:app-abc123")).toBe(first.resource.id);
    expect(store.has("fake:app-abc123")).toBe(true);
  });

  it("writes the intent before any create", async () => {
    const adapter = fakeAdapter("fake");
    const store = new MemoryIntentStore();
    const original = adapter.create.bind(adapter);
    let intentSeen = false;
    adapter.create = async (s) => {
      intentSeen = store.has("fake:app-abc123");
      return original(s);
    };
    await ensure(adapter, spec, store);
    expect(intentSeen).toBe(true);
  });

  it("creates nothing new when a crash fell between create and record", async () => {
    const adapter = fakeAdapter("fake");
    const store = new MemoryIntentStore();
    const crashing = new (class extends MemoryIntentStore {
      override record(): void {
        throw new Error("crash before the id was recorded");
      }
    })();
    await expect(ensure(adapter, spec, crashing)).rejects.toThrow("crash");
    expect(adapter.resources).toHaveLength(1);
    const again = await ensure(adapter, spec, store);
    expect(again.created).toBe(false);
    expect(adapter.resources).toHaveLength(1);
    expect(adapter.calls.filter((c) => c === "create")).toHaveLength(1);
  });

  it("survives a lost create response without a second resource", async () => {
    const adapter = fakeAdapter("fake", { timeoutOnCall: 2 });
    const store = new MemoryIntentStore();
    await expect(ensure(adapter, spec, store)).rejects.toThrow("injected timeout");
    const again = await ensure(adapter, spec, store);
    expect(again.created).toBe(false);
    expect(adapter.resources).toHaveLength(1);
  });

  it("a service whose find misses would duplicate, which the fake can show", async () => {
    const adapter = fakeAdapter("fake", { duplicateOnRetry: true });
    const store = new MemoryIntentStore();
    await ensure(adapter, spec, store);
    await ensure(adapter, spec, store);
    expect(adapter.resources).toHaveLength(2);
  });

  it("propagates an injected failure and has no effect from it", async () => {
    const adapter = fakeAdapter("fake", { failOnCall: 2 });
    await expect(ensure(adapter, spec, new MemoryIntentStore())).rejects.toThrow("injected failure");
    expect(adapter.resources).toHaveLength(0);
  });

  it("never calls destroy", async () => {
    const adapter = fakeAdapter("fake");
    const store = new MemoryIntentStore();
    await ensure(adapter, spec, store);
    await ensure(adapter, spec, store);
    expect(adapter.calls).not.toContain("destroy");
  });
});
