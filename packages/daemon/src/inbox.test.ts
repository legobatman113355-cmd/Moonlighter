import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { inboxDir, postApproval, postToInbox, requestTopup, takeInbox } from "./inbox.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-inbox-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

let n = 0;
const dir = () => {
  const d = join(root, `i${n++}`);
  mkdirSync(d);
  return d;
};

const topup = (tokens: number, at = "2026-01-01T00:00:00.000Z") => ({ type: "topup" as const, tokens, at });

describe("inbox", () => {
  it("is empty without an inbox directory", () => {
    expect(takeInbox(dir())).toEqual([]);
  });

  it("posts a message and takes it once", () => {
    const d = dir();
    const file = postToInbox(d, topup(500));
    expect(file.startsWith(inboxDir(d))).toBe(true);
    expect(basename(file)).toMatch(/^\d+-\d{8}-[0-9a-f]+\.json$/);
    expect(takeInbox(d)).toEqual([topup(500)]);
    expect(existsSync(file)).toBe(false);
    expect(takeInbox(d)).toEqual([]);
  });

  it("leaves no temp file behind", () => {
    const d = dir();
    postToInbox(d, topup(1));
    postToInbox(d, topup(2));
    expect(readdirSync(inboxDir(d)).filter((f) => !f.endsWith(".json"))).toEqual([]);
  });

  it("returns messages oldest first", () => {
    const d = dir();
    mkdirSync(inboxDir(d));
    writeFileSync(join(inboxDir(d), "1000-b.json"), JSON.stringify(topup(2)));
    writeFileSync(join(inboxDir(d), "999-a.json"), JSON.stringify(topup(1)));
    writeFileSync(join(inboxDir(d), "1000-a.json"), JSON.stringify(topup(3)));
    expect(takeInbox(d, ["topup"]).map((m) => m.tokens)).toEqual([1, 3, 2]);
    expect(readdirSync(inboxDir(d))).toEqual([]);
  });

  it("deletes and ignores invalid or unreadable messages", () => {
    const d = dir();
    mkdirSync(inboxDir(d));
    const bad: [string, string][] = [
      ["1-garbage.json", "not json"],
      ["2-null.json", "null"],
      ["3-zero.json", JSON.stringify(topup(0))],
      ["4-negative.json", JSON.stringify(topup(-5))],
      ["5-fraction.json", JSON.stringify(topup(1.5))],
      ["6-string.json", JSON.stringify({ type: "topup", tokens: "100", at: "x" })],
      ["7-type.json", JSON.stringify({ type: "other", tokens: 100, at: "x" })],
      ["8-at.json", JSON.stringify({ type: "topup", tokens: 100 })],
    ];
    for (const [name, text] of bad) writeFileSync(join(inboxDir(d), name), text);
    mkdirSync(join(inboxDir(d), "9-directory.json")); // cannot be read as a file
    writeFileSync(join(inboxDir(d), "10-good.json"), JSON.stringify(topup(42)));
    expect(takeInbox(d)).toEqual([topup(42)]);
    expect(readdirSync(inboxDir(d))).toEqual([]);
  });

  it("does not touch a half-written temp file", () => {
    const d = dir();
    mkdirSync(inboxDir(d));
    writeFileSync(join(inboxDir(d), "1-x.json.tmp"), "{");
    expect(takeInbox(d)).toEqual([]);
    expect(readdirSync(inboxDir(d))).toEqual(["1-x.json.tmp"]);
  });
});

describe("requestTopup", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects %s tokens", (tokens) => {
    const d = dir();
    expect(requestTopup(d, tokens, { force: true })).toMatchObject({ ok: false, message: expect.stringContaining("positive whole number") });
    expect(takeInbox(d)).toEqual([]);
  });

  it("refuses when no night is running, unless forced", () => {
    const d = dir();
    const refused = requestTopup(d, 100);
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("No Moonlighter night is running") });
    expect(takeInbox(d)).toEqual([]);
    expect(requestTopup(d, 100, { force: true }).ok).toBe(true);
    expect(takeInbox(d, ["topup"]).map((m) => m.tokens)).toEqual([100]);
  });

  it("posts to the inbox while a night is running", () => {
    const d = dir();
    writeFileSync(join(d, "daemon.lock"), String(process.pid));
    expect(requestTopup(d, 250)).toEqual({ ok: true, message: "Top-up of 250 tokens sent. The daemon applies it between tasks." });
    expect(takeInbox(d)).toMatchObject([{ type: "topup", tokens: 250 }]);
  });
});

