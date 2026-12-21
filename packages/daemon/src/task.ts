import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
} from "@future-agi/omega-core";
import {
  freshWorktree,
  git,
  killOrphan,
  resetWorktree,
  run,
  runTirion,
  snapshot,
  sonarGate,
  untrustedEnv,
  verify,
  type Config,
  type GateResult,
  type Outcome,
  type Task,
  type Verdict,
} from "@moonlighter/agents";
import type { Policy } from "@moonlighter/policy";
import type { Ledger, Night } from "./ledger.ts";
import type { Log } from "./log.ts";

export const STEPS = ["plan", "worktree", "tirion", "verify", "commit", "gate", "record"] as const;
type Step = (typeof STEPS)[number];

const AGENT: Record<Step, string> = {
  plan: "planner", worktree: "worker", tirion: "worker", verify: "verifier",
  commit: "verifier", gate: "verifier", record: "reporter",
};

interface Plan { base: string; branch: string }
interface Work { ok: boolean; summary: string; tree: string }
type Commit = { sha: string } | null;

export interface Context {
  config: Config;
  policy: Policy;
  ledger: Ledger;
  log: Log;
  night: Night;
  task: Task;
  /** Aborted by the night loop when this task ran past its wall-clock limit: it stops at the next step or wait. */
  signal?: AbortSignal;
  /** Filled in when the task stops itself, so `runTask` can tell why. Created by `runTask` when absent. */
  halt?: Halt;
}

export interface Halt {
  /** Set when the task spent more than its `capTokens`. */
  overBudget?: string;
}

/** What `runTask` returns: the recorded outcome, or "parked" when the task was stopped for running too long and left unrecorded. */
export type TaskResult = Outcome | { status: "parked"; reason: string };

/** Throws when this task must stop: it was parked, or it spent more than its cap. */
function stopIfHalted(ctx: Context, halt: Halt): void {
  const { ledger, night, task, signal } = ctx;
  if (signal?.aborted) throw new Error(`${task.id} was parked: it ran past its wall-clock limit`);
  if (task.capTokens === undefined) return;
  const spent = ledger.spent(night.id, task.id).tokens;
  if (spent <= task.capTokens) return;
  halt.overBudget = `over budget: used ${spent} tokens, more than the cap of ${task.capTokens} (twice the estimate of ${task.estimatedTokens})`;
  throw new Error(halt.overBudget);
}

/** A task waits for a used-up quota to reset at most this many times. */
const MAX_QUOTA_WAITS = 3;

