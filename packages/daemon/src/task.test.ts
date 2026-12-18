/**
 * In-process counterpart of crash.test.ts: runs whole nights through runNight/runTask against a real
 * git repo with a stand-in for Tirion, and checks each kind of outcome.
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
const retrying = arg("--prompt").includes("A previous attempt");
const write = (file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};
if (mode === "crash") { console.error("boom"); process.exit(1); }
if (mode.startsWith("outage")) {
  const counter = dir + ".attempts";
  const seen = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
  fs.writeFileSync(counter, String(seen + 1));
  if (mode === "outage-forever" || seen < 2) { console.error("error: This Claude plan is unavailable. Check the provider and try again."); process.exit(1); }
}
if (mode === "outside") write("deploy.yml", "x");
else if (mode === "tripwire") write("src/fix.js", "FAKE_PROD_DB_URL");
else if (mode === "bump") write("package.json", JSON.stringify({ dependencies: { x: "^2.0.0" } }));
else if (mode === "broken") write("src/fix.js", "broken");
else if (mode !== "noop") write("src/fix.js", mode === "flaky" && !retrying ? "broken" : "fixed");
fs.writeFileSync(arg("--result-file"), JSON.stringify({
  final_text: "ok", outcome: { status: "completed" },
  usage: { session: { input_tokens: 900, output_tokens: 100 } },
}));
`;

const TASK: Task = {
  id: "t1", kind: "sonar-fix", title: "Fix t1", risk: "low", path: "src/fix.js",
  prompt: "fix it", value: 5, estimatedTokens: 100,
};

function fixture(mode: string, extra: Record<string, unknown> = {}, testCommand = "node check.cjs") {
  const root = mkdtempSync(join(tmpdir(), "moonlighter-task-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "check.cjs"), `if (require("fs").readFileSync("src/fix.js", "utf8") !== "fixed") process.exit(1);`);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ dependencies: { x: "^1.0.0" } }));
  git("add", "-A");
  git("commit", "-m", "init");

  writeFileSync(join(root, "tirion.cjs"), FAKE_TIRION);
  writeFileSync(
    join(root, "guardrails.yaml"),
    [
      `allowed_paths: ["src/**"]`,
      `presets: { no_secrets: true }`,
      `custom: [{ id: no-major-bumps, deny_if: "package.json major version change", action: ask }]`,
      `tripwires: [{ env: FAKE_PROD_DB_URL }]`,
    ].join("\n"),
  );
  const configFile = join(root, "moonlighter.yaml");
  writeFileSync(
    configFile,
    JSON.stringify({
      repo,
      state_dir: join(root, "state"),
      awake: false,
      runs_dir: join(root, "runs"),
      test_command: testCommand,
      tirion_command: [process.execPath, join(root, "tirion.cjs"), mode],
      ...extra,
    }),
  );
  const config = loadConfig(configFile);

  const inspect = () => {
    const ledger = new Ledger(ledgerPath(config));
    try {
      const night = ledger.latestNight()!;
      return {
        night,
        outcome: ledger.step<Outcome>(night.id, "t1", "record"),
        kinds: ledger.events(night.id).map((e) => e.kind),
        events: ledger.events(night.id),
      };
    } finally {
      ledger.close();
    }
  };
  return { config, git, inspect };
}

async function night(mode: string, extra: Record<string, unknown> = {}, testCommand?: string) {
  const f = fixture(mode, extra, testCommand);
  const status = await runNight(f.config, { plan: async () => [TASK] });
  const seen = f.inspect();
  // Shown when an assertion fails, so a flaky night explains itself instead of just saying "finished".
  const why = JSON.stringify({ outcome: seen.outcome, events: seen.events.filter((e) => e.kind !== "step.start") });
  return { ...f, status, ...seen, why };
}

describe.concurrent("runTask outcomes", () => {
  it("passes: commits the verified change to its own branch and leaves main alone", async () => {
    const f = fixture("good");
    const main = f.git("rev-parse", "main");
    expect(await runNight(f.config, { plan: async () => [TASK] })).toBe("finished");
    const { night: n, outcome, kinds } = f.inspect();
    expect(outcome).toMatchObject({ status: "done", files: ["src/fix.js"], gate: { status: "not_run" } });
    expect(f.git("show", `moonlighter/${n.id}/t1:src/fix.js`)).toBe("fixed");
    expect(f.git("rev-parse", "main")).toBe(main);
    expect(kinds).not.toContain("retry");
  });

  it("waits out a provider outage and then finishes the task", async () => {
    const r = await night("outage", { provider_backoff_seconds: 0 });
    expect(r.outcome?.status).toBe("done");
    expect(r.kinds.filter((k) => k === "provider-wait")).toHaveLength(2);
    expect(r.kinds).not.toContain("retry");
  });

  it("gives up after the configured waits, without a pointless verification retry", async () => {
    const r = await night("outage-forever", { provider_backoff_seconds: 0, provider_retries: 2 });
    expect(r.outcome).toMatchObject({ status: "needs_you" });
    expect(r.outcome && "reason" in r.outcome && r.outcome.reason).toContain("plan is unavailable");
    expect(r.kinds.filter((k) => k === "provider-wait")).toHaveLength(2);
    expect(r.kinds).not.toContain("retry");
  });

  it("retries once when verification fails, then passes", async () => {
    const r = await night("flaky");
    expect(r.outcome?.status).toBe("done");
    expect(r.kinds.filter((k) => k === "retry")).toHaveLength(1);
  });

  it("asks for you when the retry fails too", async () => {
    const r = await night("broken");
    expect(r.status).toBe("finished");
    expect(r.outcome).toMatchObject({ status: "needs_you" });
    expect((r.outcome as { reason: string }).reason).toContain("Tests failed");
    expect(r.kinds.filter((k) => k === "retry")).toHaveLength(1);
  });

  it("does not retry once the budget is spent", async () => {
    const r = await night("broken", { budget_tokens: 500 });
    expect(r.outcome?.status).toBe("needs_you");
    expect(r.kinds).not.toContain("retry");
  });

  it("needs you when Tirion makes no changes", async () => {
    const r = await night("noop");
    expect((r.outcome as { reason: string }).reason, r.why).toContain("no changes");
    // It chose to do nothing, so asking it again would only cost tokens.
    expect(r.kinds).not.toContain("retry");
  });

  it("needs you when Tirion itself fails", async () => {
    const r = await night("crash");
    expect(r.outcome?.status).toBe("needs_you");
    expect((r.outcome as { reason: string }).reason).toContain("Tirion did not complete");
  });

  it("blocks a change outside allowed_paths and makes no branch", async () => {
    const r = await night("outside");
    expect(r.outcome).toMatchObject({ status: "blocked", violations: [{ rule: "allowed_paths" }] });
    expect(r.git("branch", "--list", "moonlighter/*")).toBe("");
  });

  it("needs you when a guardrail asks (major version bump)", async () => {
    const r = await night("bump");
    expect(r.outcome?.status).toBe("needs_you");
    expect((r.outcome as { reason: string }).reason).toContain("no-major-bumps");
  });

  it("stops the night at a tripwire", async () => {
    const r = await night("tripwire");
    expect(r.outcome?.status, r.why).toBe("tripwire");
    expect(r.status, r.why).toBe("tripwire");
    expect(r.night.status).toBe("tripwire");
    expect(r.kinds).toContain("tripwire");
  });

  it("fails a task whose tests time out", async () => {
    const r = await night("good", { task_timeout_minutes: 0.01 }, `node -e "setInterval(() => {}, 1000)"`);
    expect((r.outcome as { reason: string }).reason).toContain("timed out");
  });

  it("runs the setup command in the worktree before Tirion", async () => {
    const r = await night("good", { setup_command: `node -e "process.exit(0)"` });
    expect(r.outcome?.status, r.why).toBe("done");
  });

  it("closes the task out with an error when a step throws", async () => {
    const r = await night("good", { setup_command: `node -e "process.exit(1)"` });
    expect(r.status).toBe("finished");
    expect(r.outcome?.status).toBe("needs_you");
    expect((r.outcome as { reason: string }).reason).toContain("Stopped by an error");
    expect(r.kinds).toContain("error");
  });

  it("resumes a task that already has recorded steps", async () => {
    const f = fixture("good");
    const ledger = new Ledger(ledgerPath(f.config));
    const base = f.git("rev-parse", "main").trim();
    ledger.createNight({ id: "r1", startedAt: "2026-01-01T00:00:00.000Z", budgetTokens: 1_000_000, tasks: [TASK] });
    await ledger.once("r1", "t1", "plan", async () => ({ base, branch: "moonlighter/r1/t1" }));
    ledger.close();

    expect(await runNight(f.config, { plan: async () => [] })).toBe("finished");
    const { outcome, kinds } = f.inspect();
    expect(outcome?.status).toBe("done");
    expect(kinds).toContain("resume");
    expect(kinds).toContain("restart");
  });
});
