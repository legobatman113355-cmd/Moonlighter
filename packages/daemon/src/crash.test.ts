/**
 * The pull-the-plug acceptance test. Runs the real CLI against a real git repo with a stand-in for
 * Tirion, hard-kills it at every step (before, mid-step and after), restarts it and checks the ledger.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { Outcome } from "@moonlighter/agents";
import { Ledger } from "./ledger.ts";
import { STEPS } from "./task.ts";

const cli = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
const tsx = pathToFileURL(fileURLToPath(import.meta.resolve("tsx"))).href;
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
});

const FAKE_TIRION = `
const fs = require("node:fs"), path = require("node:path");
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const dir = arg("--cd"), mode = process.argv[2];
const retrying = arg("--prompt").includes("A previous attempt");
const target = mode === "outside" ? "deploy.yml" : "src/fix.js";
fs.mkdirSync(path.join(dir, "src"), { recursive: true });
fs.writeFileSync(path.join(dir, target), mode === "flaky" && !retrying ? "broken" : "fixed");
fs.writeFileSync(arg("--result-file"), JSON.stringify({
  final_text: "ok", outcome: { status: "completed" },
  usage: { session: { input_tokens: 900, output_tokens: 100 } },
}));
`;

function fixture(mode = "good") {
  const root = mkdtempSync(join(tmpdir(), "moonlighter-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  writeFileSync(
    join(repo, "check.cjs"),
    `if (require("fs").readFileSync("src/fix.js", "utf8") !== "fixed") process.exit(1);`,
  );
  git("add", "-A");
  git("commit", "-m", "init");

  writeFileSync(join(root, "tirion.cjs"), FAKE_TIRION);
  writeFileSync(join(root, "guardrails.yaml"), `allowed_paths: ["src/**"]\npresets: { no_secrets: true }\n`);
  writeFileSync(
    join(root, "moonlighter.yaml"),
    JSON.stringify({
      repo,
      state_dir: join(root, "state"),
      awake: false,
      runs_dir: join(root, "runs"),
      test_command: "node check.cjs",
      tirion_command: [process.execPath, join(root, "tirion.cjs"), mode],
    }),
  );
  writeFileSync(
    join(root, "tasks.json"),
    JSON.stringify([
      { id: "t1", kind: "sonar-fix", title: "Fix t1", risk: "low", path: "src/fix.js", prompt: "fix it", value: 5, estimatedTokens: 1000 },
    ]),
  );

  const moonlighter = (command: string, killAt?: string) =>
    new Promise<{ code: number | null; output: string }>((resolve) => {
      const env: NodeJS.ProcessEnv = { ...process.env, NTFY_TOPIC: "" };
      if (killAt) {
        env.MOONLIGHTER_KILL_AT = killAt;
        env.MOONLIGHTER_KILL_MARKER = join(root, "killed");
      }
      const child = execFile(
        process.execPath,
        ["--import", tsx, cli, command, "--config", join(root, "moonlighter.yaml"), "--tasks", join(root, "tasks.json")],
        { env, cwd: root },
        (_error, stdout, stderr) => resolve({ code: child.exitCode, output: stdout + stderr }),
      );
    });

  const inspect = () => {
    const ledger = new Ledger(join(root, "state", "ledger.db"));
    try {
      const night = ledger.latestNight()!;
      const starts: Record<string, number> = {};
      for (const e of ledger.events(night.id)) {
        if (e.kind !== "step.start") continue;
        const step = e.detail.split(" ")[1]!;
        starts[step] = (starts[step] ?? 0) + 1;
      }
      return { night, starts, outcome: ledger.step<Outcome>(night.id, "t1", "record") };
    } finally {
      ledger.close();
    }
  };

  return { root, git, moonlighter, inspect };
}

const once = Object.fromEntries(STEPS.map((step) => [step, 1]));

describe.concurrent("pull the plug", () => {
  const points = STEPS.flatMap((step) => (["before", "during", "after"] as const).map((phase) => ({ step, phase })));

  it.each(points)("killed $phase $step: resumes, and no completed step runs twice", async ({ step, phase }) => {
    const f = fixture();
    const first = await f.moonlighter("night", `${step}:${phase}`);
    expect(first.code, first.output).not.toBe(0);
    expect(readFileSync(join(f.root, "killed"), "utf8")).toBe(`${step}:${phase}`);

    const second = await f.moonlighter("night");
    expect(second.code, second.output).toBe(0);
    expect(second.output).toContain("restarted after an interruption");

    const { night, starts, outcome } = f.inspect();
    expect(night.status).toBe("finished");
    expect(outcome?.status, second.output).toBe("done");
    // Only a step that was killed before its result was recorded may start a second time.
    expect(starts).toEqual(phase === "during" ? { ...once, [step]: 2 } : once);
  });
});

describe.concurrent("a night", () => {
  it("commits a verified change to its own branch and leaves main alone", async () => {
    const f = fixture();
    const main = f.git("rev-parse", "main");
    const result = await f.moonlighter("night");
    expect(result.code, result.output).toBe(0);
    const { night, outcome } = f.inspect();
    expect(outcome).toMatchObject({ status: "done", files: ["src/fix.js"], gate: { status: "not_run" } });
    expect(f.git("show", `moonlighter/${night.id}/t1:src/fix.js`)).toBe("fixed");
    expect(f.git("rev-parse", "main")).toBe(main);
  });

  it("sends a failed verification back to the worker once", async () => {
    const f = fixture("flaky");
    const result = await f.moonlighter("night");
    expect(result.code, result.output).toBe(0);
    const { starts, outcome } = f.inspect();
    expect(starts.retry).toBe(1);
    expect(outcome?.status).toBe("done");
  });

  it("blocks a change outside allowed_paths and makes no branch", async () => {
    const f = fixture("outside");
    const result = await f.moonlighter("night");
    expect(result.code, result.output).toBe(0);
    const { outcome } = f.inspect();
    expect(outcome?.status).toBe("blocked");
    expect(f.git("branch", "--list", "moonlighter/*")).toBe("");
  });

  it("the supervisor restarts a killed night by itself", async () => {
    const f = fixture();
    const result = await f.moonlighter("start", "verify:during");
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain("the night died");
    expect(result.output).toContain("resumed at step 4 of 7");
    expect(f.inspect().outcome?.status).toBe("done");
  });
});
