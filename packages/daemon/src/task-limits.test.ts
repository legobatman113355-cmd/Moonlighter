/**
 * The per-task limits through the real runTask: a hard token cap and the wall-clock cap, against a real git
 * repo with a stand-in for Tirion. No network.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, type Outcome, type Task } from "@moonlighter/agents";
import { Ledger } from "./ledger.ts";
import { ledgerPath, runNight } from "./night.ts";

process.env.NTFY_TOPIC = "";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
});

const FAKE_TIRION = `
const fs = require("node:fs"), path = require("node:path");
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const dir = arg("--cd"), mode = process.argv[2];
if (mode === "outage") {
  console.error("error: This Claude plan is unavailable. Check the provider and try again.");
  process.exit(1);
}
fs.mkdirSync(path.join(dir, "src"), { recursive: true });
fs.writeFileSync(path.join(dir, "src", "fix.js"), "fixed");
fs.writeFileSync(arg("--result-file"), JSON.stringify({
  final_text: "ok", outcome: { status: "completed" },
  usage: { session: { input_tokens: 900, output_tokens: 100 } },
}));
`;

function task(extra: Partial<Task>): Task {
  return { id: "t1", kind: "sonar-fix", title: "Fix t1", risk: "low", path: "src/fix.js", prompt: "fix it", value: 5, estimatedTokens: 100, ...extra };
}

function fixture(mode: string, extra: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "moonlighter-limits-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "check.cjs"), `if (require("fs").readFileSync("src/fix.js", "utf8") !== "fixed") process.exit(1);`);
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
      tirion_command: [process.execPath, join(root, "tirion.cjs"), mode],
      ...extra,
    }),
  );
  const config = loadConfig(configFile);
  const inspect = () => {
    const ledger = new Ledger(ledgerPath(config));
    try {
      const night = ledger.latestNight()!;
      return { outcome: ledger.step<Outcome>(night.id, "t1", "record"), events: ledger.events(night.id) };
    } finally {
      ledger.close();
    }
  };
  return { config, inspect };
}

describe.concurrent("per-task limits", () => {
  it("ends a task that spent more than its cap as needs you, and keeps nothing", async () => {
    const f = fixture("good");
    expect(await runNight(f.config, { plan: async () => [task({ capTokens: 500 })] })).toBe("finished");
    const { outcome, events } = f.inspect();
    expect(outcome).toMatchObject({ status: "needs_you" });
    expect(outcome && "reason" in outcome && outcome.reason).toContain("over budget: used 1000 tokens, more than the cap of 500");
    expect(events.map((e) => e.kind)).toContain("over-budget");
  });

  it("lets a task finish when it stays under its cap", async () => {
    const f = fixture("good");
    await runNight(f.config, { plan: async () => [task({ capTokens: 5000 })] });
    expect(f.inspect().outcome?.status).toBe("done");
  });

  it("parks a task stuck in a provider outage, retries it once, then needs you", async () => {
    const f = fixture("outage", { provider_backoff_seconds: 0.2, provider_retries: 1000 });
    expect(await runNight(f.config, { plan: async () => [task({})], wallClockMinutes: 0.01 })).toBe("finished");
    const { outcome, events } = f.inspect();
    const kinds = events.map((e) => e.kind);
    expect(kinds.filter((k) => k === "parked")).toHaveLength(2);
    expect(kinds.filter((k) => k === "parked-retry")).toHaveLength(1);
    expect(outcome).toMatchObject({ status: "needs_you" });
    expect(outcome && "reason" in outcome && outcome.reason).toMatch(/^parked:/);
  }, 30_000);
});
