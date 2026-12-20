/**
 * Stacked build milestones: tasks that start from the previous task's commit, share one branch,
 * run extra checks, and are skipped when a dependency did not finish.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, type Outcome, type Task } from "@moonlighter/agents";
import { loadPolicy } from "@moonlighter/policy";
import { Ledger } from "./ledger.ts";
import { ledgerPath, runNight } from "./night.ts";
import { steps } from "./task.ts";

process.env.NTFY_TOPIC = "";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
});

// Writes the file named in the prompt ("write <path>"); "BREAK" in the prompt makes the file content bad.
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

function milestone(n: number, extra: Partial<Task> = {}): Task {
  return {
    id: `m${n}`, kind: "build-milestone", title: `Milestone ${n}`, risk: "medium", path: ".",
    prompt: `write src/m${n}.js`, value: 100 - n, estimatedTokens: 100, ...extra,
  };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "moonlighter-stack-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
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
  writeFileSync(join(root, "tirion.cjs"), FAKE_TIRION);
  writeFileSync(join(root, "guardrails.yaml"), [`allowed_paths: ["src/**"]`, `presets: { no_secrets: true }`].join("\n"));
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

  const inspect = (ids: string[]) => {
    const ledger = new Ledger(ledgerPath(config));
    try {
      const night = ledger.latestNight()!;
      return {
        night,
        outcomes: ids.map((id) => ledger.step<Outcome>(night.id, id, "record")),
        completed: ids.map((id) => ledger.completedSteps(night.id, id)),
      };
    } finally {
      ledger.close();
    }
  };
  return { config, git, inspect };
}

describe.concurrent("stacked tasks", () => {
  it("runs three milestones in order as three commits on one shared branch", async () => {
    const f = fixture();
    const tasks = [
      milestone(1),
      milestone(2, { stackOn: "m1", dependsOn: ["m1"] }),
      milestone(3, { stackOn: "m2", dependsOn: ["m2"] }),
    ];
    expect(await runNight(f.config, { plan: async () => tasks })).toBe("finished");
    const { night, outcomes } = f.inspect(["m1", "m2", "m3"]);
    expect(outcomes.map((o) => o?.status)).toEqual(["done", "done", "done"]);
    const branch = `moonlighter/${night.id}/build`;
    const commits = f.git("rev-list", "--reverse", `main..${branch}`).split("\n");
    expect(commits).toHaveLength(3);
    expect(f.git("rev-parse", `${commits[0]}^`)).toBe(f.git("rev-parse", "main"));
    expect(f.git("rev-parse", `${commits[1]}^`)).toBe(commits[0]);
    expect(f.git("rev-parse", `${commits[2]}^`)).toBe(commits[1]);
    expect(f.git("ls-tree", "-r", "--name-only", branch).split("\n")).toEqual(
      expect.arrayContaining(["src/m1.js", "src/m2.js", "src/m3.js"]),
    );
    expect(outcomes.map((o) => (o?.status === "done" ? o.sha : ""))).toEqual(commits);
  });

  it("fails verification when a check command exits non-zero, naming the command", async () => {
    const f = fixture();
    const command = `node -e "process.exit(3)"`;
    await runNight(f.config, { plan: async () => [milestone(1, { checks: [command] })] });
    const [outcome] = f.inspect(["m1"]).outcomes;
    expect(outcome?.status).toBe("needs_you");
    expect((outcome as { reason: string }).reason).toContain(command);
    expect((outcome as { reason: string }).reason).toContain("exit 3");
  });

  it("passes when every check command exits zero", async () => {
    const f = fixture();
    await runNight(f.config, { plan: async () => [milestone(1, { checks: [`node -e "process.exit(0)"`] })] });
    expect(f.inspect(["m1"]).outcomes[0]?.status).toBe("done");
  });

  it("skips a task whose dependency needs you, without starting Tirion", async () => {
    const f = fixture();
    const tasks = [
      milestone(1, { prompt: "write src/m1.js BREAK" }),
      milestone(2, { stackOn: "m1", dependsOn: ["m1"] }),
    ];
    await runNight(f.config, { plan: async () => tasks });
    const { outcomes, completed } = f.inspect(["m1", "m2"]);
    expect(outcomes[0]?.status).toBe("needs_you");
    expect(outcomes[1]).toEqual({ status: "needs_you", reason: "skipped: dependency m1 did not finish" });
    expect(completed[1]).toEqual(["record"]);
  });

  it("throws in the plan step when the stacked-on task has no done outcome", async () => {
    const f = fixture();
    const ledger = new Ledger(ledgerPath(f.config));
    try {
      const task = milestone(2, { stackOn: "m1" });
      const night = { id: "s1", startedAt: "2026-01-01T00:00:00.000Z", budgetTokens: 1_000_000, tasks: [milestone(1), task] };
      ledger.createNight(night);
      const actions = steps({ config: f.config, policy: loadPolicy(f.config.guardrailsFile), ledger, log: () => {}, night, task });
      await expect(actions.plan()).rejects.toThrow(/m1.*no done outcome/);
    } finally {
      ledger.close();
    }
  });

  it("uses the same base when the stacked plan step runs again after a resume", async () => {
    const f = fixture();
    const ledger = new Ledger(ledgerPath(f.config));
    try {
      const sha = f.git("rev-parse", "main");
      const task = milestone(2, { stackOn: "m1" });
      const night = { id: "s2", startedAt: "2026-01-01T00:00:00.000Z", budgetTokens: 1_000_000, tasks: [milestone(1), task] };
      ledger.createNight(night);
      await ledger.once("s2", "m1", "record", async (): Promise<Outcome> => ({
        status: "done", branch: "moonlighter/s2/build", sha, files: [], gate: { status: "not_run", reason: "test" },
      }));
      const actions = steps({ config: f.config, policy: loadPolicy(f.config.guardrailsFile), ledger, log: () => {}, night, task });
      const first = await ledger.once("s2", "m2", "plan", actions.plan) as { base: string; branch: string };
      f.git("commit", "--allow-empty", "-m", "main moves on");
      const second = await ledger.once("s2", "m2", "plan", actions.plan) as { base: string; branch: string };
      const again = await actions.plan() as { base: string; branch: string };
      expect(first).toEqual({ base: sha, branch: "moonlighter/s2/build" });
      expect(second).toEqual(first);
      expect(again.base).toBe(sha);
    } finally {
      ledger.close();
    }
  });
});
