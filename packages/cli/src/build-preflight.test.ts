import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "@moonlighter/agents";
import { renderBuildReport, sleepRefusalLines } from "@moonlighter/builder";
import { UnattendedError, type runNight } from "@moonlighter/daemon";
import { buildStart } from "./build-command.ts";

const SECRET = "sk-super-secret-value-123456";

const PLAN = [
  "---",
  "name: Todo app",
  "stack:",
  "  backend: node-express",
  "  frontend: react-vite",
  "  database: supabase-postgres",
  "deploy:",
  "  backend: render",
  "  frontend: vercel",
  "env:",
  "  backend: [SUPABASE_URL]",
  "---",
  "## Schema",
  "todos(id, title)",
  "## Milestones",
  "### M1 Health endpoint (area: backend)",
  "Depends on: none",
  "Acceptance:",
  "- `npm test` passes",
  "## Smoke tests",
  "- GET /health returns 200",
  "",
].join("\n");

describe("unattended build defaults", () => {
  const root = mkdtempSync(join(tmpdir(), "moonlighter-preflight-"));
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));
  afterEach(() => vi.restoreAllMocks());

  const planFile = join(root, "plan.md");
  const guardrailsFile = join(root, "guardrails.yaml");
  const repo = join(root, "repo");
  const stateDir = join(root, "state");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(planFile, PLAN);
  writeFileSync(guardrailsFile, "profile: build\nallowed_paths: ['src/**']\n");
  writeFileSync(join(stateDir, "vault.json"), JSON.stringify({ RENDER_API_KEY: SECRET, VERCEL_TOKEN: SECRET }));

  function config(publish: boolean): Config {
    return { guardrailsFile, repo, stateDir, budgetTokens: 2_000_000, publish, requireAwake: false, build: { repairRounds: 2 } } as unknown as Config;
  }

  const stopHere = new Error("night reached");

  function captureLog(): () => string {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    return () => log.mock.calls.map((call) => call.join(" ")).join("\n");
  }

  it("refuses to start when sleep protection is not confirmed and says how to fix it", async () => {
    const problems = ["Awake mode is not confirmed: could not read LIDACTION from powercfg."];
    const night = vi.fn<typeof runNight>().mockRejectedValue(new UnattendedError(problems));
    captureLog();
    const result = await buildStart(config(false), { planFile, deploy: false }, { runNight: night });
    expect(result.code).toBe(3);
    expect(result.lines[0]).toContain("LIDACTION");
    const text = result.lines.join("\n");
    expect(text).toContain("--allow-sleep");
    expect(text).toContain("sleep");
    expect(night.mock.calls[0]?.[0].requireAwake).toBe(true);
  });

  it("explains the elevated terminal on Windows", () => {
    const text = sleepRefusalLines(["x"], "win32").join("\n");
    expect(text).toContain("Run as administrator");
    expect(text).toContain("goes to sleep");
  });

  it("lets --allow-sleep start the night without the awake requirement", async () => {
    const night = vi.fn<typeof runNight>().mockRejectedValue(stopHere);
    captureLog();
    await expect(buildStart(config(false), { planFile, deploy: false, allowSleep: true }, { runNight: night })).rejects.toBe(stopHere);
    expect(night.mock.calls[0]?.[0].requireAwake).toBe(false);
  });

  it("prints the pre-flight summary with vault names only", async () => {
    const night = vi.fn<typeof runNight>().mockRejectedValue(stopHere);
    const output = captureLog();
    await expect(buildStart(config(false), { planFile, deploy: true }, { runNight: night })).rejects.toBe(stopHere);
    const text = output();
    expect(text).toContain("Plan lint: 0 error(s)");
    expect(text).toContain("Budget: estimated 250,000 tokens of 2,000,000");
    expect(text).toContain("Deploy (--deploy): on");
    expect(text).toContain("present RENDER_API_KEY, VERCEL_TOKEN; missing SUPABASE_ACCESS_TOKEN, SUPABASE_ORG_ID, RENDER_OWNER_ID");
    expect(text).toContain("Publish: off");
    expect(text).toContain("Sonar gate: off");
    expect(text).not.toContain(SECRET);
  });

  it("shows publish and the Sonar gate as on when publish is on", async () => {
    const night = vi.fn<typeof runNight>().mockRejectedValue(stopHere);
    const output = captureLog();
    await expect(buildStart(config(true), { planFile, deploy: false }, { runNight: night })).rejects.toBe(stopHere);
    expect(output()).toContain("Sonar gate: on");
  });

  it("says in the first lines of the report that the Sonar gate did not run when publish is off", () => {
    const base = {
      planName: "Todo app",
      nightId: "n1",
      milestones: [],
      deploy: { outcomes: [], smoke: [], repairRounds: 0, urls: {} },
      events: [],
      guardrails: [],
      changes: [],
      tokens: { used: 0, budget: 10 },
      secrets: [],
    };
    const off = renderBuildReport({ ...base, sonarGateRun: false }).split("\n").slice(0, 8).join("\n");
    expect(off).toContain("Sonar gate: not run");
    expect(renderBuildReport({ ...base, sonarGateRun: true })).not.toContain("Sonar gate: not run");
  });
});