export function steps(ctx: Context): Record<Step, () => Promise<unknown>> {
  const { config, ledger, log, night, task } = ctx;
  const halt = ctx.halt ?? {};
  const worktree = join(config.stateDir, "work", night.id, task.id);
  const pidFile = `${worktree}.pid`;
  /** A wait that ends early when the task is parked; the next `stopIfHalted` then ends the task. */
  const wait = async (ms: number): Promise<void> => {
    try {
      await sleep(ms, undefined, { signal: ctx.signal });
    } catch (error) {
      if (!ctx.signal?.aborted) throw error;
    }
  };
  const get = <T>(step: Step): T => {
    const value = ledger.step<T>(night.id, task.id, step);
    if (value === undefined) throw new Error(`step "${step}" has no recorded result`);
    return value;
  };

  const work = async (prompt: string): Promise<Work> => {
    let result;
    let waits = 0;
    let quotaWaits = 0;
    for (;;) {
      stopIfHalted(ctx, halt);
      result = await runTirion(config, { worktree, prompt, pidFile, resultFile: `${worktree}.result.json` });
      ledger.addSpend(night.id, task.id, result.tokens, result.tokensEstimated);
      stopIfHalted(ctx, halt);
      if (!result.transient) break;
      const quotaSeconds = result.quotaWaitSeconds;
      if (quotaSeconds !== undefined && quotaWaits < MAX_QUOTA_WAITS) {
        // A used-up quota is not the task's fault and does not use up a retry: wait for the reset, then go on.
        quotaWaits++;
        const note = `${task.id}: Tirion's quota is used up; waiting ${Math.round(quotaSeconds / 60)} min for it to reset`;
        log("worker", note);
        ledger.event(night.id, "provider-wait", note);
        await wait(quotaSeconds * 1000);
        continue;
      }
      if (waits >= config.providerRetries) break;
      // A provider outage says nothing about the task. Wait it out instead of giving up on the night's work.
      const seconds = config.providerBackoffSeconds * (waits + 1);
      const note = `${task.id}: Tirion's provider failed (${result.summary.replace(/\s+/g, " ").slice(-160)}); waiting ${seconds}s, try ${waits + 2} of ${config.providerRetries + 1}`;
      log("worker", note);
      ledger.event(night.id, "provider-wait", note);
      await wait(seconds * 1000);
      waits++;
    }
    const { tree } = await snapshot(worktree, get<Plan>("plan").base);
    return { ok: result.ok, summary: result.summary, tree };
  };

  const check = async (attempt: Work): Promise<Verdict> => {
    if (!attempt.ok) return { status: "failed", reason: `Tirion did not complete:\n${attempt.summary}` };
    // Start from exactly what the worker produced, even if a killed test run left files behind.
    await git(worktree, "read-tree", "--reset", "-u", attempt.tree);
    await git(worktree, "clean", "-fd");
    return verify(config, ctx.policy, worktree, get<Plan>("plan").base, pidFile, task.checks ?? []);
  };

  return {
    plan: async (): Promise<Plan> => {
      if (task.stackOn) {
        const previous = ledger.step<Outcome>(night.id, task.stackOn, "record");
        if (previous?.status !== "done") {
          throw new Error(`${task.id} is stacked on ${task.stackOn}, which has no done outcome`);
        }
        return { base: previous.sha, branch: `moonlighter/${night.id}/build` };
      }
      return {
        base: (await git(config.repo, "rev-parse", `${config.baseBranch}^{commit}`)).trim(),
        branch: `moonlighter/${night.id}/${task.id}`,
      };
    },

    worktree: async () => {
      killOrphan(pidFile);
      mkdirSync(dirname(worktree), { recursive: true });
      await freshWorktree(config.repo, worktree, get<Plan>("plan").base);
      if (config.setupCommand) {
        const setup = await run(config.setupCommand, [], {
          cwd: worktree, env: untrustedEnv(), shell: true, pidFile,
          timeoutMs: config.taskTimeoutMinutes * 60_000,
        });
        if (setup.code !== 0) throw new Error(`setup_command failed:\n${(setup.stdout + setup.stderr).slice(-2000)}`);
      }
      return { dir: worktree };
    },

    tirion: async () => {
      killOrphan(pidFile);
      await resetWorktree(worktree, get<Plan>("plan").base);
      return work(task.prompt);
    },

    verify: async (): Promise<Verdict> => {
      killOrphan(pidFile);
      const first = get<Work>("tirion");
      const verdict = await check(first);
      if (verdict.status !== "failed") return verdict;
      // If Tirion itself produced nothing, asking it to "fix its attempt" would only repeat the outage.
      if (!first.ok) return verdict;
      // Tirion finished normally and changed nothing: it decided there was nothing to do. Asking again
      // would only cost tokens, so report its own explanation to a human instead.
      if (verdict.noChanges) {
        return { status: "failed", reason: `Tirion made no changes. It said: ${first.summary.replace(/\s+/g, " ").slice(0, 600)}` };
      }
      if (ledger.spent(night.id).tokens >= ledger.budget(night.id)) return verdict;

      ledger.event(night.id, "retry", `${task.id}: ${verdict.reason.replace(/\s+/g, " ").slice(0, 300)}`);
      // Recorded as its own sub-step, so a kill after the retry's Tirion run does not pay for it twice.
      const retry = await ledger.once(night.id, task.id, "retry", () =>
        work(`${task.prompt}\n\nA previous attempt is in the working tree and did not pass verification. Fix it.\n${verdict.reason}`),
      );
      return check(retry);
    },

    commit: async (): Promise<Commit> => {
      const verdict = get<Verdict>("verify");
      if (verdict.status !== "pass") return null;
      const message = `${task.title}\n\nMoonlighter-Night: ${night.id}\nMoonlighter-Task: ${task.id}`;
      const sha = (await git(config.repo, "commit-tree", verdict.tree, "-p", get<Plan>("plan").base, "-m", message)).trim();
      await git(config.repo, "update-ref", `refs/heads/${get<Plan>("plan").branch}`, sha);
      return { sha };
    },

    gate: async (): Promise<GateResult> => {
      const commit = get<Commit>("commit");
      if (!commit) return { status: "not_run", reason: "no commit was made" };
      return sonarGate(config, { title: task.title, branch: get<Plan>("plan").branch, sha: commit.sha });
    },

    record: async (): Promise<Outcome> => {
      const verdict = get<Verdict>("verify");
      const commit = get<Commit>("commit");
      await removeWorktree(config, worktree);
      if (verdict.status === "pass" && commit) {
        return { status: "done", branch: get<Plan>("plan").branch, sha: commit.sha, files: verdict.files, gate: get<GateResult>("gate") };
      }
      if (verdict.status === "failed") return { status: "needs_you", reason: verdict.reason };
      if (verdict.status === "pass") throw new Error("verification passed but no commit was recorded");
      if (verdict.status === "needs_you") {
        return { status: "needs_you", reason: verdict.violations.map((v) => `${v.rule}: ${v.detail}`).join("\n") };
      }
      return { status: verdict.status, violations: verdict.violations };
    },
  };
}

