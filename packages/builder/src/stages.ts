import { ensure, redact, resourceName } from "@moonlighter/deploy";
import type { Adapter, DeploySpec, IntentStore } from "@moonlighter/deploy";
import type { BuildPlan } from "./plan.ts";

export interface StepStore {
  /** A finished step returns its saved result and never runs again. */
  once<T>(stage: string, step: string, fn: () => Promise<T>): Promise<T>;
}

export class MemoryStepStore implements StepStore {
  private readonly saved = new Map<string, unknown>();

  async once<T>(stage: string, step: string, fn: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([stage, step]);
    if (this.saved.has(key)) return this.saved.get(key) as T;
    const value = await fn();
    this.saved.set(key, value);
    return value;
  }
}

export interface StageResource {
  id: string;
  url?: string;
  deployId?: string;
}

export type ResourceStage = "supabase" | "render" | "vercel";
export type StageName = ResourceStage | "smoke";

export interface StageContext {
  plan: BuildPlan;
  nightId: string;
  adapters: { supabase: Adapter<StageResource>; render: Adapter<StageResource>; vercel: Adapter<StageResource> };
  intents: IntentStore;
  steps: StepStore;
  /** Used only for smoke tests. */
  fetch: typeof fetch;
  /** Asks the builder to fix the code and commit it; true if it changed something. */
  repair: (input: { stage: string; logs: string; round: number }) => Promise<boolean>;
  /** Deploys the newest commit through the adapter. */
  redeploy: (stage: "render" | "vercel") => Promise<void>;
  approve?: (stage: string) => Promise<"approve" | "reject" | "timeout">;
  config: { repairRounds: number; approveBefore: string[]; approvalDefault: "proceed" | "stop"; maxConsecutiveFailures: number };
  log: (who: string, message: string) => void;
  /** Values the caller collected from the Supabase adapter's `onSecret` callback; passed on to Render. */
  env: Record<string, string>;
  /** Every secret value the caller knows about; all outgoing text is redacted with these and with `env`. */
  secrets: string[];
}

export interface StageOutcome {
  stage: string;
  status: "done" | "needs_you" | "skipped" | "rolled_back";
  url?: string;
  detail: string;
}

export interface SmokeResult {
  test: string;
  ok: boolean;
  manual: boolean;
  detail: string;
}

export interface DeployResult {
  outcomes: StageOutcome[];
  smoke: SmokeResult[];
  repairRounds: number;
  urls: Record<string, string>;
}

interface SmokeCase {
  test: string;
  manual: boolean;
  method: string;
  target: string;
  expected: number;
  serves: ResourceStage[];
}

type Attempt<T> = { ok: true; value: T } | { ok: false; error: string };

interface PlanResult {
  summary: string;
}

interface PrecheckResult {
  ok: boolean;
  status: "needs_you" | "skipped";
  reason: string;
}

interface ActResult {
  id: string;
  created: boolean;
  url?: string;
  deployId?: string;
}

interface VerifyResult {
  ok: boolean;
  detail: string;
}

interface StageChange {
  stage: "render" | "vercel";
  status: "rolled_back" | "needs_you";
  detail: string;
}

interface RepairResult {
  results: SmokeResult[];
  changed: boolean;
  change?: StageChange;
}

const STAGES: readonly StageName[] = ["supabase", "render", "vercel", "smoke"];
const NEEDS: Record<StageName, ResourceStage[]> = {
  supabase: [],
  render: ["supabase"],
  vercel: ["render"],
  smoke: ["render", "vercel"],
};
const SMOKE_LINE = /^(GET|POST)\s+(\S+)\s+returns\s+(\d{3})/;
const BODY_LIMIT = 500;
const BACKEND_PLACEHOLDER = "{BACKEND_URL}";
const FRONTEND_PLACEHOLDER = "{FRONTEND_URL}";
const DEFAULT_API_VARIABLE = "VITE_API_URL";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function trimTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end--;
  return text.slice(0, end);
}

function replaceAll(text: string, from: string, to: string): string {
  return text.split(from).join(to);
}

function parseSmokeTests(lines: string[]): SmokeCase[] {
  return lines.map((line) => {
    const test = line.trim();
    const match = SMOKE_LINE.exec(test);
    if (!match) return { test, manual: true, method: "", target: "", expected: 0, serves: [] };
    const target = match[2] ?? "";
    const serves: ResourceStage[] = [];
    if (target.includes(FRONTEND_PLACEHOLDER)) serves.push("vercel");
    if (target.includes(BACKEND_PLACEHOLDER) || serves.length === 0) serves.unshift("render");
    return { test, manual: false, method: match[1] ?? "GET", target, expected: Number(match[3]), serves };
  });
}

