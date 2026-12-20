import { describe, expect, it } from "vitest";
import { MemoryIntentStore, fakeAdapter } from "@moonlighter/deploy";
import type { Adapter, FakeAdapter, FakeResource } from "@moonlighter/deploy";
import { parsePlan } from "./plan.ts";
import { SAMPLE } from "./sample-plan.ts";
import { MemoryStepStore, runDeploy } from "./stages.ts";
import type { DeployResult, ResourceStage, StageContext, StageResource, StepStore } from "./stages.ts";

const plan = parsePlan(SAMPLE);
const ENV = {
  DATABASE_URL: "postgres://app:hunter2-secret@db.example.test/postgres",
  SUPABASE_SERVICE_KEY: "service-key-123456",
};
const EXTRA_SECRET = "token-abcdefgh";
const BACKEND = "https://api.example.test";
const FRONTEND = "https://web.example.test";

interface Rig {
  supabase: FakeAdapter;
  render: FakeAdapter;
  vercel: FakeAdapter;
  intents: MemoryIntentStore;
  logs: string[];
  order: string[];
  repairs: number[];
  redeploys: string[];
}

interface Tweaks {
  unhealthy?: () => boolean;
  noRollback?: boolean;
  failCreate?: string;
}

function newRig(): Rig {
  return {
    supabase: fakeAdapter("supabase"),
    render: fakeAdapter("render", { url: BACKEND }),
    vercel: fakeAdapter("vercel", { url: FRONTEND }),
    intents: new MemoryIntentStore(),
    logs: [],
    order: [],
    repairs: [],
    redeploys: [],
  };
}

function tracked(adapter: FakeAdapter, order: string[], tweaks: Tweaks = {}): Adapter<StageResource> {
  const wrapped: Adapter<StageResource> = {
    ...adapter,
    async create(spec) {
      order.push(adapter.name);
      if (tweaks.failCreate) throw new Error(tweaks.failCreate);
      return adapter.create(spec);
    },
    async health(resource) {
      if (tweaks.unhealthy?.()) return { ok: false, detail: "deploy crashed" };
      return adapter.health(resource as FakeResource);
    },
  };
  if (tweaks.noRollback) delete wrapped.rollback;
  return wrapped;
}

function adaptersOf(rig: Rig, tweaks: Partial<Record<ResourceStage, Tweaks>> = {}): StageContext["adapters"] {
  return {
    supabase: tracked(rig.supabase, rig.order, tweaks.supabase),
    render: tracked(rig.render, rig.order, tweaks.render),
    vercel: tracked(rig.vercel, rig.order, tweaks.vercel),
  };
}

function fakeFetch(status: (url: string) => number, body = "ok"): typeof fetch {
  return (async (input: string | URL | Request) => new Response(body, { status: status(String(input)) })) as unknown as typeof fetch;
}

function context(rig: Rig, over: Partial<StageContext> = {}): StageContext {
  return {
    plan,
    nightId: "night-1",
    adapters: adaptersOf(rig),
    intents: rig.intents,
    steps: new MemoryStepStore(),
    fetch: fakeFetch(() => 200),
    repair: async ({ round }) => {
      rig.repairs.push(round);
      return true;
    },
    redeploy: async (stage) => {
      rig.redeploys.push(stage);
    },
    config: { repairRounds: 2, approveBefore: [], approvalDefault: "proceed", maxConsecutiveFailures: 3 },
    log: (who, message) => {
      rig.logs.push(`${who}: ${message}`);
    },
    env: { ...ENV },
    secrets: [],
    ...over,
  };
}

class TrackingStore implements StepStore {
  calls = 0;

  constructor(
    private readonly inner: StepStore,
    private readonly ran: Map<string, number>,
    private readonly crashAfter = Number.POSITIVE_INFINITY,
  ) {}

  async once<T>(stage: string, step: string, fn: () => Promise<T>): Promise<T> {
    const key = `${stage}/${step}`;
    const value = await this.inner.once(stage, step, async () => {
      this.ran.set(key, (this.ran.get(key) ?? 0) + 1);
      return fn();
    });
    this.calls++;
    if (this.calls === this.crashAfter) throw new Error("crash after step");
    return value;
  }
}

function statuses(result: DeployResult): string[] {
  return result.outcomes.map((outcome) => outcome.status);
}

function outcomeOf(result: DeployResult, stage: string) {
  return result.outcomes.find((outcome) => outcome.stage === stage);
}

