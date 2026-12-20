/**
 * `runBuild` end to end with fakes: a real night with a fake Tirion in a temporary git repository, and
 * fake integration, repair and deploy functions. Nothing here reaches a service or a real Tirion.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@moonlighter/agents";
import { Ledger, ledgerPath, runNight } from "@moonlighter/daemon";
import { runIntegration } from "./integrate.ts";
import { runBuild, type BuildOutcome } from "./orchestrate.ts";
import { runDeploy } from "./stages.ts";

process.env.NTFY_TOPIC = "";
process.env.GIT_AUTHOR_NAME = "Test";
process.env.GIT_AUTHOR_EMAIL = "test@example.invalid";
process.env.GIT_COMMITTER_NAME = "Test";
process.env.GIT_COMMITTER_EMAIL = "test@example.invalid";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
});

// Writes the file named after "write" in the prompt; "BREAK" in the prompt makes the file content bad.
const FAKE_TIRION = `
const fs = require("node:fs"), path = require("node:path");
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const dir = arg("--cd");
const prompt = arg("--prompt");
const target = prompt.split(/\\s+/).filter((word, i, words) => words[i - 1] === "write")[0];
const file = path.join(dir, target);
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, prompt.includes("BREAK") ? "broken" : "built " + target);
fs.writeFileSync(arg("--result-file"), JSON.stringify({
  final_text: "ok", outcome: { status: "completed" },
  usage: { session: { input_tokens: 900, output_tokens: 100 } },
}));
`;

const CHECK = "node -e \"process.exit(0)\"";

function planText(options: { run?: boolean; firstBody?: string; acceptance?: string } = {}): string {
  const acceptance = options.acceptance ?? `\`${CHECK}\` passes`;
  return [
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
    "  frontend: [VITE_API_URL]",
    ...(options.run === false
      ? []
      : ["run:", "  services:", '    - { name: backend, command: "node server.js", cwd: ., healthPath: /health }']),
    "---",
    "## Schema",
    "todos(id, title)",
    "## Milestones",
    "### M1 Health endpoint (area: backend)",
    "Depends on: none",
    options.firstBody ?? "write src/m1.js",
    "Acceptance:",
    `- ${acceptance}`,
    "### M2 Todo list (area: backend)",
    "Depends on: M1",
    "write src/m2.js",
    "Acceptance:",
    `- ${acceptance}`,
    "## Smoke tests",
    "- GET {BACKEND_URL}/health returns 200",
    "",
  ].join("\n");
}

function fixture(options: { repoExists?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "moonlighter-build-"));
  roots.push(root);
  const repo = join(root, "repo");
  const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const git = (...args: string[]) => run(repo, ...args);
  if (options.repoExists !== false) {
    mkdirSync(repo);
    git("init", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    git("config", "commit.gpgsign", "false");
    writeFileSync(
      join(repo, "check.cjs"),
      `const fs = require("fs"); for (const f of fs.existsSync("src") ? fs.readdirSync("src") : []) { if (fs.readFileSync("src/" + f, "utf8") === "broken") process.exit(1); }`,
    );
    git("add", "-A");
    git("commit", "-m", "init");
  }
  writeFileSync(join(root, "tirion.cjs"), FAKE_TIRION);
  writeFileSync(
    join(root, "guardrails.yaml"),
    ["profile: build", `allowed_paths: ["src/**"]`, "presets: { no_secrets: true }"].join("\n"),
  );
  const configFile = join(root, "moonlighter.yaml");
  writeFileSync(
    configFile,
    JSON.stringify({
      repo,
      state_dir: join(root, "state"),
      awake: false,
      runs_dir: join(root, "runs"),
      test_command: "node check.cjs",
      tirion_command: [process.execPath, join(root, "tirion.cjs"), "build"],
    }),
  );
  const config = loadConfig(configFile);
  const planFile = join(root, "plan.md");
  const writePlan = (text: string): string => {
    writeFileSync(planFile, text);
    return planFile;
  };
  const vaultFile = join(root, "state", "vault.json");
  const writeVault = (values: Record<string, string>): void => {
    mkdirSync(join(root, "state"), { recursive: true });
    writeFileSync(vaultFile, JSON.stringify(values));
  };
  const branchOf = (): string => {
    const ledger = new Ledger(ledgerPath(config));
    try {
      return `moonlighter/${ledger.latestNight()?.id}/build`;
    } finally {
      ledger.close();
    }
  };
  return { root, repo, config, git, run, planFile, writePlan, writeVault, vaultFile, branchOf };
}

function reportOf(outcome: BuildOutcome): string {
  if (outcome.reportFile === null) throw new Error(`no report was written: ${outcome.summary}`);
  return readFileSync(outcome.reportFile, "utf8");
}

const passes = { ok: true, rounds: 0, failures: [], ports: {} };
const fakeIntegrate = () => vi.fn<typeof runIntegration>(async () => passes);
const fakeDeploy = () => vi.fn<typeof runDeploy>();
type RepairInput = { stage: string; service?: string; output: string; worktree: string; round: number };
const fakeRepair = () => vi.fn(async (_input: RepairInput) => true);

describe("runBuild", () => {
  it("runs nothing when the plan has a lint error", async () => {
    const f = fixture();
    const night = vi.fn<typeof runNight>();
    const integrate = fakeIntegrate();
    const outcome = await runBuild(f.config, { planFile: f.writePlan(planText({ acceptance: "it feels fast" })), deploy: true }, { runNight: night, integrate });
    expect(outcome.code).toBe(1);
    expect(outcome.summary).toContain("acceptance-checkable");
    expect(night).not.toHaveBeenCalled();
    expect(integrate).not.toHaveBeenCalled();
    expect(outcome.reportFile).toBeNull();
  });

  it("returns 1 for a plan file that is missing or cannot be parsed", async () => {
    const f = fixture();
    const night = vi.fn<typeof runNight>();
    expect((await runBuild(f.config, { planFile: join(f.root, "none.md"), deploy: false }, { runNight: night })).code).toBe(1);
    expect((await runBuild(f.config, { planFile: f.writePlan("no front matter"), deploy: false }, { runNight: night })).code).toBe(1);
    expect(night).not.toHaveBeenCalled();
  });

  it("builds two milestones as stacked commits, integrates, and writes the build report", async () => {
    const f = fixture();
    const integrate = fakeIntegrate();
    const deploy = fakeDeploy();
    const outcome = await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: false }, { integrate, deploy, repair: fakeRepair() });
    expect(outcome.code).toBe(0);
    const branch = f.branchOf();
    const commits = f.git("rev-list", "--reverse", `main..${branch}`).split("\n");
    expect(commits).toHaveLength(2);
    expect(f.git("rev-parse", `${commits[1]}^`)).toBe(commits[0]);
    expect(f.git("ls-tree", "-r", "--name-only", branch).split("\n")).toEqual(expect.arrayContaining(["src/m1.js", "src/m2.js"]));
    expect(integrate).toHaveBeenCalledTimes(1);
    const spec = integrate.mock.calls[0]?.[0];
    expect(spec?.services.map((service) => service.name)).toEqual(["backend"]);
    expect(spec?.repairRounds).toBe(3);
    expect(deploy).not.toHaveBeenCalled();
    expect(outcome.reportFile).toMatch(/build-report\.md$/);
    const report = reportOf(outcome);
    expect(report).toContain("M1 Health endpoint: done");
    expect(report).toContain("M2 Todo list: done");
    expect(report).toContain("passed after 0 repair round(s)");
    expect(readdirSync(dirname(outcome.reportFile ?? ""))).toEqual(expect.arrayContaining(["build-report.md", "report.md"]));
  });

  it("reports integration as not configured when the plan has no run block", async () => {
    const f = fixture();
    const integrate = fakeIntegrate();
    const outcome = await runBuild(f.config, { planFile: f.writePlan(planText({ run: false })), deploy: false }, { integrate });
    expect(outcome.code).toBe(0);
    expect(integrate).not.toHaveBeenCalled();
    expect(reportOf(outcome)).toContain("not configured");
  });

  it("skips the second milestone and the integration when the first one fails", async () => {
    const f = fixture();
    const integrate = fakeIntegrate();
    const deploy = fakeDeploy();
    const text = planText({ firstBody: "write src/m1.js BREAK" });
    const outcome = await runBuild(f.config, { planFile: f.writePlan(text), deploy: true }, { integrate, deploy });
    expect(outcome.code).toBe(1);
    expect(integrate).not.toHaveBeenCalled();
    expect(deploy).not.toHaveBeenCalled();
    const report = reportOf(outcome);
    expect(report).toContain("M1 Health endpoint: needs you");
    expect(report).toContain("M2 Todo list: skipped");
    expect(report).toContain("integration and deploy skipped: milestone M1, M2 did not finish");
  });

  it("asks for a repair when the integration fails, and counts the rounds", async () => {
    const f = fixture();
    const repair = fakeRepair();
    const integrate = vi.fn<typeof runIntegration>(async (_spec, fix) => {
      const fixed = await fix({ stage: "e2e", output: "boom: login page is blank" });
      return { ok: fixed, rounds: fixed ? 1 : 0, failures: [{ round: 0, stage: "e2e", output: "boom: login page is blank" }], ports: {} };
    });
    const outcome = await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: false }, { integrate, repair });
    expect(outcome.code).toBe(0);
    expect(repair).toHaveBeenCalledTimes(1);
    expect(repair.mock.calls[0]?.[0]).toMatchObject({ stage: "e2e", output: "boom: login page is blank", round: 1 });
    const report = reportOf(outcome);
    expect(report).toContain("passed after 1 repair round(s)");
    expect(report).toContain("round 0 e2e: boom: login page is blank");
  });

  it("returns 1 and says why when the integration cannot be repaired", async () => {
    const f = fixture();
    const integrate = vi.fn<typeof runIntegration>(async () => ({
      ok: false,
      rounds: 3,
      failures: [{ round: 3, stage: "health", service: "backend", output: "no answer on /health" }],
      ports: {},
    }));
    const deploy = fakeDeploy();
    const outcome = await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: true }, { integrate, deploy });
    expect(outcome.code).toBe(1);
    expect(deploy).not.toHaveBeenCalled();
    expect(reportOf(outcome)).toContain("failed after 3 repair round(s), last failure at health of backend: no answer on /health");
  });

  it("commits a verified repair on top of the build branch with the default repair", async () => {
    const f = fixture();
    const integrate = vi.fn<typeof runIntegration>(async (_spec, fix) => {
      const fixed = await fix({ stage: "e2e", output: "write src/fix.js" });
      return { ok: fixed, rounds: fixed ? 1 : 0, failures: [], ports: {} };
    });
    const outcome = await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: false }, { integrate });
    expect(outcome.code).toBe(0);
    const branch = f.branchOf();
    const commits = f.git("rev-list", "--reverse", `main..${branch}`).split("\n");
    expect(commits).toHaveLength(3);
    expect(f.git("ls-tree", "-r", "--name-only", branch).split("\n")).toContain("src/fix.js");
    expect(f.git("log", "-1", "--format=%s", branch)).toBe("Repair e2e, round 1");
  });

  it("does not call a deploy function or adapter without --deploy, and lists the manual steps", async () => {
    const f = fixture();
    const deploy = fakeDeploy();
    const outcome = await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: false }, { integrate: fakeIntegrate(), deploy });
    expect(deploy).not.toHaveBeenCalled();
    const report = reportOf(outcome);
    expect(report).toContain("Not deployed (run with --deploy");
    expect(report).toContain("Backend (Render)");
    expect(report).toContain("Environment variables (set the value yourself): SUPABASE_URL");
    expect(report).toContain("Environment variables (set the value yourself): VITE_API_URL");
  });

  it("stops before any adapter call when a vault name is missing, naming it but never a value", async () => {
    const f = fixture();
    const secret = "tok-1234567890-do-not-print";
    f.writeVault({ SUPABASE_ACCESS_TOKEN: secret, SUPABASE_ORG_ID: "org-1", RENDER_OWNER_ID: "own-1", VERCEL_TOKEN: secret });
    const deploy = fakeDeploy();
    const outcome = await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: true }, { integrate: fakeIntegrate(), deploy });
    expect(outcome.code).toBe(1);
    expect(deploy).not.toHaveBeenCalled();
    expect(outcome.summary).toContain("RENDER_API_KEY");
    expect(outcome.summary).not.toContain("VERCEL_TOKEN");
    const report = reportOf(outcome);
    expect(report).toContain("RENDER_API_KEY");
    expect(`${outcome.summary}${report}`).not.toContain(secret);
  });

  it("names every required name when there is no vault file", async () => {
    const f = fixture();
    const deploy = fakeDeploy();
    const outcome = await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: true }, { integrate: fakeIntegrate(), deploy });
    expect(deploy).not.toHaveBeenCalled();
    expect(reportOf(outcome)).toContain("SUPABASE_ACCESS_TOKEN, SUPABASE_ORG_ID, RENDER_API_KEY, RENDER_OWNER_ID, VERCEL_TOKEN");
  });

  it("hands a stage context to the deploy function when the vault is complete, and redacts values", async () => {
    const f = fixture();
    const secret = "tok-1234567890-do-not-print";
    f.writeVault({ SUPABASE_ACCESS_TOKEN: secret, SUPABASE_ORG_ID: "org-1", RENDER_API_KEY: secret, RENDER_OWNER_ID: "own-1", VERCEL_TOKEN: secret });
    const deploy = vi.fn<typeof runDeploy>(async (ctx) => ({
      outcomes: [{ stage: "render", status: "done", url: "https://todo.example.invalid", detail: `up, key ${ctx.secrets[0]}` }],
      smoke: [],
      repairRounds: 0,
      urls: {},
    }));
    const outcome = await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: true }, { integrate: fakeIntegrate(), deploy });
    expect(outcome.code).toBe(0);
    const ctx = deploy.mock.calls[0]?.[0];
    expect(ctx?.adapters.render.name).toBe("render");
    expect(ctx?.plan.name).toBe("Todo app");
    const report = reportOf(outcome);
    expect(report).toContain("https://todo.example.invalid");
    expect(report).not.toContain(secret);
  });

  it.each([
    ["stopped", 2],
    ["tripwire", 3],
  ] as const)("writes the report and returns %s when the night did not finish", async (status, code) => {
    const f = fixture();
    const integrate = fakeIntegrate();
    const night = vi.fn<typeof runNight>(async (config) => {
      const ledger = new Ledger(ledgerPath(config));
      try {
        ledger.createNight({ id: "night1", startedAt: "2026-01-01T00:00:00.000Z", budgetTokens: 1000, tasks: [] });
      } finally {
        ledger.close();
      }
      return status;
    });
    const outcome = await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: true }, { runNight: night, integrate });
    expect(outcome.code).toBe(code);
    expect(integrate).not.toHaveBeenCalled();
    expect(reportOf(outcome)).toContain(`the night ${status}`);
  });

  it("passes --pull-the-plug on to the night", async () => {
    const f = fixture();
    const night = vi.fn<typeof runNight>(async () => "finished");
    await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: false, pullThePlugMinutes: 7 }, { runNight: night });
    expect(night.mock.calls[0]?.[1].pullThePlugWithinMinutes).toBe(7);
  });
});

describe("runBuild project folder", () => {
  function emptyNight() {
    return vi.fn<typeof runNight>(async () => "finished");
  }

  it("creates a git repository with one empty commit when the folder does not exist", async () => {
    const f = fixture({ repoExists: false });
    const night = emptyNight();
    await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: false }, { runNight: night });
    expect(night).toHaveBeenCalledTimes(1);
    expect(f.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
    expect(f.git("ls-tree", "-r", "--name-only", "HEAD")).toBe("");
    expect(f.git("log", "-1", "--format=%an <%ae>")).toBe("Test <test@example.invalid>");
  });

  it("initialises an existing empty folder", async () => {
    const f = fixture({ repoExists: false });
    mkdirSync(f.repo);
    const night = emptyNight();
    await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: false }, { runNight: night });
    expect(night).toHaveBeenCalledTimes(1);
    expect(existsSync(join(f.repo, ".git"))).toBe(true);
  });

  it("refuses a folder with files that is not a git repository, and leaves it alone", async () => {
    const f = fixture({ repoExists: false });
    mkdirSync(f.repo);
    writeFileSync(join(f.repo, "notes.txt"), "mine");
    const night = emptyNight();
    const outcome = await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: false }, { runNight: night });
    expect(outcome.code).toBe(1);
    expect(outcome.summary).toContain("not a git repository");
    expect(night).not.toHaveBeenCalled();
    expect(readdirSync(f.repo)).toEqual(["notes.txt"]);
  });

  it("uses an existing repository as it is", async () => {
    const f = fixture();
    const before = f.git("rev-parse", "HEAD");
    await runBuild(f.config, { planFile: f.writePlan(planText()), deploy: false }, { runNight: emptyNight() });
    expect(f.git("rev-parse", "HEAD")).toBe(before);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
  });
});
