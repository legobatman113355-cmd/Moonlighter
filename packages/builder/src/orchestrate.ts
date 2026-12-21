import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { freshWorktree, git, milestoneWallClockMinutes, run, untrustedEnv, type Config, type Outcome } from "@moonlighter/agents";
import { Ledger, ledgerPath, reportDir, runNight, type NightOptions, type NightStatus } from "@moonlighter/daemon";
import { redact } from "@moonlighter/deploy";
import { buildStageContext, checkVault, declaredEnv } from "./deploy-context.ts";
import { runIntegration, type IntegrationResult, type IntegrationSpec } from "./integrate.ts";
import { lintPlan, type LintIssue } from "./lint.ts";
import { changeLines, liveReplanner, readReplans, rebuildState } from "./live-replan.ts";
import { milestoneTaskId, milestoneTasks } from "./milestones.ts";
import { orderMilestones, parsePlan, type BuildPlan, type Milestone } from "./plan.ts";
import { preflightLines } from "./preflight.ts";
import { renderBuildReport, type BuildReportInput, type GuardrailHit, type MilestoneReport, type ReportEvent } from "./report.ts";
import { buildBranchName, repairOnBuildBranch, type RepairInput } from "./repair.ts";
import { runDeploy, type DeployResult } from "./stages.ts";

/** Every outside effect of a build, replaceable in tests. */
export interface BuildDeps {
  runNight: typeof runNight;
  integrate: typeof runIntegration;
  /** null means: do not deploy. */
  deploy: typeof runDeploy | null;
  repair: (input: { stage: string; service?: string; output: string; worktree: string; round: number }) => Promise<boolean>;
  now: () => Date;
}

export interface BuildOptions {
  planFile: string;
  deploy: boolean;
  pullThePlugMinutes?: number;
  /** Start even when sleep protection cannot be confirmed. */
  allowSleep?: boolean;
  /** How often to look for an approval message while a deploy stage waits. Default 5 seconds. */
  approvalPollMs?: number;
  /** How often to look for a resume while a plan change has paused the night. Default 5 seconds. */
  pausePollMs?: number;
}

export interface BuildOutcome {
  /** 0 everything planned succeeded, 1 something needs you, 2 the night was stopped, 3 a tripwire hit. */
  code: number;
  reportFile: string | null;
  summary: string;
}

const FALLBACK_NAME = "Moonlighter";
const FALLBACK_EMAIL = "moonlighter@localhost";
const DEFAULT_APPROVAL_POLL_MS = 5000;
const HIDDEN_EVENTS = ["step.start", "night.start", "goals", "instruction", "replan", "replan-state", "requeue"];
const SHORT_SHA = 10;

export function defaultDeps(config: Config): BuildDeps {
  return {
    runNight,
    integrate: runIntegration,
    deploy: runDeploy,
    repair: (input: RepairInput) => repairOnBuildBranch(config, input),
    now: () => new Date(),
  };
}

function describeIssue(issue: LintIssue): string {
  const where = issue.milestone === undefined ? "" : ` ${issue.milestone}`;
  return `${issue.severity} ${issue.rule}${where}: ${issue.message}`;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.trim() ?? "";
}

function stop(code: number, summary: string): BuildOutcome {
  return { code, reportFile: null, summary };
}

async function initRepository(config: Config): Promise<void> {
  const name = process.env.GIT_COMMITTER_NAME ?? process.env.GIT_AUTHOR_NAME ?? FALLBACK_NAME;
  const email = process.env.GIT_COMMITTER_EMAIL ?? process.env.GIT_AUTHOR_EMAIL ?? FALLBACK_EMAIL;
  await git(config.repo, "init", "-b", config.baseBranch);
  // Task commits are made with `git commit-tree`, which needs an identity in the repository.
  for (const [key, value] of [["user.name", name], ["user.email", email]] as const) {
    const known = await run("git", ["config", "--get", key], { cwd: config.repo });
    if (known.code !== 0 || known.stdout.trim() === "") await git(config.repo, "config", key, value);
  }
  await git(
    config.repo,
    "-c", `user.name=${name}`,
    "-c", `user.email=${email}`,
    "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-m", "Initial commit",
  );
}