describe("runDeploy", () => {
  it("deploys supabase, render, vercel in order and passes the values on", async () => {
    const rig = newRig();
    const result = await runDeploy(context(rig));
    expect(statuses(result)).toEqual(["done", "done", "done", "done"]);
    expect(rig.order).toEqual(["supabase", "render", "vercel"]);
    expect(rig.render.specs[0]?.env).toEqual(ENV);
    expect(rig.vercel.specs[0]?.env).toEqual({ VITE_API_URL: BACKEND });
    expect(result.urls).toEqual({ render: BACKEND, vercel: FRONTEND });
    expect(result.smoke.map((entry) => [entry.manual, entry.ok])).toEqual([
      [false, true],
      [true, false],
    ]);
  });

  it("resumes after a stop at every step boundary without a second resource or a repeated step", async () => {
    const clean = new TrackingStore(new MemoryStepStore(), new Map());
    const cleanResult = await runDeploy(context(newRig(), { steps: clean }));
    const total = clean.calls;
    expect(total).toBeGreaterThan(10);

    for (let boundary = 1; boundary <= total; boundary++) {
      const rig = newRig();
      const inner = new MemoryStepStore();
      const ran = new Map<string, number>();
      await expect(runDeploy(context(rig, { steps: new TrackingStore(inner, ran, boundary) }))).rejects.toThrow("crash after step");
      const result = await runDeploy(context(rig, { steps: new TrackingStore(inner, ran) }));
      expect(statuses(result)).toEqual(statuses(cleanResult));
      expect(result.urls).toEqual(cleanResult.urls);
      for (const adapter of [rig.supabase, rig.render, rig.vercel]) {
        expect(adapter.resources).toHaveLength(1);
        expect(adapter.calls.filter((call) => call === "create")).toHaveLength(1);
      }
      expect([...ran.values()].every((times) => times === 1)).toBe(true);
    }
  });

  it("runs exactly repairRounds repair and redeploy rounds, then needs you", async () => {
    const rig = newRig();
    const ran = new Map<string, number>();
    const body = "x".repeat(600);
    const result = await runDeploy(
      context(rig, {
        steps: new TrackingStore(new MemoryStepStore(), ran),
        fetch: fakeFetch(() => 500, body),
      }),
    );
    expect(rig.repairs).toEqual([1, 2]);
    expect(rig.redeploys).toEqual(["render", "render"]);
    expect(result.repairRounds).toBe(2);
    expect([...ran.keys()].filter((key) => key.startsWith("smoke/repair"))).toEqual(["smoke/repair-1", "smoke/repair-2"]);
    const smoke = outcomeOf(result, "smoke");
    expect(smoke?.status).toBe("needs_you");
    expect(smoke?.detail).toContain("got 500");
    expect(smoke?.detail).toContain("x".repeat(500));
    expect(smoke?.detail).not.toContain("x".repeat(501));
  });

  it("stops the repair loop as soon as a repair fixes the failing test", async () => {
    const rig = newRig();
    let fixed = false;
    const result = await runDeploy(
      context(rig, {
        config: { repairRounds: 3, approveBefore: [], approvalDefault: "proceed", maxConsecutiveFailures: 3 },
        fetch: fakeFetch(() => (fixed ? 200 : 500)),
        repair: async ({ round }) => {
          rig.repairs.push(round);
          fixed = true;
          return true;
        },
      }),
    );
    expect(rig.repairs).toEqual([1]);
    expect(rig.redeploys).toEqual(["render"]);
    expect(result.repairRounds).toBe(1);
    expect(outcomeOf(result, "smoke")?.status).toBe("done");
  });

  it("stops when a repair changes nothing", async () => {
    const rig = newRig();
    const result = await runDeploy(
      context(rig, {
        fetch: fakeFetch(() => 500),
        repair: async ({ round }) => {
          rig.repairs.push(round);
          return false;
        },
      }),
    );
    expect(rig.repairs).toEqual([1]);
    expect(rig.redeploys).toEqual([]);
    expect(outcomeOf(result, "smoke")?.status).toBe("needs_you");
  });

  it("rolls back an unhealthy redeploy when the adapter can", async () => {
    const rig = newRig();
    let broken = false;
    const result = await runDeploy(
      context(rig, {
        adapters: adaptersOf(rig, { render: { unhealthy: () => broken } }),
        fetch: fakeFetch(() => 500),
        redeploy: async (stage) => {
          rig.redeploys.push(stage);
          broken = true;
        },
      }),
    );
    expect(outcomeOf(result, "render")?.status).toBe("rolled_back");
    expect(outcomeOf(result, "render")?.detail).toContain("previous deploy keeps serving");
    expect(rig.render.rollbacks).toHaveLength(1);
    expect(outcomeOf(result, "smoke")?.status).toBe("needs_you");
  });

  it("needs you when the redeploy is unhealthy and the adapter cannot roll back", async () => {
    const rig = newRig();
    let broken = false;
    const result = await runDeploy(
      context(rig, {
        adapters: adaptersOf(rig, { render: { unhealthy: () => broken, noRollback: true } }),
        fetch: fakeFetch(() => 500),
        redeploy: async () => {
          broken = true;
        },
      }),
    );
    expect(outcomeOf(result, "render")?.status).toBe("needs_you");
    expect(rig.render.rollbacks).toHaveLength(0);
  });

  describe("approval", () => {
    function gated(rig: Rig, answer: "approve" | "reject" | "timeout", approvalDefault: "proceed" | "stop", asked: string[]): StageContext {
      return context(rig, {
        config: { repairRounds: 2, approveBefore: ["render"], approvalDefault, maxConsecutiveFailures: 3 },
        approve: async (stage) => {
          asked.push(stage);
          return answer;
        },
      });
    }

    it("proceeds on approve", async () => {
      const asked: string[] = [];
      const result = await runDeploy(gated(newRig(), "approve", "stop", asked));
      expect(asked).toEqual(["render"]);
      expect(statuses(result)).toEqual(["done", "done", "done", "done"]);
    });

    it("needs you on reject and skips what follows", async () => {
      const rig = newRig();
      const result = await runDeploy(gated(rig, "reject", "proceed", []));
      expect(statuses(result)).toEqual(["done", "needs_you", "skipped", "skipped"]);
      expect(outcomeOf(result, "render")?.detail).toContain("rejected");
      expect(rig.render.calls).toEqual([]);
    });

    it("proceeds on timeout when the default is proceed", async () => {
      const result = await runDeploy(gated(newRig(), "timeout", "proceed", []));
      expect(outcomeOf(result, "render")?.status).toBe("done");
    });

    it("needs you on timeout when the default is stop", async () => {
      const result = await runDeploy(gated(newRig(), "timeout", "stop", []));
      expect(outcomeOf(result, "render")?.status).toBe("needs_you");
    });

    it("never asks when no stage is gated", async () => {
      const asked: string[] = [];
      const rig = newRig();
      const result = await runDeploy(
        context(rig, {
          approve: async (stage) => {
            asked.push(stage);
            return "reject";
          },
        }),
      );
      expect(asked).toEqual([]);
      expect(statuses(result)).toEqual(["done", "done", "done", "done"]);
    });
  });

  it("skips every later stage when the first one fails", async () => {
    const rig = newRig();
    const result = await runDeploy(context(rig, { adapters: adaptersOf(rig, { supabase: { failCreate: "no quota" } }) }));
    expect(statuses(result)).toEqual(["needs_you", "skipped", "skipped", "skipped"]);
    expect(outcomeOf(result, "render")?.detail).toContain("supabase did not finish");
    expect(rig.render.calls).toEqual([]);
    expect(result.smoke.every((entry) => !entry.ok)).toBe(true);
  });

  it("stops after the allowed number of failures in a row", async () => {
    const rig = newRig();
    const three = await runDeploy(context(rig, { adapters: adaptersOf(rig, { supabase: { failCreate: "no quota" } }) }));
    expect(statuses(three)).toEqual(["needs_you", "skipped", "skipped", "skipped"]);
    expect(outcomeOf(three, "smoke")?.detail).toContain("stopped after 3 failures in a row");

    const other = newRig();
    const one = await runDeploy(
      context(other, {
        adapters: adaptersOf(other, { supabase: { failCreate: "no quota" } }),
        config: { repairRounds: 2, approveBefore: [], approvalDefault: "proceed", maxConsecutiveFailures: 1 },
      }),
    );
    expect(outcomeOf(one, "render")?.detail).toContain("stopped after 1 failures in a row");
  });

  it("never lets a secret reach an outcome or a log line", async () => {
    const failing = newRig();
    const failed = await runDeploy(
      context(failing, {
        adapters: adaptersOf(failing, { supabase: { failCreate: `rejected key ${ENV.SUPABASE_SERVICE_KEY} and ${EXTRA_SECRET}` } }),
        secrets: [EXTRA_SECRET],
      }),
    );
    const leaky = newRig();
    const smoked = await runDeploy(
      context(leaky, {
        secrets: [EXTRA_SECRET],
        fetch: fakeFetch(() => 500, `echo ${ENV.DATABASE_URL} ${EXTRA_SECRET}`),
      }),
    );
    const text = [JSON.stringify(failed), JSON.stringify(smoked), ...failing.logs, ...leaky.logs].join("\n");
    for (const secret of [...Object.values(ENV), EXTRA_SECRET]) expect(text).not.toContain(secret);
    expect(JSON.stringify(failed)).toContain("[redacted]");
    expect(JSON.stringify(smoked)).toContain("[redacted]");
  });
});