function failingOf(results: SmokeResult[]): SmokeResult[] {
  return results.filter((entry) => !entry.manual && !entry.ok);
}

function manualResult(test: string): SmokeResult {
  return { test, ok: false, manual: true, detail: "not run; check it by hand" };
}

class Deployment {
  private readonly outcomes: StageOutcome[] = [];
  private readonly resources = new Map<ResourceStage, StageResource>();
  private readonly urls: Record<string, string> = {};
  private readonly cases: SmokeCase[];
  private readonly secrets: string[];
  private smoke: SmokeResult[] = [];
  private rounds = 0;

  constructor(private readonly ctx: StageContext) {
    this.cases = parseSmokeTests(ctx.plan.smokeTests);
    this.secrets = [...ctx.secrets, ...Object.values(ctx.env)];
    this.smoke = this.notRun("smoke stage did not run");
  }

  async run(): Promise<DeployResult> {
    const limit = Math.max(1, this.ctx.config.maxConsecutiveFailures);
    let failures = 0;
    for (const stage of STAGES) {
      const outcome =
        failures >= limit
          ? this.skipped(stage, `stopped after ${failures} failures in a row`)
          : await this.runStage(stage);
      this.outcomes.push(outcome);
      this.say(stage, `${outcome.status}: ${outcome.detail}`);
      failures = outcome.status === "done" ? 0 : failures + 1;
    }
    return { outcomes: this.outcomes, smoke: this.smoke, repairRounds: this.rounds, urls: { ...this.urls } };
  }

  private safe(text: string): string {
    return redact(text, this.secrets);
  }

  private say(who: string, message: string): void {
    this.ctx.log(who, this.safe(message));
  }

  private skipped(stage: StageName, detail: string): StageOutcome {
    return { stage, status: "skipped", detail: this.safe(detail) };
  }

  private needsYou(stage: StageName, detail: string): StageOutcome {
    return { stage, status: "needs_you", detail: this.safe(detail) };
  }

  private notRun(reason: string): SmokeResult[] {
    return this.cases.map((item) =>
      item.manual ? manualResult(item.test) : { test: item.test, ok: false, manual: false, detail: `not run: ${reason}` },
    );
  }

  private async step<T>(stage: StageName, name: string, fn: () => Promise<T>): Promise<Attempt<T>> {
    return this.ctx.steps.once(stage, name, async (): Promise<Attempt<T>> => {
      try {
        return { ok: true, value: await fn() };
      } catch (error) {
        return { ok: false, error: this.safe(messageOf(error)) };
      }
    });
  }

  private async record(outcome: StageOutcome): Promise<StageOutcome> {
    return this.ctx.steps.once(outcome.stage, "record", async () => outcome);
  }

  private backendVariable(): string {
    const names = this.ctx.plan.env.frontend ?? [];
    const found = names.find((name) => {
      const upper = name.toUpperCase();
      return upper.includes("API_URL") || upper.includes("BACKEND");
    });
    return found ?? DEFAULT_API_VARIABLE;
  }

  private spec(stage: ResourceStage): DeploySpec {
    const name = resourceName(this.ctx.plan.name, this.ctx.nightId);
    if (stage === "render") return { name, env: { ...this.ctx.env } };
    if (stage === "vercel") return { name, env: { [this.backendVariable()]: this.urls.render ?? "" } };
    return { name, env: {} };
  }

  private async resourceOf(stage: ResourceStage): Promise<StageResource> {
    const known = this.resources.get(stage);
    if (known) return known;
    const found = await this.ctx.adapters[stage].find(this.spec(stage));
    if (!found) throw new Error(`${stage} resource not found`);
    this.resources.set(stage, found);
    return found;
  }

  private async healthOf(stage: ResourceStage): Promise<VerifyResult> {
    const health = await this.ctx.adapters[stage].health(await this.resourceOf(stage));
    return { ok: health.ok, detail: this.safe(health.detail) };
  }