/** Makes sure the project folder is a git repository. Returns a message when it cannot be one. */
async function prepareRepository(config: Config): Promise<string | null> {
  const repo = config.repo;
  if (!existsSync(repo)) {
    mkdirSync(repo, { recursive: true });
    await initRepository(config);
    return null;
  }
  if (!statSync(repo).isDirectory()) return `The project path ${repo} is not a folder.`;
  if (readdirSync(repo).length === 0) {
    await initRepository(config);
    return null;
  }
  if (existsSync(join(repo, ".git"))) return null;
  return `The project folder ${repo} has files in it but is not a git repository. Moonlighter does not touch it. Use an empty folder or run git init yourself.`;
}

function violationsText(violations: { rule: string; detail: string }[]): string {
  return violations.map((violation) => `${violation.rule}: ${violation.detail}`).join("; ");
}

interface NightRecord {
  nightId: string;
  startedAt: string;
  milestones: MilestoneReport[];
  events: ReportEvent[];
  guardrails: GuardrailHit[];
  tokens: { used: number; budget: number };
  /** The commit of the last milestone, when every milestone is done. */
  lastSha: string | null;
  /** What the phone changed during the night, one line each, for the report. */
  changes: string[];
  /** The repair rounds after any change from the phone. */
  repairRounds: number;
}

function milestoneReport(milestone: Milestone, outcome: Outcome | undefined, tokens: number, retries: number): MilestoneReport {
  const base = { id: milestone.id, title: milestone.title, dependsOn: milestone.dependsOn, tokens, retries };
  const lines = (ok: boolean): { line: string; ok: boolean }[] => milestone.acceptance.map((line) => ({ line, ok }));
  if (outcome === undefined) {
    return { ...base, status: "skipped", acceptance: lines(false), reason: "the night ended before it started" };
  }
  if (outcome.status === "done") {
    return { ...base, status: "done", branch: outcome.branch, commit: outcome.sha.slice(0, SHORT_SHA), acceptance: lines(true) };
  }
  if (outcome.status === "needs_you") {
    const skipped = outcome.reason.startsWith("skipped:");
    return { ...base, status: skipped ? "skipped" : "needs_you", acceptance: lines(false), reason: outcome.reason };
  }
  return { ...base, status: "needs_you", acceptance: lines(false), reason: `${outcome.status}: ${violationsText(outcome.violations)}` };
}

/** The night record in the ledger is the source of truth for what each milestone did. */
function readNight(config: Config, plan: BuildPlan): NightRecord | null {
  const repairRounds = config.build.repairRounds;
  const ledger = new Ledger(ledgerPath(config));
  try {
    const night = ledger.latestNight();
    if (!night) return null;
    const ledgerEvents = ledger.events(night.id);
    const milestones: MilestoneReport[] = [];
    const guardrails: GuardrailHit[] = [];
    let lastSha: string | null = null;
    for (const milestone of orderMilestones(plan)) {
      const id = milestoneTaskId(milestone);
      const outcome = ledger.step<Outcome>(night.id, id, "record");
      const retries = ledgerEvents.filter((event) => event.kind === "retry" && event.detail.startsWith(`${id}:`)).length;
      milestones.push(milestoneReport(milestone, outcome, ledger.spent(night.id, id).tokens, retries));
      lastSha = outcome?.status === "done" ? outcome.sha : null;
      if (outcome?.status === "blocked" || outcome?.status === "tripwire") {
        for (const violation of outcome.violations) guardrails.push({ rule: violation.rule, file: firstLine(violation.detail) });
      }
    }
    const replans = readReplans(ledger, night.id);
    const state = rebuildState(plan, repairRounds, replans);
    const proposed = state.proposed.map((text) => `Proposed milestone, not built (no acceptance checks yet): ${text}`);
    const events = ledgerEvents
      .filter((event) => !HIDDEN_EVENTS.includes(event.kind) && !event.kind.startsWith("deploy-"))
      .map((event): ReportEvent => ({ at: event.at, kind: event.kind, message: event.detail }));
    return {
      nightId: night.id,
      startedAt: night.startedAt,
      milestones,
      events,
      guardrails,
      tokens: { used: ledger.spent(night.id).tokens, budget: ledger.budget(night.id) },
      lastSha,
      changes: [...changeLines(replans), ...proposed],
      repairRounds: state.repairRounds,
    };
  } finally {
    ledger.close();
  }
}

/** One worktree on the build branch, created when the first repair or integration needs it. */
class Workspace {
  private dir: string | null = null;
  private ready = false;

  constructor(
    private readonly config: Config,
    private readonly nightId: string,
  ) {}

