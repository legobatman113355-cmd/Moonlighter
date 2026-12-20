import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { Ledger } from "@moonlighter/daemon";
import { LedgerIntentStore, LedgerStepStore } from "./ledger-stores.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-stores-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

let count = 0;
function open(file: string): Ledger {
  return new Ledger(file);
}

function fresh(): string {
  count += 1;
  return join(root, `ledger-${count}.db`);
}

describe("LedgerStepStore", () => {
  it("runs a step once, also after the ledger was closed and opened again", async () => {
    const file = fresh();
    const work = vi.fn(async () => ({ ok: true, value: 7 }));
    const first = open(file);
    expect(await new LedgerStepStore(first, "n1").once("render", "act", work)).toEqual({ ok: true, value: 7 });
    first.close();
    const second = open(file);
    expect(await new LedgerStepStore(second, "n1").once("render", "act", work)).toEqual({ ok: true, value: 7 });
    second.close();
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("keeps stages, steps and nights apart", async () => {
    const ledger = open(fresh());
    const work = vi.fn(async () => 1);
    const store = new LedgerStepStore(ledger, "n1");
    await store.once("render", "act", work);
    await store.once("vercel", "act", work);
    await store.once("render", "verify", work);
    await new LedgerStepStore(ledger, "n2").once("render", "act", work);
    ledger.close();
    expect(work).toHaveBeenCalledTimes(4);
  });
});

describe("LedgerIntentStore", () => {
  it("knows nothing about a key it has not seen", () => {
    const ledger = open(fresh());
    const store = new LedgerIntentStore(ledger, "n1");
    expect(store.has("render:x")).toBe(false);
    expect(store.resource("render:x")).toBeNull();
    ledger.close();
  });

  it("remembers an intent and a recorded id across a restart", () => {
    const file = fresh();
    const first = open(file);
    const before = new LedgerIntentStore(first, "n1");
    before.intent("render:x");
    before.intent("render:x");
    before.record("vercel:y", "id-1");
    before.record("vercel:y", "id-2");
    first.close();

    const second = open(file);
    const after = new LedgerIntentStore(second, "n1");
    expect(after.has("render:x")).toBe(true);
    expect(after.resource("render:x")).toBeNull();
    expect(after.has("vercel:y")).toBe(true);
    expect(after.resource("vercel:y")).toBe("id-2");
    expect(second.events("n1").filter((event) => event.kind === "deploy-intent")).toHaveLength(1);
    expect(new LedgerIntentStore(second, "n2").has("render:x")).toBe(false);
    second.close();
  });

  it("ignores ledger events it cannot read", () => {
    const ledger = open(fresh());
    ledger.event("n1", "deploy-intent", "not json");
    ledger.event("n1", "deploy-intent", "5");
    ledger.event("n1", "deploy-resource", JSON.stringify({ key: 3 }));
    expect(new LedgerIntentStore(ledger, "n1").has("anything")).toBe(false);
    ledger.close();
  });
});