  private async runStage(stage: StageName): Promise<StageOutcome> {
    const planned = await this.step(stage, "plan", async (): Promise<PlanResult> => this.plan(stage));
    if (!planned.ok) return this.record(this.needsYou(stage, `plan failed: ${planned.error}`));
    this.say(stage, planned.value.summary);

    const checked = await this.step(stage, "precheck", () => this.precheck(stage));
    if (!checked.ok) return this.record(this.needsYou(stage, `precheck failed: ${checked.error}`));
    if (!checked.value.ok) {
      const { status, reason } = checked.value;
      return this.record({ stage, status, detail: this.safe(reason) });
    }
    if (stage === "smoke") return this.runSmoke();
    return this.runResourceStage(stage);
  }

  private plan(stage: StageName): PlanResult {
    if (stage === "smoke") {
      const machine = this.cases.filter((item) => !item.manual).length;
      return { summary: `${machine} machine-checked, ${this.cases.length - machine} manual smoke tests` };
    }
    const spec = this.spec(stage);
    return { summary: `${spec.name} with variables: ${Object.keys(spec.env).join(", ") || "none"}` };
  }

  private async precheck(stage: StageName): Promise<PrecheckResult> {
    for (const before of NEEDS[stage]) {
      const outcome = this.outcomes.find((item) => item.stage === before);
      if (outcome?.status !== "done") {
        return { ok: false, status: "skipped", reason: `${before} did not finish (${outcome?.status ?? "not run"})` };
      }
      const health = await this.healthOf(before);
      if (!health.ok) return { ok: false, status: "skipped", reason: `${before} is not healthy: ${health.detail}` };
    }
    if (stage === "vercel" && !this.urls.render) {
      return { ok: false, status: "skipped", reason: "render has no URL to give the frontend" };
    }
    return this.gate(stage);
  }

  private async gate(stage: StageName): Promise<PrecheckResult> {
    if (!this.ctx.config.approveBefore.includes(stage)) return { ok: true, status: "needs_you", reason: "no gate" };
    const answer = this.ctx.approve ? await this.ctx.approve(stage) : "timeout";
    if (answer === "reject") return { ok: false, status: "needs_you", reason: "rejected" };
    if (answer === "timeout" && this.ctx.config.approvalDefault === "stop") {
      return { ok: false, status: "needs_you", reason: "approval timed out and the default is to stop" };
    }
    return { ok: true, status: "needs_you", reason: "approved" };
  }

  private async runResourceStage(stage: ResourceStage): Promise<StageOutcome> {
    const acted = await this.step(stage, "act", () => this.act(stage));
    if (!acted.ok) return this.record(this.needsYou(stage, `deploy failed: ${acted.error}`));
    const url = acted.value.url;
    if (url) this.urls[stage] = url;

    const verified = await this.step(stage, "verify", () => this.healthOf(stage));
    if (!verified.ok) return this.record(this.needsYou(stage, `health check failed: ${verified.error}`));
    if (!verified.value.ok) return this.record(this.needsYou(stage, `not healthy: ${verified.value.detail}`));

    const verb = acted.value.created ? "created" : "updated";
    const outcome: StageOutcome = { stage, status: "done", detail: this.safe(`${verb} ${acted.value.id}; ${verified.value.detail}`) };
    if (url) outcome.url = url;
    return this.record(outcome);
  }

  private async act(stage: ResourceStage): Promise<ActResult> {
    const { resource, created } = await ensure(this.ctx.adapters[stage], this.spec(stage), this.ctx.intents);
    this.resources.set(stage, resource);
    const result: ActResult = { id: resource.id, created };
    if (resource.url) result.url = resource.url;
    if (resource.deployId) result.deployId = resource.deployId;
    return result;
  }

  private fill(target: string): string {
    const backend = trimTrailingSlashes(this.urls.render ?? "");
    const frontend = trimTrailingSlashes(this.urls.vercel ?? "");
    return replaceAll(replaceAll(target, BACKEND_PLACEHOLDER, backend), FRONTEND_PLACEHOLDER, frontend);
  }

  private async check(item: SmokeCase): Promise<SmokeResult> {
    const url = this.fill(item.target);
    if (!url.startsWith("http")) {
      return { test: item.test, ok: false, manual: false, detail: this.safe(`no deployed URL for ${item.target}`) };
    }
    try {
      const response = await this.ctx.fetch(url, { method: item.method });
      if (response.status === item.expected) {
        return { test: item.test, ok: true, manual: false, detail: `${item.method} returned ${response.status}` };
      }
      const body = (await response.text()).slice(0, BODY_LIMIT);
      const detail = `expected ${item.expected}, got ${response.status}: ${body}`;
      return { test: item.test, ok: false, manual: false, detail: this.safe(detail) };
    } catch (error) {
      return { test: item.test, ok: false, manual: false, detail: this.safe(`request failed: ${messageOf(error)}`) };
    }
  }