  async get(): Promise<string> {
    const { config } = this;
    if (this.dir === null) {
      const tip = (await git(config.repo, "rev-parse", `${buildBranchName(this.nightId)}^{commit}`)).trim();
      const dir = join(config.stateDir, "work", this.nightId, "integration");
      mkdirSync(dirname(dir), { recursive: true });
      await freshWorktree(config.repo, dir, tip);
      this.dir = dir;
    }
    if (!this.ready) {
      if (config.setupCommand) {
        const setup = await run(config.setupCommand, [], {
          cwd: this.dir,
          env: untrustedEnv(),
          shell: true,
          timeoutMs: config.taskTimeoutMinutes * 60_000,
        });
        if (setup.code !== 0) throw new Error(`setup_command failed:\n${(setup.stdout + setup.stderr).slice(-2000)}`);
      }
      this.ready = true;
    }
    return this.dir;
  }

  async remove(): Promise<void> {
    if (this.dir === null) return;
    try {
      await git(this.config.repo, "worktree", "remove", "--force", this.dir);
    } catch {
      // Windows can hold files open briefly. A leftover worktree is harmless and pruned later.
    }
    rmSync(`${this.dir}.result.json`, { force: true });
    this.dir = null;
    this.ready = false;
  }
}

type IntegrationState = "not-configured" | "skipped" | "passed" | "failed";

interface IntegrationSummary {
  state: IntegrationState;
  text: string;
}

const NO_DEPLOY: DeployResult = { outcomes: [], smoke: [], repairRounds: 0, urls: {} };
const NOT_RUN: IntegrationSummary = { state: "skipped", text: "not run" };

function integrationText(result: IntegrationResult): string {
  if (result.ok) return `passed after ${result.rounds} repair round(s)`;
  const last = result.failures[result.failures.length - 1];
  if (last === undefined) return `failed after ${result.rounds} repair round(s)`;
  const service = last.service === undefined ? "" : ` of ${last.service}`;
  return `failed after ${result.rounds} repair round(s), last failure at ${last.stage}${service}: ${firstLine(last.output)}`;
}

function integrationSpec(config: Config, plan: BuildPlan, nightId: string, dir: string, repairRounds: number): IntegrationSpec {
  const spec: IntegrationSpec = {
    services: (plan.run?.services ?? []).map((service) => ({ ...service, cwd: join(dir, service.cwd) })),
    pidDir: join(config.stateDir, "pids", nightId),
    repairRounds,
  };
  if (plan.run?.e2e) spec.e2e = { command: plan.run.e2e.command, cwd: join(dir, plan.run.e2e.cwd) };
  return spec;
}

function manualDeploySteps(plan: BuildPlan, branch: string): string[] {
  const env = declaredEnv(plan);
  const names = (list: string[]): string => (list.length > 0 ? list.join(", ") : "none declared");
  return [
    `- Database (Supabase): create the project and apply the schema from the plan. Environment variables: ${names(env.supabase)}.`,
    `- Backend (Render): deploy branch \`${branch}\`. Environment variables (set the value yourself): ${names(env.render)}.`,
    `- Frontend (Vercel): deploy branch \`${branch}\`. Environment variables (set the value yourself): ${names(env.vercel)}.`,
    ...plan.smokeTests.map((test) => `- Smoke test afterwards: ${test}`),
  ];
}

function errorLine(error: unknown): string {
  return firstLine(error instanceof Error ? error.message : String(error));
}

/** Everything after the night: the report plus the integration and deploy phases. */
class Build {
  private readonly events: ReportEvent[];
  private readonly secrets: string[] = [];
  private readonly workspace: Workspace;
  private readonly branch: string;

  constructor(
    private readonly config: Config,
    private readonly plan: BuildPlan,
    private readonly deps: BuildDeps,
    private readonly options: BuildOptions,
    private readonly record: NightRecord,
  ) {
    this.events = [...record.events];
    this.branch = buildBranchName(record.nightId);
    this.workspace = new Workspace(config, record.nightId);
  }