async function removeWorktree(config: Config, dir: string): Promise<void> {
  if (!existsSync(dir)) return;
  try {
    await git(config.repo, "worktree", "remove", "--force", dir);
  } catch {
    // Windows can hold files open briefly. Leftovers are harmless and pruned later.
  }
  rmSync(`${dir}.result.json`, { force: true });
}

/** Runs one task as an Omega workflow, resuming from its checkpoint if a previous process died. */
export async function runTask(given: Context): Promise<TaskResult> {
  const halt: Halt = given.halt ?? {};
  const ctx: Context = { ...given, halt };
  const { config, ledger, log, night, task } = ctx;
  const actions = steps(ctx);

  const tools = new ToolRegistry();
  for (const [index, name] of STEPS.entries()) {
    tools.register(
      tool({
        name,
        description: `Moonlighter step: ${name}`,
        inputSchema: {},
        execute: async () => {
          stopIfHalted(ctx, halt);
          log(AGENT[name], `${task.id}: step ${index + 1} of ${STEPS.length}, ${name}`);
          return (await ledger.once(night.id, task.id, name, actions[name])) as any;
        },
      }),
    );
  }

  const workflow = defineWorkflow({
    id: "moonlighter-task",
    name: "Moonlighter task",
    steps: [
      inputStep(),
      ...STEPS.map((name) => toolStep(name, name, { arguments: {} })),
      outputStep("final", { inputFrom: "nodes.record.content" }),
    ],
  }).workflow;

  const checkpointFile = join(config.stateDir, "checkpoints", night.id, `${task.id}.json`);
  mkdirSync(dirname(checkpointFile), { recursive: true });
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools, providers: new ProviderRegistry() }),
    agents: [],
    onEvent: (event) => {
      if (event.kind !== "workflow.checkpointed") return;
      writeFileSync(`${checkpointFile}.tmp`, JSON.stringify(event.checkpoint));
      renameSync(`${checkpointFile}.tmp`, checkpointFile);
    },
  });

  const done = ledger.completedSteps(night.id, task.id).filter((s) => (STEPS as readonly string[]).includes(s));
  if (done.length > 0) {
    const message = `${task.id}: resumed at step ${Math.min(done.length + 1, STEPS.length)} of ${STEPS.length}; skipping ${done.join(", ")}`;
    log("daemon", message);
    ledger.event(night.id, "resume", message);
  }

  let result;
  if (existsSync(checkpointFile)) {
    const checkpoint = JSON.parse(readFileSync(checkpointFile, "utf8")) as AgentWorkflowCheckpoint;
    result = await runner.resume(workflow, { input: { task: task.id } }, { checkpoint });
  } else {
    result = await runner.run(workflow, { input: { task: task.id } });
  }

  const recorded = ledger.step<Outcome>(night.id, task.id, "record");
  if (recorded) return recorded;

  if (halt.overBudget) {
    const reason = halt.overBudget;
    log("daemon", `${task.id}: ${reason}`);
    ledger.event(night.id, "over-budget", `${task.id}: ${reason}`);
    await removeWorktree(config, join(config.stateDir, "work", night.id, task.id));
    return ledger.once(night.id, task.id, "record", async (): Promise<Outcome> => ({ status: "needs_you", reason }));
  }
  if (ctx.signal?.aborted) return { status: "parked", reason: "it ran past its wall-clock limit" };

  // A step threw (git, gh, a missing binary). Close the task out instead of retrying it all night.
  const reason = `Stopped by an error: ${JSON.stringify((result.output as any)?.error ?? result.status)}`;
  log("daemon", `${task.id}: ${reason}`);
  ledger.event(night.id, "error", `${task.id}: ${reason}`);
  return ledger.once(night.id, task.id, "record", async (): Promise<Outcome> => ({ status: "needs_you", reason }));
}
