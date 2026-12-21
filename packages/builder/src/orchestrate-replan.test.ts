/**
 * Replans from the phone acting on a running night: a real night with a fake Tirion in a temporary git
 * repository. The fake Tirion posts inbox messages while it works, as the phone would. Nothing here reaches a real service.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@moonlighter/agents";
import { Ledger, ledgerPath, postToInbox, runNight } from "@moonlighter/daemon";
import type { runIntegration } from "./integrate.ts";
import { readReplans } from "./live-replan.ts";
import { runBuild } from "./orchestrate.ts";

process.env.NTFY_TOPIC = "";
process.env.GIT_AUTHOR_NAME = "Test";
process.env.GIT_AUTHOR_EMAIL = "test@example.invalid";
process.env.GIT_COMMITTER_NAME = "Test";
process.env.GIT_COMMITTER_EMAIL = "test@example.invalid";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
});

// Writes the file named after "write" in the prompt. "BREAK" in the prompt breaks it until a post sets `heal`.
// posts.json lists inbox messages to post on the Nth call, as the phone would while the night runs.
const FAKE_TIRION = `
const fs = require("node:fs"), path = require("node:path");
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const dir = arg("--cd");
const prompt = arg("--prompt");
const counter = path.join(__dirname, "calls");
const call = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0) + 1;
fs.writeFileSync(counter, String(call));
const target = prompt.split(/\\s+/).filter((word, i, words) => words[i - 1] === "write")[0];
const file = path.join(dir, target);
fs.mkdirSync(path.dirname(file), { recursive: true });
const healed = fs.existsSync(path.join(__dirname, "healed"));
fs.writeFileSync(file, prompt.includes("BREAK") && !healed ? "broken" : "built " + target);
const postsFile = path.join(__dirname, "posts.json");
const posts = fs.existsSync(postsFile) ? JSON.parse(fs.readFileSync(postsFile, "utf8")) : [];
for (const post of posts.filter((p) => p.call === call)) {
  const inbox = path.join(__dirname, "state", "inbox");
  fs.mkdirSync(inbox, { recursive: true });
  const message = { type: "instruction", kind: "instruction", text: post.text, at: new Date().toISOString() };
  if (post.device) message.device = post.device;
  fs.writeFileSync(path.join(inbox, Date.now() + "-" + String(call).padStart(8, "0") + "-" + post.name + ".json"), JSON.stringify(message));
  if (post.heal) fs.writeFileSync(path.join(__dirname, "healed"), "1");
}
fs.writeFileSync(arg("--result-file"), JSON.stringify({
  final_text: "ok", outcome: { status: "completed" },
  usage: { session: { input_tokens: 900, output_tokens: 100 } },
}));
`;

const CHECK = 'node -e "process.exit(0)"';

function planText(secondBody = "write src/m2.js"): string {
  const milestone = (id: string, title: string, depends: string, body: string): string[] => [
    `### ${id} ${title} (area: backend)`,
    `Depends on: ${depends}`,
    body,
    "Acceptance:",
    `- \`${CHECK}\` passes`,
  ];
  return [
    "---",
    "name: Todo app",
    "stack:",
    "  backend: node-express",
    "deploy:",
    "  backend: render",
    "---",
    "## Schema",
    "todos(id, title)",
    "## Milestones",
    ...milestone("M1", "One", "none", "write src/m1.js"),
    ...milestone("M2", "Two", "M1", secondBody),
    ...milestone("M3", "Three", "M2", "write src/m3.js"),
    "## Smoke tests",
    "- GET {BACKEND_URL}/health returns 200",
    "",
  ].join("\n");
}

interface Post {
  call: number;
  name: string;
  text: string;
  device?: string;
  heal?: boolean;
}

function fixture(posts: Post[]) {
  const root = mkdtempSync(join(tmpdir(), "moonlighter-replan-build-"));
  roots.push(root);
  const repo = join(root, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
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
  writeFileSync(join(root, "tirion.cjs"), FAKE_TIRION);
  writeFileSync(join(root, "posts.json"), JSON.stringify(posts));
  writeFileSync(join(root, "guardrails.yaml"), ["profile: build", `allowed_paths: ["src/**"]`, "presets: { no_secrets: true }"].join("\n"));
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
  writeFileSync(planFile, planText());
  const calls = (): number => Number(readFileSync(join(root, "calls"), "utf8"));
  const withLedger = <T>(read: (ledger: Ledger, night: string) => T): T => {
    const ledger = new Ledger(ledgerPath(config));
    try {
      return read(ledger, ledger.latestNight()?.id ?? "");
    } finally {
      ledger.close();
    }
  };
  const files = (): string[] => {
    const night = withLedger((_ledger, id) => id);
    return git("ls-tree", "-r", "--name-only", `moonlighter/${night}/build`).split("\n");
  };
  return { root, config, git, planFile, calls, withLedger, files };
}

const integrate = () => vi.fn<typeof runIntegration>(async () => ({ ok: true, rounds: 0, failures: [], ports: {} }));
const reportOf = (file: string | null): string => readFileSync(file ?? "", "utf8");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const SLOW = 120_000;

describe("replans act on the running night", () => {
  it("skips a milestone and its dependants mid-night, keeps the finished one, and names the device", async () => {
    const f = fixture([{ call: 1, name: "a", text: "skip M2", device: "Tom's phone" }]);
    const outcome = await runBuild(f.config, { planFile: f.planFile, deploy: false }, { integrate: integrate() });
    expect(f.calls()).toBe(1);
    const reasons = f.withLedger((ledger, id) => ledger.events(id).filter((e) => e.kind === "skipped").map((e) => e.detail));
    expect(reasons).toEqual(["m-m2: skipped: removed by a plan change", "m-m3: skipped: removed by a plan change"]);
    const report = reportOf(outcome.reportFile);
    expect(report).toContain("M1 One: done");
    expect(report).toContain("Applied (plan v2) from Tom's phone");
  }, SLOW);

  it("runs a failed milestone again after a retry and leaves the finished one alone", async () => {
    const f = fixture([{ call: 3, name: "r", text: "retry M2", heal: true }]);
    writeFileSync(f.planFile, planText("write src/m2.js BREAK"));
    const outcome = await runBuild(f.config, { planFile: f.planFile, deploy: false }, { integrate: integrate() });
    expect(f.files()).toEqual(expect.arrayContaining(["src/m1.js", "src/m2.js", "src/m3.js"]));
    const report = reportOf(outcome.reportFile);
    expect(report).toContain("M2 Two: done");
    expect(report).toContain("M3 Three: done");
    expect(report).toContain('Applied (plan v2): "retry M2"');
    expect(f.git("rev-list", "--count", `main..moonlighter/${f.withLedger((_l, id) => id)}/build`)).toBe("3");
  }, SLOW);

  it("holds the night on pause and carries on after resume", async () => {
    const f = fixture([{ call: 1, name: "p", text: "pause" }]);
    const resumer = (async (): Promise<void> => {
      for (let waited = 0; waited < 90_000; waited += 100) {
        const paused = existsSync(ledgerPath(f.config)) && f.withLedger((ledger, id) => ledger.events(id).some((e) => e.kind === "paused"));
        if (paused) {
          expect(f.calls()).toBe(1);
          postToInbox(f.config.stateDir, { type: "instruction", kind: "instruction", text: "resume", at: new Date().toISOString() });
          return;
        }
        await sleep(100);
      }
    })();
    const outcome = await runBuild(f.config, { planFile: f.planFile, deploy: false, pausePollMs: 100 }, { integrate: integrate() });
    await resumer;
    expect(f.calls()).toBe(3);
    const kinds = f.withLedger((ledger, id) => ledger.events(id).map((e) => e.kind));
    expect(kinds).toEqual(expect.arrayContaining(["paused", "unpaused"]));
    expect(reportOf(outcome.reportFile)).toContain("M3 Three: done");
  }, SLOW);

  it("lists an added milestone, a rejected command and a note, and builds the rest as planned", async () => {
    const f = fixture([
      { call: 1, name: "a", text: "add milestone: search" },
      { call: 2, name: "b", text: "skip M1" },
      { call: 2, name: "c", text: "please make it blue" },
    ]);
    const outcome = await runBuild(f.config, { planFile: f.planFile, deploy: false }, { integrate: integrate() });
    expect(f.files()).toEqual(expect.arrayContaining(["src/m1.js", "src/m2.js", "src/m3.js"]));
    const report = reportOf(outcome.reportFile);
    expect(report).toContain("Proposed milestone, not built (no acceptance checks yet): search");
    expect(report).toContain('Rejected: "skip M1"');
    expect(report).toContain('Ignored: "please make it blue"');
    expect(report).toContain("M1 One: done");
  }, SLOW);

  it("applies a message once when the same inbox file is handed over again", async () => {
    const f = fixture([{ call: 1, name: "a", text: "skip M3" }]);
    const twice: typeof runNight = (config, options) => {
      const replan = options.replan;
      if (replan === undefined) return runNight(config, options);
      return runNight(config, { ...options, replan: (input) => (replan(input), replan(input)) });
    };
    await runBuild(f.config, { planFile: f.planFile, deploy: false }, { integrate: integrate(), runNight: twice });
    const counts = f.withLedger((ledger, id) => ({
      records: readReplans(ledger, id).length,
      events: ledger.events(id).filter((e) => e.kind === "replan").length,
    }));
    expect(counts).toEqual({ records: 1, events: 1 });
    expect(f.calls()).toBe(2);
  }, SLOW);
});