  async run(status: NightStatus): Promise<BuildOutcome> {
    if (status !== "finished") {
      this.note("build", `the night ${status} before every milestone was tried; integration and deploy did not run`);
      return this.finish(status === "stopped" ? 2 : 3, NO_DEPLOY, NOT_RUN, [`Not deployed: the night ${status}.`]);
    }
    const unfinished = this.record.milestones.filter((milestone) => milestone.status !== "done");
    if (this.record.milestones.length === 0 || unfinished.length > 0) return this.skipAfterNight(unfinished.map((m) => m.id));
    await this.ensureBranch();
    try {
      const integration = await this.integrate();
      if (integration.state === "failed") {
        return this.finish(1, NO_DEPLOY, integration, ["Not deployed: the local integration failed.", ...manualDeploySteps(this.plan, this.branch)]);
      }
      const deploy = this.deps.deploy;
      if (!this.options.deploy || deploy === null) {
        const lines = ["Not deployed (run with --deploy to let Moonlighter do it). Do these yourself:", ...manualDeploySteps(this.plan, this.branch)];
        return this.finish(0, NO_DEPLOY, integration, lines);
      }
      return await this.deploy(integration, deploy);
    } finally {
      await this.workspace.remove();
    }
  }

  private note(kind: string, message: string): void {
    this.events.push({ at: this.deps.now().toISOString(), kind, message });
  }

  private finish(code: number, deploy: DeployResult, integration: IntegrationSummary, deployText: string[], extra: Partial<BuildReportInput> = {}): BuildOutcome {
    const { record } = this;
    const input: BuildReportInput = {
      planName: this.plan.name,
      nightId: record.nightId,
      milestones: record.milestones,
      deploy,
      events: this.events,
      guardrails: record.guardrails,
      changes: record.changes,
      tokens: record.tokens,
      secrets: this.secrets,
      sonarGateRun: this.config.publish === true,
      ...extra,
    };
    const body = [
      renderBuildReport(input).trimEnd(),
      "",
      "## Local integration",
      "",
      integration.text,
      "",
      "## Deploy",
      "",
      ...deployText,
      "",
    ].join("\n");
    const dir = reportDir(this.config, { id: record.nightId, startedAt: record.startedAt, budgetTokens: 0, tasks: [] });
    mkdirSync(dir, { recursive: true });
    const reportFile = join(dir, "build-report.md");
    writeFileSync(reportFile, redact(body, this.secrets));
    const done = record.milestones.filter((milestone) => milestone.status === "done").length;
    const summary = [
      `${done} of ${record.milestones.length} milestone(s) built. Local integration: ${integration.text}.`,
      ...deployText.slice(0, 1),
      `Build report: ${reportFile}`,
    ].join("\n");
    return { code, reportFile, summary: redact(summary, this.secrets) };
  }

  private skipAfterNight(unfinished: string[]): BuildOutcome {
    const why = unfinished.length === 0 ? "the plan has no milestones" : `milestone ${unfinished.join(", ")} did not finish`;
    this.note("build", `integration and deploy skipped: ${why}`);
    const skipped: IntegrationSummary = { state: "skipped", text: `skipped because ${why}` };
    return this.finish(1, NO_DEPLOY, skipped, [`Not deployed: ${why}.`, ...manualDeploySteps(this.plan, this.branch)]);
  }

