import { describe, expect, it } from "vitest";
import { forecast, nextTask, overrunFactor, tokensFromChars } from "./index.ts";

const task = (id: string, value: number, estimatedTokens: number) => ({ id, value, estimatedTokens });

describe("forecast", () => {
  it("prefers value per token and reports the top-up", () => {
    const result = forecast([task("big", 10, 900), task("small", 5, 100), task("mid", 6, 300)], 500);
    expect(result.fits.map((t) => t.id)).toEqual(["small", "mid"]);
    expect(result.dropped.map((t) => t.id)).toEqual(["big"]);
    expect(result.topUpNeeded).toBe(800);
  });

  it("needs no top-up when everything fits", () => {
    expect(forecast([task("a", 1, 10)], 100).topUpNeeded).toBe(0);
  });
});

describe("re-forecasting", () => {
  it("scales up after an overrun but never down", () => {
    expect(overrunFactor([{ estimated: 100, actual: 300 }])).toBe(3);
    expect(overrunFactor([{ estimated: 100, actual: 10 }])).toBe(1);
    expect(overrunFactor([])).toBe(1);
  });

  it("stops starting tasks that no longer fit at the observed rate", () => {
    const remaining = [task("a", 5, 200)];
    expect(nextTask(remaining, 1000, 300, [])?.id).toBe("a");
    expect(nextTask(remaining, 1000, 300, [{ estimated: 100, actual: 400 }])).toBeNull();
  });
});

it("estimates tokens from characters", () => {
  expect(tokensFromChars(401)).toBe(101);
});