describe("inbox order", () => {
  it("keeps messages posted in the same millisecond in the order they were posted", () => {
    const d = mkdtempSync(join(tmpdir(), "moonlighter-inbox-order-"));
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const sent = Array.from({ length: 30 }, (_, i) => i + 1);
      for (const tokens of sent) postToInbox(d, topup(tokens));
      expect(takeInbox(d, ["topup"]).map((m) => m.tokens)).toEqual(sent);
    } finally {
      now.mockRestore();
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("approval messages", () => {
  const at = "2026-01-01T00:00:00.000Z";

  it("round-trips an approval and a rejection", () => {
    const d = dir();
    postApproval(d, "stage-1", "approve", at);
    postToInbox(d, { type: "approval", stage: "M2", decision: "reject", at });
    expect(takeInbox(d)).toEqual([
      { type: "approval", stage: "stage-1", decision: "approve", at },
      { type: "approval", stage: "M2", decision: "reject", at },
    ]);
  });

  it("accepts a stage of 1 to 40 characters", () => {
    const d = dir();
    postApproval(d, "a", "approve", at);
    postApproval(d, "b".repeat(40), "reject", at);
    expect(takeInbox(d, ["approval"]).map((m) => m.stage.length)).toEqual([1, 40]);
  });

  it("deletes invalid approvals", () => {
    const d = dir();
    mkdirSync(inboxDir(d));
    const good = { type: "approval", stage: "s1", decision: "approve", at };
    const bad = [
      { ...good, stage: "" },
      { ...good, stage: "a".repeat(41) },
      { ...good, stage: "bad stage" },
      { ...good, stage: "../x" },
      { ...good, stage: 4 },
      { ...good, decision: "maybe" },
      { ...good, decision: undefined },
      { ...good, at: undefined },
    ];
    bad.forEach((m, i) => writeFileSync(join(inboxDir(d), `${i + 1}-bad.json`), JSON.stringify(m)));
    writeFileSync(join(inboxDir(d), "9-ok.json"), JSON.stringify(good));
    expect(takeInbox(d)).toEqual([good]);
    expect(readdirSync(inboxDir(d))).toEqual([]);
  });

  it("leaves an approval for its own consumer", () => {
    const d = dir();
    postApproval(d, "s1", "approve", at);
    expect(takeInbox(d, ["topup", "instruction"])).toEqual([]);
    expect(readdirSync(inboxDir(d))).toHaveLength(1);
    expect(takeInbox(d, ["approval"])).toHaveLength(1);
  });
});

describe("instruction messages and the type filter", () => {
  const instruction = (text: string, kind: "instruction" | "goal" = "instruction") => ({
    type: "instruction" as const,
    kind,
    text,
    at: "2026-01-01T00:00:00.000Z",
  });

  it("round-trips an instruction and a goal", () => {
    const d = dir();
    postToInbox(d, instruction("do x"));
    postToInbox(d, instruction("be great", "goal"));
    expect(takeInbox(d)).toEqual([instruction("do x"), instruction("be great", "goal")]);
  });

  it("deletes invalid instructions", () => {
    const d = dir();
    mkdirSync(inboxDir(d));
    const bad = [
      { ...instruction("x"), text: "" },
      { ...instruction("x"), text: "a".repeat(2001) },
      { ...instruction("x"), kind: "wish" },
      { ...instruction("x"), text: 5 },
      { ...instruction("x"), at: undefined },
    ];
    bad.forEach((m, i) => writeFileSync(join(inboxDir(d), `${i + 1}-bad.json`), JSON.stringify(m)));
    writeFileSync(join(inboxDir(d), "9-ok.json"), JSON.stringify(instruction("a".repeat(2000))));
    expect(takeInbox(d)).toHaveLength(1);
    expect(readdirSync(inboxDir(d))).toEqual([]);
  });

  it("takes only the requested types and leaves the rest in place, in order", () => {
    const d = dir();
    postToInbox(d, topup(1));
    postToInbox(d, instruction("one"));
    postToInbox(d, topup(2));
    postToInbox(d, instruction("two"));
    expect(takeInbox(d, ["topup"]).map((m) => m.type)).toEqual(["topup", "topup"]);
    expect(readdirSync(inboxDir(d))).toHaveLength(2);
    expect(takeInbox(d, ["topup"])).toEqual([]);
    expect(takeInbox(d, ["instruction"]).map((m) => m.text)).toEqual(["one", "two"]);
    expect(readdirSync(inboxDir(d))).toEqual([]);
  });

  it("round-trips a task message and leaves it for its own consumer", () => {
    const d = dir();
    const task = { type: "task" as const, text: "fix the build", at: "2026-01-01T00:00:00.000Z" };
    postToInbox(d, task);
    postToInbox(d, topup(5));
    expect(takeInbox(d, ["topup", "instruction"])).toEqual([topup(5)]);
    expect(readdirSync(inboxDir(d))).toHaveLength(1);
    expect(takeInbox(d, ["task"])).toEqual([task]);
    expect(readdirSync(inboxDir(d))).toEqual([]);
  });

  it("deletes invalid task messages", () => {
    const d = dir();
    mkdirSync(inboxDir(d));
    const at = "2026-01-01T00:00:00.000Z";
    const bad = [
      { type: "task", text: "", at },
      { type: "task", text: "a".repeat(2001), at },
      { type: "task", text: 5, at },
      { type: "task", text: "x" },
    ];
    bad.forEach((m, i) => writeFileSync(join(inboxDir(d), `${i + 1}-bad.json`), JSON.stringify(m)));
    writeFileSync(join(inboxDir(d), "9-ok.json"), JSON.stringify({ type: "task", text: "a".repeat(2000), at }));
    expect(takeInbox(d)).toHaveLength(1);
    expect(readdirSync(inboxDir(d))).toEqual([]);
  });

  it("still deletes invalid files when filtering", () => {
    const d = dir();
    mkdirSync(inboxDir(d));
    writeFileSync(join(inboxDir(d), "1-garbage.json"), "nope");
    postToInbox(d, instruction("keep"));
    expect(takeInbox(d, ["topup"])).toEqual([]);
    expect(readdirSync(inboxDir(d))).toHaveLength(1);
  });
});
