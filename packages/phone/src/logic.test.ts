import { describe, expect, it } from "vitest";

const path = "../public/logic.js";
const logic: any = await import(/* @vite-ignore */ path);
const { burnSeries, clampText, describeAge, formatTokens, parsePairHash, quietEvent, statusLabel, topupAction } = logic;

describe("formatTokens", () => {
  it("groups thousands and shortens millions", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1234)).toBe("1,234");
    expect(formatTokens(999_999)).toBe("999,999");
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(1_234_567)).toBe("1.2M");
    expect(formatTokens(25_000_000_000)).toBe("25000M");
  });
  it("handles negative, fractional and non-numbers", () => {
    expect(formatTokens(-1234)).toBe("-1,234");
    expect(formatTokens(-2_500_000)).toBe("-2.5M");
    expect(formatTokens(12.6)).toBe("13");
    for (const bad of [null, undefined, "5", Number.NaN, Infinity]) expect(formatTokens(bad)).toBe("\u2013");
  });
});

describe("parsePairHash", () => {
  it("returns the token", () => {
    expect(parsePairHash("#pair=abc_DEF-123")).toBe("abc_DEF-123");
    expect(parsePairHash("pair=abc")).toBe("abc");
  });
  it("returns null for anything else", () => {
    for (const bad of ["", "#", "#pair=", "#tonight", "#pair=a b", "#pair=a&x=1", "#xpair=abc", null, undefined, 5]) {
      expect(parsePairHash(bad)).toBeNull();
    }
  });
});

describe("statusLabel", () => {
  it("has text and an icon for every status, so colour is never the only signal", () => {
    for (const s of ["done", "needs_you", "failed", "running", "waiting", "finished", "stopped", "none"]) {
      const label = statusLabel(s);
      expect(label.text.length).toBeGreaterThan(0);
      expect(label.icon.length).toBeGreaterThan(0);
    }
    expect(statusLabel("needs_you").text).toBe("Needs you");
  });
  it("shows an unknown status as text", () => {
    expect(statusLabel("weird").text).toBe("weird");
    expect(statusLabel("toString").text).toBe("toString");
    expect(statusLabel(undefined).text).toBe("Unknown");
    expect(statusLabel("").text).toBe("Unknown");
  });
});

describe("burnSeries", () => {
  it("works with zero tasks and bad input", () => {
    expect(burnSeries({ budgetTokens: 1000, tasks: [] })).toEqual({ points: [], budget: 1000, max: 1000 });
    expect(burnSeries({})).toEqual({ points: [], budget: 0, max: 1 });
    expect(burnSeries(null)).toEqual({ points: [], budget: 0, max: 1 });
  });
  it("accumulates estimates and known actuals, and skips null actuals", () => {
    const s = burnSeries({
      budgetTokens: 500,
      tasks: [
        { id: "a", title: "A", estimatedTokens: 100, actualTokens: 120 },
        { id: "b", title: "B", estimatedTokens: 200, actualTokens: null },
        { id: "c", title: "C", estimatedTokens: 300, actualTokens: 50 },
      ],
    });
    expect(s.points.map((p: any) => p.estimate)).toEqual([100, 300, 600]);
    expect(s.points.map((p: any) => p.actual)).toEqual([120, null, 170]);
    expect(s.points[0].index).toBe(1);
    expect(s.max).toBe(600);
    expect(s.budget).toBe(500);
  });
  it("treats negative and non-finite figures as zero and copes with huge ones", () => {
    const s = burnSeries({ budgetTokens: -5, tasks: [{ estimatedTokens: -10, actualTokens: Number.NaN }, { estimatedTokens: 1e15, actualTokens: 1e15 }, null] });
    expect(s.budget).toBe(0);
    expect(s.points[0].estimate).toBe(0);
    expect(s.points[0].actual).toBeNull();
    expect(s.points[1].estimate).toBe(1e15);
    expect(s.points[2].id).toBe("");
    expect(s.max).toBe(1e15);
  });
});

describe("describeAge", () => {
  const now = Date.parse("2026-12-18T12:00:00Z");
  it("describes minutes, hours and days", () => {
    expect(describeAge("2026-12-18T11:59:59Z", now)).toBe("just now");
    expect(describeAge("2026-12-18T11:57:00Z", now)).toBe("3 min ago");
    expect(describeAge("2026-12-18T09:00:00Z", now)).toBe("3 h ago");
    expect(describeAge("2026-12-15T12:00:00Z", now)).toBe("3 d ago");
  });
  it("treats the future as just now and bad input as empty", () => {
    expect(describeAge("2026-12-19T12:00:00Z", now)).toBe("just now");
    for (const bad of ["nope", "", null, undefined, {}]) expect(describeAge(bad, now)).toBe("");
    expect(describeAge("2026-12-18T11:00:00Z", Number.NaN)).toBe("");
    expect(describeAge("2026-12-18T11:00:00Z")).not.toBe("");
  });
});

describe("topupAction", () => {
  const action = { label: "Approve 300", endpoint: "/api/topup", body: { tokens: 300 } };
  it("finds the top-up action", () => {
    expect(topupAction({ actions: [{ label: "x", endpoint: "/api/other", body: {} }, action] })).toBe(action);
  });
  it("rejects missing, wrong or malformed actions", () => {
    for (const item of [
      null,
      {},
      { actions: "no" },
      { actions: [] },
      { actions: [{ label: "x", endpoint: "/api/topup", body: { tokens: 0 } }] },
      { actions: [{ label: "x", endpoint: "/api/topup", body: { tokens: 1.5 } }] },
      { actions: [{ label: "x", endpoint: "/api/topup", body: { tokens: "9" } }] },
      { actions: [{ endpoint: "/api/topup", body: { tokens: 9 } }] },
      { actions: [null] },
    ]) {
      expect(topupAction(item)).toBeNull();
    }
  });
});

describe("quietEvent", () => {
  it("hides step.start and unknown kinds", () => {
    for (const kind of ["step.start", "noise", "", "toString", null, undefined]) expect(quietEvent(kind)).toBeNull();
  });
  it("shows outcomes, retries, waits, pauses, top-ups, stop and pull-the-plug", () => {
    for (const kind of ["error", "tripwire", "retry", "provider-wait", "power-pause", "topup-request", "topup", "stop", "pull-the-plug"]) {
      const view = quietEvent(kind);
      expect(view.text.length).toBeGreaterThan(0);
      expect(view.icon.length).toBeGreaterThan(0);
    }
  });
  it("never claims the crew acts on a note", () => {
    expect(quietEvent("instruction").text).toBe("Note saved in the report");
  });
});

describe("clampText", () => {
  it("cuts long text with an ellipsis and leaves short text alone", () => {
    expect(clampText("hello", 10)).toBe("hello");
    expect(clampText("hello", 5)).toBe("hello");
    expect(clampText("hello world", 5)).toBe("hell\u2026");
  });
  it("copes with odd input", () => {
    expect(clampText("abc", 0)).toBe("");
    expect(clampText("abc", -3)).toBe("");
    expect(clampText("abc", Number.NaN)).toBe("");
    expect(clampText(null, 5)).toBe("");
    expect(clampText(12345, 3)).toBe("12\u2026");
    expect(clampText("abc", 2.9)).toBe("a\u2026");
  });
});
