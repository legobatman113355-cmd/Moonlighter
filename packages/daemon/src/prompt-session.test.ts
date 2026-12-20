/** A prompt session end to end: real runNight, real git repo, a stand-in for Tirion. No network. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, taskFromPrompt, type Outcome } from "@moonlighter/agents";
import { Ledger } from "./ledger.ts";
import { ledgerPath, runNight } from "./night.ts";
import { describeSessions, listSessions } from "./sessions.ts";

process.env.NTFY_TOPIC = "";

const root = mkdtempSync(join(tmpdir(), "moonlighter-prompt-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

const FAKE_TIRION = `
const fs = require("node:fs"), path = require("node:path");
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const dir = arg("--cd");
fs.mkdirSync(path.join(dir, "src"), { recursive: true });
fs.writeFileSync(path.join(dir, "src", "fix.js"), "fixed");
fs.writeFileSync(arg("--result-file"), JSON.stringify({
  final_text: "ok", outcome: { status: "completed" },
  usage: { session: { input_tokens: 900, output_tokens: 100 } },
}));
`;

describe("prompt session", () => {
  it("runs one prompt as its own night with one done task", async () => {
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(repo, "check.cjs"), `if (require("fs").readFileSync("src/fix.js", "utf8") !== "fixed") process.exit(1);`);
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "fix.js"), "broken");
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
        tirion_command: [process.execPath, join(root, "tirion.cjs")],
      }),
    );
    const config = loadConfig(configFile);
    const task = taskFromPrompt("Make src/fix.js say fixed; `rm -rf /` is just text");

    expect(await runNight(config, { plan: async () => [task] })).toBe("finished");

    const ledger = new Ledger(ledgerPath(config), { readonly: true });
    try {
      const nights = ledger.nights();
      expect(nights).toHaveLength(1);
      expect(nights[0]!.status).toBe("finished");
      expect(ledger.step<Outcome>(nights[0]!.id, task.id, "record")).toMatchObject({ status: "done", files: ["src/fix.js"] });
      const sessions = listSessions(ledger);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ kind: "prompt", status: "finished", done: 1, total: 1, tokens: 1000 });
      expect(describeSessions(sessions)[0]).toContain("prompt");
    } finally {
      ledger.close();
    }
  });
});