  /** The first milestone is not stacked on anything, so a one-milestone build has no build branch yet. */
  private async ensureBranch(): Promise<void> {
    const { lastSha } = this.record;
    if (lastSha === null) return;
    const known = await run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${this.branch}`], { cwd: this.config.repo });
    if (known.code !== 0) await git(this.config.repo, "update-ref", `refs/heads/${this.branch}`, lastSha);
  }

  private async integrate(): Promise<IntegrationSummary> {
    if (!this.plan.run) return { state: "not-configured", text: "not configured (the plan has no run block)" };
    try {
      const dir = await this.workspace.get();
      let round = 0;
      const spec = integrationSpec(this.config, this.plan, this.record.nightId, dir, this.record.repairRounds);
      const result = await this.deps.integrate(spec, (failure) => {
        round += 1;
        const service = failure.service === undefined ? {} : { service: failure.service };
        return this.deps.repair({ stage: failure.stage, ...service, output: failure.output, worktree: dir, round });
      });
      for (const failure of result.failures) {
        const service = failure.service === undefined ? "" : ` ${failure.service}`;
        this.note("integration", `round ${failure.round} ${failure.stage}${service}: ${firstLine(failure.output)}`);
      }
      return { state: result.ok ? "passed" : "failed", text: integrationText(result) };
    } catch (error) {
      this.note("integration", errorLine(error));
      return { state: "failed", text: `failed: ${errorLine(error)}` };
    }
  }

  private async repairForDeploy(input: { stage: string; logs: string; round: number }): Promise<boolean> {
    try {
      const worktree = await this.workspace.get();
      return await this.deps.repair({ stage: input.stage, output: input.logs, worktree, round: input.round });
    } catch (error) {
      this.note("deploy", `repair could not run: ${errorLine(error)}`);
      return false;
    }
  }

  private async deploy(integration: IntegrationSummary, deploy: typeof runDeploy): Promise<BuildOutcome> {
    const { config, plan, record } = this;
    const vault = checkVault(join(config.stateDir, "vault.json"));
    if (!vault.ok) {
      this.note("deploy", vault.message);
      return this.finish(1, NO_DEPLOY, integration, [vault.message, ...manualDeploySteps(plan, this.branch)]);
    }
    this.secrets.push(...Object.values(vault.vault));
    const ledger = new Ledger(ledgerPath(config));
    try {
      const ctx = buildStageContext({
        config: { ...config, build: { ...config.build, repairRounds: record.repairRounds } },
        plan,
        nightId: record.nightId,
        branch: this.branch,
        vault: vault.vault,
        ledger,
        fetch,
        approvalPollMs: this.options.approvalPollMs ?? DEFAULT_APPROVAL_POLL_MS,
        log: (who, message) => console.log(`${this.deps.now().toISOString()}  ${who}  ${message}`),
        repair: (input) => this.repairForDeploy(input),
      });
      const result = await deploy(ctx);
      for (const outcome of result.outcomes) {
        if (outcome.status !== "done") this.note("deploy", `${outcome.stage} ${outcome.status}: ${firstLine(outcome.detail)}`);
      }
      if (result.repairRounds > 0) this.note("deploy", `${result.repairRounds} repair round(s) after the smoke tests`);
      const tip = (await git(config.repo, "rev-parse", `${this.branch}^{commit}`)).trim();
      const lines = result.outcomes.map((outcome) => `- ${outcome.stage}: ${outcome.status}. ${firstLine(outcome.detail)}`);
      const failed = result.outcomes.length === 0 || result.outcomes.some((outcome) => outcome.status !== "done");
      return this.finish(failed ? 1 : 0, result, integration, ["Deployed.", ...lines], { deployedCommit: tip.slice(0, SHORT_SHA) });
    } catch (error) {
      const message = `the deploy stopped with an error: ${errorLine(error)}`;
      this.note("deploy", message);
      return this.finish(1, NO_DEPLOY, integration, [`Not finished: ${message}`]);
    } finally {
      ledger.close();
    }
  }
}

/**
 * Builds a project from a plan: the night's milestones, then the local integration, then the deploy.
 * Instruction messages (skip, retry, pause, resume, add milestone, raise repair rounds) are applied between milestones.
 */
export async function runBuild(config: Config, options: BuildOptions, partial: Partial<BuildDeps> = {}): Promise<BuildOutcome> {
  const deps: BuildDeps = { ...defaultDeps(config), ...partial };

  let text: string;
  let plan: BuildPlan;
  try {
    text = readFileSync(options.planFile, "utf8");
    plan = parsePlan(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    return stop(1, message);
  }
  const issues = lintPlan(plan, { rawText: text, budgetTokens: config.budgetTokens });
  const issueLines = issues.map(describeIssue);
  for (const line of issueLines) console.log(line);
  const errors = issues.filter((issue) => issue.severity === "error").length;
  if (errors > 0) return stop(1, [...issueLines, `${errors} error(s) in the plan; nothing was run.`].join("\n"));

  const problem = await prepareRepository(config);
  if (problem !== null) {
    console.error(problem);
    return stop(1, problem);
  }

  const nightOptions: NightOptions = {
    plan: async () => milestoneTasks(plan),
    replan: liveReplanner(plan, config.build.repairRounds, deps.now),
    wallClockMinutes: milestoneWallClockMinutes(config.build),
  };
  if (options.pullThePlugMinutes !== undefined) nightOptions.pullThePlugWithinMinutes = options.pullThePlugMinutes;
  if (options.pausePollMs !== undefined) nightOptions.pausePollMs = options.pausePollMs;
  for (const line of preflightLines({ config, plan, issues, deploy: options.deploy, allowSleep: options.allowSleep === true })) console.log(line);
  const status = await deps.runNight(config, nightOptions);
  const record = readNight(config, plan);
  if (record === null) return stop(1, "The night left no record in the ledger.");
  return new Build(config, plan, deps, options, record).run(status);
}