  /** Runs every machine-checkable test that has not passed yet; the result lines up with `cases`. */
  private async runCases(previous?: SmokeResult[]): Promise<SmokeResult[]> {
    const results: SmokeResult[] = [];
    for (const [index, item] of this.cases.entries()) {
      const before = previous?.[index];
      if (item.manual) results.push(manualResult(item.test));
      else if (before?.ok) results.push(before);
      else results.push(await this.check(item));
    }
    return results;
  }

  private async runSmoke(): Promise<StageOutcome> {
    const first = await this.step("smoke", "act", () => this.runCases());
    if (!first.ok) return this.record(this.needsYou("smoke", `smoke tests could not run: ${first.error}`));
    let results = first.value;
    this.smoke = results;
    let halted = "";
    while (failingOf(results).length > 0 && this.rounds < this.ctx.config.repairRounds && halted === "") {
      const round = this.rounds + 1;
      const repaired = await this.step("smoke", `repair-${round}`, () => this.repairRound(round, results));
      this.rounds = round;
      if (!repaired.ok) {
        halted = `repair round ${round} failed: ${repaired.error}`;
      } else {
        results = repaired.value.results;
        this.smoke = results;
        if (repaired.value.change) {
          this.replaceOutcome(repaired.value.change);
          halted = repaired.value.change.detail;
        } else if (!repaired.value.changed) {
          halted = `repair round ${round} changed nothing`;
        }
      }
    }
    const verified = await this.step("smoke", "verify", async () => ({ failing: failingOf(results).map((entry) => entry.test) }));
    const failing = verified.ok ? verified.value.failing : failingOf(results).map((entry) => entry.test);
    return this.record(this.smokeOutcome(results, failing, halted));
  }

  private smokeOutcome(results: SmokeResult[], failing: string[], halted: string): StageOutcome {
    if (failing.length === 0) {
      const manual = results.filter((entry) => entry.manual).length;
      return { stage: "smoke", status: "done", detail: `all machine-checked smoke tests passed; ${manual} left for you` };
    }
    const logs = failingOf(results)
      .map((entry) => `${entry.test}: ${entry.detail}`)
      .join("\n");
    const why = halted === "" ? "" : ` (${halted})`;
    const detail = `${failing.length} smoke test(s) still failing after ${this.rounds} repair round(s)${why}\n${logs}`;
    return this.needsYou("smoke", detail);
  }

  private replaceOutcome(change: StageChange): void {
    const index = this.outcomes.findIndex((item) => item.stage === change.stage);
    const old = this.outcomes[index];
    if (!old) return;
    this.outcomes[index] = { ...old, status: change.status, detail: this.safe(change.detail) };
  }

  private async repairRound(round: number, current: SmokeResult[]): Promise<RepairResult> {
    const failing = failingOf(current);
    const logs = this.safe(failing.map((entry) => `${entry.test}: ${entry.detail}`).join("\n"));
    const changed = await this.ctx.repair({ stage: "smoke", logs, round });
    if (!changed) return { results: current, changed: false };
    const serving = new Set<ResourceStage>();
    for (const [index, item] of this.cases.entries()) {
      if (!item.manual && current[index]?.ok === false) for (const stage of item.serves) serving.add(stage);
    }
    for (const stage of serving) {
      if (stage === "supabase") continue;
      const change = await this.redeploy(stage);
      if (change) return { results: current, changed: true, change };
    }
    return { results: await this.runCases(current), changed: true };
  }

  private async redeploy(stage: "render" | "vercel"): Promise<StageChange | undefined> {
    await this.ctx.redeploy(stage);
    const health = await this.healthOf(stage);
    if (health.ok) return undefined;
    const adapter = this.ctx.adapters[stage];
    if (!adapter.rollback) {
      return { stage, status: "needs_you", detail: `the new ${stage} deploy is not healthy and ${adapter.name} cannot roll back: ${health.detail}` };
    }
    await adapter.rollback(await this.resourceOf(stage));
    return { stage, status: "rolled_back", detail: `the new ${stage} deploy was not healthy; rolled back, the previous deploy keeps serving` };
  }
}

export async function runDeploy(ctx: StageContext): Promise<DeployResult> {
  return new Deployment(ctx).run();
}
