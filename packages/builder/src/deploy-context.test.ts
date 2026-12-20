import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Config } from "@moonlighter/agents";
import { Ledger, postApproval } from "@moonlighter/daemon";
import { buildStageContext, checkVault, declaredEnv, REQUIRED_VAULT_NAMES } from "./deploy-context.ts";
import { parsePlan } from "./plan.ts";
import { SAMPLE } from "./sample-plan.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-deploy-ctx-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

let count = 0;
function path(name: string): string {
  count += 1;
  return join(root, `${count}-${name}`);
}

function vaultFile(content: string): string {
  const file = path("vault.json");
  writeFileSync(file, content);
  return file;
}

const full = Object.fromEntries(REQUIRED_VAULT_NAMES.map((name) => [name, `value-of-${name}-1234`]));

describe("checkVault", () => {
  it("accepts a vault that has every required name", () => {
    const result = checkVault(vaultFile(JSON.stringify(full)));
    expect(result.ok).toBe(true);
  });

  it("names every required name when the file does not exist", () => {
    const result = checkVault(path("none.json"));
    expect(result).toMatchObject({ ok: false, missing: [...REQUIRED_VAULT_NAMES] });
  });

  it("names only the missing names and never a value", () => {
    const rest = { ...full };
    delete rest.RENDER_API_KEY;
    const result = checkVault(vaultFile(JSON.stringify(rest)));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.missing).toEqual(["RENDER_API_KEY"]);
    expect(result.message).toContain("RENDER_API_KEY");
    for (const value of Object.values(rest)) expect(result.message).not.toContain(value);
  });

  it("reports a vault that is not valid JSON without echoing it", () => {
    const result = checkVault(vaultFile("{ secret-text"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).not.toContain("secret-text");
  });
});

describe("declaredEnv", () => {
  it("lists the names the plan declares per stage", () => {
    expect(declaredEnv(parsePlan(SAMPLE))).toEqual({
      supabase: [],
      render: ["SUPABASE_URL", "JWT_SECRET"],
      vercel: ["VITE_API_URL"],
    });
  });
});

describe("buildStageContext", () => {
  function context(approvalWaitMinutes: number) {
    const stateDir = path("state");
    const config = {
      repo: path("repo"),
      stateDir,
      build: { repairRounds: 2, approveBefore: ["render"], approvalDefault: "stop", approvalWaitMinutes, maxConsecutiveFailures: 3 },
    } as unknown as Config;
    const ledger = new Ledger(path("ledger.db"));
    const ctx = buildStageContext({
      config,
      plan: parsePlan(SAMPLE),
      nightId: "n1",
      branch: "moonlighter/n1/build",
      vault: { ...full, JWT_SECRET: "jwt-value-12345" },
      ledger,
      fetch: async () => new Response("{}"),
      approvalPollMs: 5,
      log: () => undefined,
      repair: async () => false,
    });
    return { ctx, stateDir, ledger };
  }

  it("builds the three adapters, passes config values on, and seeds env from the vault", () => {
    const { ctx, ledger } = context(0);
    expect(Object.entries(ctx.adapters).map(([key, adapter]) => [key, adapter.name])).toEqual([
      ["supabase", "supabase"],
      ["render", "render"],
      ["vercel", "vercel"],
    ]);
    expect(ctx.config).toEqual({ repairRounds: 2, approveBefore: ["render"], approvalDefault: "stop", maxConsecutiveFailures: 3 });
    expect(ctx.env).toEqual({ JWT_SECRET: "jwt-value-12345" });
    expect(ctx.secrets).toContain("jwt-value-12345");
    ledger.close();
  });

  it("reads an approval for the stage from the inbox", async () => {
    const { ctx, stateDir, ledger } = context(1);
    postApproval(stateDir, "vercel", "reject", "2026-01-01T00:00:00.000Z");
    postApproval(stateDir, "render", "approve", "2026-01-01T00:00:01.000Z");
    expect(await ctx.approve?.("render")).toBe("approve");
    expect(await ctx.approve?.("vercel")).toBe("reject");
    ledger.close();
  });

  it("times out when nobody answers", async () => {
    const { ctx, ledger } = context(0);
    expect(await ctx.approve?.("render")).toBe("timeout");
    ledger.close();
  });

  it("keeps deploy steps in the ledger", async () => {
    const { ctx, ledger } = context(0);
    let runs = 0;
    const work = async (): Promise<number> => ++runs;
    expect(await ctx.steps.once("render", "act", work)).toBe(1);
    expect(await ctx.steps.once("render", "act", work)).toBe(1);
    ctx.intents.record("render:x", "id-9");
    expect(ctx.intents.resource("render:x")).toBe("id-9");
    ledger.close();
  });
});
