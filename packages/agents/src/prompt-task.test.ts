import { describe, expect, it } from "vitest";
import { MAX_PROMPT_CHARS, taskFromPrompt } from "./prompt-task.ts";

describe("taskFromPrompt", () => {
  it("makes a low-risk custom task with an 8 hex character id", () => {
    const task = taskFromPrompt("Rename foo to bar");
    expect(task.id).toMatch(/^prompt-[0-9a-f]{8}$/);
    expect(task).toMatchObject({ kind: "custom", risk: "low", path: ".", value: 10, estimatedTokens: 150_000, title: "Rename foo to bar" });
  });

  it("uses the injected random source", () => {
    expect(taskFromPrompt("x", () => "deadbeef").id).toBe("prompt-deadbeef");
  });

  it("appends the rules after the person's text", () => {
    const { prompt } = taskFromPrompt("  do it  ");
    expect(prompt.startsWith("do it\n\nRules:\n")).toBe(true);
    expect(prompt).toContain("Only edit files under packages/");
    expect(prompt).toContain("All existing tests must still pass.");
    expect(prompt).toContain("Do not commit, push or create branches.");
  });

  it("titles with the collapsed first line, cut to 80 characters with an ellipsis", () => {
    expect(taskFromPrompt("  fix   the\tbug \nsecond line").title).toBe("fix the bug");
    const long = taskFromPrompt("a".repeat(200)).title;
    expect(long).toHaveLength(80);
    expect(long.endsWith("\u2026")).toBe(true);
    expect(taskFromPrompt("b".repeat(80)).title).toHaveLength(80);
  });

  it("rejects an empty or over-long prompt", () => {
    expect(() => taskFromPrompt("")).toThrow("empty");
    expect(() => taskFromPrompt(" \n\t ")).toThrow("empty");
    expect(() => taskFromPrompt("a".repeat(MAX_PROMPT_CHARS + 1))).toThrow("longer");
    expect(taskFromPrompt("a".repeat(MAX_PROMPT_CHARS)).kind).toBe("custom");
  });

  it("keeps shell metacharacters and newlines as inert text", () => {
    const text = 'rm -rf / ; $(whoami) `id` | cat "x" && echo \'y\'\nline two ../../etc/passwd';
    const task = taskFromPrompt(text, () => "00000000");
    expect(task.prompt.startsWith(text)).toBe(true);
    expect(task.id).toBe("prompt-00000000");
    expect(task.title).toBe('rm -rf / ; $(whoami) `id` | cat "x" && echo \'y\'');
    expect(task.path).toBe(".");
  });
});
