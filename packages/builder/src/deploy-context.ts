import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { git, type Config } from "@moonlighter/agents";
import { takeInbox, type Ledger } from "@moonlighter/daemon";
import {
  ensure,
  loadVault,
  renderAdapter,
  resourceName,
  supabaseAdapter,
  vercelAdapter,
  type Adapter,
  type DeploySpec,
} from "@moonlighter/deploy";
import { LedgerIntentStore, LedgerStepStore } from "./ledger-stores.ts";
import type { BuildPlan } from "./plan.ts";
import type { ResourceStage, StageContext, StageResource } from "./stages.ts";

/** Names the deploy cannot start without. The values are never printed. */
export const REQUIRED_VAULT_NAMES = [
  "SUPABASE_ACCESS_TOKEN",
  "SUPABASE_ORG_ID",
  "RENDER_API_KEY",
  "RENDER_OWNER_ID",
  "VERCEL_TOKEN",
] as const;

const DEFAULT_API_VARIABLE = "VITE_API_URL";
const MIGRATIONS_DIR = "supabase/migrations";

export type VaultCheck = { ok: true; vault: Record<string, string> } | { ok: false; message: string; missing: string[] };

/** Reads the vault and says exactly which required names are missing. Never reports a value. */
export function checkVault(file: string): VaultCheck {
  const all = [...REQUIRED_VAULT_NAMES];
  if (!existsSync(file)) {
    return {
      ok: false,
      missing: all,
      message: `Deploy not started: the vault file ${file} does not exist. Missing names: ${all.join(", ")}.`,
    };
  }
  let vault: Record<string, string>;
  try {
    vault = loadVault(file);
  } catch (error) {
    return { ok: false, missing: all, message: `Deploy not started: ${error instanceof Error ? error.message : String(error)}.` };
  }
  const missing = all.filter((name) => vault[name] === undefined);
  if (missing.length > 0) {
    return { ok: false, missing, message: `Deploy not started: the vault file ${file} is missing these names: ${missing.join(", ")}.` };
  }
  return { ok: true, vault };
}

/** Environment variable names the plan declares, per deploy stage. */
export function declaredEnv(plan: BuildPlan): Record<"supabase" | "render" | "vercel", string[]> {
  return { supabase: [], render: plan.env.backend ?? [], vercel: plan.env.frontend ?? [] };
}

function apiVariable(plan: BuildPlan): string {
  const found = (plan.env.frontend ?? []).find((name) => {
    const upper = name.toUpperCase();
    return upper.includes("API_URL") || upper.includes("BACKEND");
  });
  return found ?? DEFAULT_API_VARIABLE;
}

function serviceFolder(plan: BuildPlan, name: string): string | undefined {
  const cwd = plan.run?.services.find((service) => service.name === name)?.cwd;
  return cwd === undefined || cwd === "." ? undefined : cwd;
}

async function originUrl(repo: string): Promise<string | undefined> {
  try {
    const url = (await git(repo, "remote", "get-url", "origin")).trim();
    return url === "" ? undefined : url;
  } catch {
    return undefined;
  }
}

async function readMigrations(repo: string, commit: string): Promise<{ file: string; sql: string }[]> {
  let listing: string;
  try {
    listing = await git(repo, "ls-tree", "-r", "--name-only", commit, "--", MIGRATIONS_DIR);
  } catch {
    return [];
  }
  const names = listing.split("\n").filter((name) => name.endsWith(".sql"));
  names.sort((a, b) => a.localeCompare(b));
  const migrations: { file: string; sql: string }[] = [];
  for (const name of names) migrations.push({ file: name, sql: await git(repo, "show", `${commit}:${name}`) });
  return migrations;
}

/** Wraps an adapter so every call also carries the repository, branch and folders of the newest build commit. */
function withExtras<R>(adapter: Adapter<R>, extras: () => Promise<Partial<DeploySpec>>): Adapter<R> {
  const enrich = async (spec: DeploySpec): Promise<DeploySpec> => ({ ...(await extras()), ...spec });
  const wrapped: Adapter<R> = {
    name: adapter.name,
    find: async (spec) => adapter.find(await enrich(spec)),
    create: async (spec) => adapter.create(await enrich(spec)),
    update: async (spec, resource) => adapter.update(await enrich(spec), resource),
    health: (resource) => adapter.health(resource),
  };
  const { destroy, rollback } = adapter;
  if (destroy) wrapped.destroy = (resource) => destroy.call(adapter, resource);
  if (rollback) wrapped.rollback = (resource) => rollback.call(adapter, resource);
  return wrapped;
}

