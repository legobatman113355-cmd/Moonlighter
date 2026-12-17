import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Config } from "./config.ts";
import { runTirion } from "./worker.ts";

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

  it("is not ok on a non-zero exit and keeps stderr", async () => {
    const result = await call("fail");
    expect(result.ok).toBe(false);
    expect(result.summary).toContain("boom");
  });
});
