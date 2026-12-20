import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { quotaWaitSeconds, runTirion } from "./worker.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-worker-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

const script = join(root, "fake.cjs");
writeFileSync(
  script,
  `
const fs = require("node:fs");
const mode = process.argv[2];
const file = process.argv[process.argv.indexOf("--result-file") + 1];
if (mode === "report") fs.writeFileSync(file, JSON.stringify({ final_text: " done ", usage: { session: { input_tokens: 7, output_tokens: 3 } } }));
if (mode === "incomplete") fs.writeFileSync(file, JSON.stringify({ final_text: "gave up", outcome: { status: "failed" } }));
if (mode === "plain") console.log("hello");
if (mode === "outage") { console.error("error: This Claude plan is unavailable. Try again."); process.exit(1); }
if (mode === "lost") process.exit(75);
if (mode === "outage-after-work") { fs.writeFileSync(file, JSON.stringify({ final_text: "x", outcome: { status: "failed" }, tools: { calls: 3 } })); console.error("server error"); process.exit(1); }
if (mode === "echo") fs.writeFileSync(file, JSON.stringify({ final_text: process.argv[process.argv.indexOf("--prompt") + 1] }));
if (mode === "incomplete-after-work") { fs.writeFileSync(file, JSON.stringify({ final_text: "edited, but npm test failed", outcome: { status: "incomplete", reason: "recovery_exhausted" }, incomplete: { had_tool_successes: true } })); process.exit(1); }
if (mode === "incomplete-no-work") { fs.writeFileSync(file, JSON.stringify({ final_text: "nothing", outcome: { status: "incomplete" }, incomplete: { had_tool_successes: false } })); process.exit(1); }
if (mode === "provider-died") { console.error("error: provider stream failed: Claude Code stopped before it answered · try again"); process.exit(1); }
if (mode === "provider-died-edited") { fs.writeFileSync("edited.txt", "x"); console.error("error: provider stream failed: Claude Code stopped before it answered"); process.exit(1); }
if (mode === "quota") { console.error("error: quota exhausted; resets in 2h 22m (2026-12-19 22:10)"); process.exit(1); }
if (mode === "fail") { console.error("boom"); process.exit(1); }
`,
);

const config = (...tirionCommand: string[]) => ({ tirionCommand, taskTimeoutMinutes: 1 }) as unknown as Config;
const call = (mode: string) =>
  runTirion(config(process.execPath, script, mode), {
    worktree: root, prompt: "do it", resultFile: join(root, "result.json"), pidFile: join(root, "w.pid"),
  });

describe("runTirion", () => {
  it("refuses an empty command", async () => {
    await expect(
      runTirion(config(), { worktree: root, prompt: "p", resultFile: join(root, "r.json"), pidFile: join(root, "p.pid") }),
    ).rejects.toThrow("tirion_command is empty");
  });

  it("uses the reported token usage and final text", async () => {
    expect(await call("report")).toEqual({ ok: true, summary: "done", tokens: 10, tokensEstimated: false });
  });

  it("falls back to stdout and estimated tokens without a result file", async () => {
    const result = await call("plain");
    expect(result).toMatchObject({ ok: true, summary: "hello", tokensEstimated: true });
    expect(result.tokens).toBeGreaterThan(0);
  });

  it("is not ok when the reported outcome is not completed", async () => {
    const result = await call("incomplete");
    expect(result.ok).toBe(false);
    expect(result.summary).toContain("gave up");
  });

  it("hands an incomplete run that changed things to the Verifier", async () => {
    // Tirion's own check failed (its shell could not run the tests), which says nothing about the code.
    expect(await call("incomplete-after-work")).toMatchObject({ ok: true, summary: "edited, but npm test failed" });
  });

  it("does not hand over an incomplete run that did nothing", async () => {
    expect((await call("incomplete-no-work")).ok).toBe(false);
  });

  it("tells Tirion how the tests are run", async () => {
    const withTests = { tirionCommand: [process.execPath, script, "echo"], taskTimeoutMinutes: 1, testCommand: "npm test" } as unknown as Config;
    const result = await runTirion(withTests, {
      worktree: root, prompt: "do it", resultFile: join(root, "echo.json"), pidFile: join(root, "e.pid"),
    });
    expect(result.summary).toContain("do it");
    expect(result.summary).toContain("The tests are run with: npm test");
  });

  it("calls a failure before any work transient, so it can be waited out", async () => {
    expect(await call("outage")).toMatchObject({ ok: false, transient: true });
    expect(await call("lost")).toMatchObject({ ok: false, transient: true });
  });

  it("does not call a failure transient once Tirion has done work, or for an ordinary crash", async () => {
    expect((await call("outage-after-work")).transient).toBeUndefined();
    expect((await call("fail")).transient).toBeUndefined();
    expect((await call("report")).transient).toBeUndefined();
  });

  describe("when the provider dies at the end of a run", () => {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const inRepo = (mode: string) =>
      runTirion(config(process.execPath, script, mode), {
        worktree: repo, prompt: "do it", resultFile: join(root, "result2.json"), pidFile: join(root, "w2.pid"),
      });

    it("hands the edited files to the Verifier instead of throwing the work away", async () => {
      const result = await inRepo("provider-died-edited");
      expect(result.ok).toBe(true);
      expect(result.summary).toContain("changes go to verification");
      expect(result.transient).toBeUndefined();
      rmSync(join(repo, "edited.txt"), { force: true });
    });

    it("waits and tries again when nothing was edited", async () => {
      const result = await inRepo("provider-died");
      expect(result).toMatchObject({ ok: false, transient: true });
    });

    it("does not hand anything over when the folder is not a git worktree", async () => {
      const result = await call("provider-died");
      expect(result.ok).toBe(false);
    });
  });

  describe("when the provider quota is used up", () => {
    it.each([
      ["error: quota exhausted; resets in 2h 22m (2026-12-19 22:10)", 2 * 3600 + 22 * 60 + 120],
      ["quota exhausted; resets in 45m", 45 * 60 + 120],
      ["Quota exhausted; resets in 3h", 3 * 3600 + 120],
      ["quota exhausted", 600],
      ["quota exhausted; resets in 1m", 600],
      ["quota exhausted; resets in 30h", 12 * 3600],
    ])("waits for the reset: %s", (text, seconds) => {
      expect(quotaWaitSeconds(text)).toBe(seconds);
    });

    it("ignores other failures", () => {
      expect(quotaWaitSeconds("server error")).toBeNull();
      expect(quotaWaitSeconds("")).toBeNull();
    });

    it("marks the run transient with the time to wait", async () => {
      const result = await call("quota");
      expect(result).toMatchObject({ ok: false, transient: true, quotaWaitSeconds: 2 * 3600 + 22 * 60 + 120 });
    });
  });

  it("is not ok on a non-zero exit and keeps stderr", async () => {
    const result = await call("fail");
    expect(result.ok).toBe(false);
    expect(result.summary).toContain("boom");
  });
});
