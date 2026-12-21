import { describe, expect, it } from "vitest";
import { BUDGET_CAP_FACTOR, estimateMilestoneTokens, milestoneCap } from "./milestones.ts";

const make = (acceptance: string[], body = "", title = "T") => ({ title, body, acceptance });

describe("estimateMilestoneTokens", () => {
  it("never goes below the minimum for a tiny milestone", () => {
    expect(estimateMilestoneTokens(make([]))).toBe(150_000);
  });

  it("follows the documented formula: 100,000 + 40,000 per acceptance line + 40 per character", () => {
    const body = "x".repeat(1000);
    const acceptance = ["a".repeat(10), "b".repeat(10)];
    const chars = 1 + 1000 + 20;
    expect(estimateMilestoneTokens(make(acceptance, body))).toBe(Math.ceil((100_000 + 2 * 40_000 + 40 * chars) / 1000) * 1000);
  });

  it("grows with more acceptance lines and with more text", () => {
    const small = estimateMilestoneTokens(make(["one"], "short"));
    const moreLines = estimateMilestoneTokens(make(["one", "two", "three"], "short"));
    const moreText = estimateMilestoneTokens(make(["one"], "long ".repeat(400)));
    expect(moreLines).toBeGreaterThan(small);
    expect(moreText).toBeGreaterThan(small);
  });

  it("stops at the maximum and rounds up to a thousand", () => {
    expect(estimateMilestoneTokens(make(Array.from({ length: 40 }, () => "check"), "y".repeat(50_000)))).toBe(800_000);
    expect(estimateMilestoneTokens(make(["a"], "b".repeat(7)))).toBe(150_000);
    expect(estimateMilestoneTokens(make(["a", "b", "c"], "z".repeat(33))) % 1000).toBe(0);
  });
});

describe("milestoneCap", () => {
  it("is twice the estimate", () => {
    expect(BUDGET_CAP_FACTOR).toBe(2);
    expect(milestoneCap(200_000)).toBe(400_000);
  });
});