export interface DeployWiring {
  config: Config;
  plan: BuildPlan;
  nightId: string;
  branch: string;
  vault: Record<string, string>;
  ledger: Ledger;
  fetch: typeof fetch;
  approvalPollMs: number;
  log: (who: string, message: string) => void;
  /** Runs the repair task; the worktree is the caller's. */
  repair: (input: { stage: string; logs: string; round: number }) => Promise<boolean>;
}

interface Approval {
  stage: string;
  decision: "approve" | "reject";
}

function approver(wiring: DeployWiring): (stage: string) => Promise<"approve" | "reject" | "timeout"> {
  const waiting: Approval[] = [];
  return async (stage) => {
    const waitMs = wiring.config.build.approvalWaitMinutes * 60_000;
    const deadline = Date.now() + waitMs;
    wiring.log("deploy", `waiting for your approval of ${stage}`);
    wiring.ledger.event(wiring.nightId, "approval-request", stage);
    for (;;) {
      for (const message of takeInbox(wiring.config.stateDir, ["approval"])) {
        waiting.push({ stage: message.stage, decision: message.decision });
      }
      const index = waiting.findIndex((item) => item.stage === stage);
      const answer = index < 0 ? undefined : waiting.splice(index, 1)[0];
      if (answer) {
        wiring.ledger.event(wiring.nightId, "approval-done", `${stage} ${answer.decision}`);
        return answer.decision;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        wiring.ledger.event(wiring.nightId, "approval-done", `${stage} timeout`);
        return "timeout";
      }
      await sleep(Math.min(wiring.approvalPollMs, left));
    }
  };
}

/** The `StageContext` for `runDeploy`: real adapters from the vault, ledger-backed stores, inbox approvals. */
export function buildStageContext(wiring: DeployWiring): StageContext {
  const { config, plan, vault, ledger, nightId } = wiring;
  const env: Record<string, string> = {};
  for (const name of plan.env.backend ?? []) {
    const value = vault[name];
    if (value !== undefined) env[name] = value;
  }
  const secrets = Object.values(vault);
  const log = (line: string): void => wiring.log("deploy", line);

  const extras = async (stage: ResourceStage): Promise<Partial<DeploySpec>> => {
    const tip = (await git(config.repo, "rev-parse", `${wiring.branch}^{commit}`)).trim();
    if (stage === "supabase") return { migrations: await readMigrations(config.repo, tip) };
    const folder = serviceFolder(plan, stage === "render" ? "backend" : "frontend");
    const repo = await originUrl(config.repo);
    const startCommand = plan.run?.services.find((service) => service.name === "backend")?.command;
    return {
      branch: wiring.branch,
      ...(repo === undefined ? {} : { repo }),
      ...(folder === undefined ? {} : { rootDir: folder }),
      ...(stage === "render" && startCommand !== undefined ? { startCommand: startCommand.split("{PORT}").join("$PORT") } : {}),
    };
  };

  const supabase = supabaseAdapter({
    fetch: wiring.fetch,
    token: vault.SUPABASE_ACCESS_TOKEN ?? "",
    organizationId: vault.SUPABASE_ORG_ID ?? "",
    onSecret: (name, value) => {
      env[name] = value;
    },
    log,
  });
  const render = renderAdapter({ fetch: wiring.fetch, token: vault.RENDER_API_KEY ?? "", ownerId: vault.RENDER_OWNER_ID ?? "", log });
  const team = vault.VERCEL_TEAM_ID;
  const vercel = vercelAdapter({ fetch: wiring.fetch, token: vault.VERCEL_TOKEN ?? "", ...(team === undefined ? {} : { teamId: team }), log });
  const adapters = {
    supabase: withExtras<StageResource>(supabase, () => extras("supabase")),
    render: withExtras<StageResource>(render, () => extras("render")),
    vercel: withExtras<StageResource>(vercel, () => extras("vercel")),
  };
  const intents = new LedgerIntentStore(ledger, nightId);

  const redeploy = async (stage: "render" | "vercel"): Promise<void> => {
    const name = resourceName(plan.name, nightId);
    const specEnv: Record<string, string> = {};
    if (stage === "render") {
      Object.assign(specEnv, env);
    } else {
      const backend = await adapters.render.find({ name, env: {} });
      specEnv[apiVariable(plan)] = backend?.url ?? "";
    }
    await ensure(adapters[stage], { name, env: specEnv }, intents);
  };

  return {
    plan,
    nightId,
    adapters,
    intents,
    steps: new LedgerStepStore(ledger, nightId),
    fetch: wiring.fetch,
    repair: wiring.repair,
    redeploy,
    approve: approver(wiring),
    config: {
      repairRounds: config.build.repairRounds,
      approveBefore: config.build.approveBefore,
      approvalDefault: config.build.approvalDefault,
      maxConsecutiveFailures: config.build.maxConsecutiveFailures,
    },
    log: wiring.log,
    env,
    secrets,
  };
}
