import { describe, expect, it } from "vitest";
import { cleanText } from "./sanitize.ts";

describe("cleanText", () => {
  it.each([
    ["see C:\\Users\\alice\\code\\a.ts now", "see ~\\code\\a.ts now"],
    ["see c:/Users/alice/code/a.ts", "see ~/code/a.ts"],
    ["open /home/bob/project/x", "open ~/project/x"],
    ["open /Users/carol/project/x", "open ~/project/x"],
    ["at 'C:\\Users\\Dave Smith\\x'", "at '~ Smith\\x'"],
    ["two /home/a and /Users/b done", "two ~ and ~ done"],
  ])("replaces a home path in %j", (input, expected) => {
    expect(cleanText(input, 200)).toBe(expected);
  });

  it("leaves other paths and lookalikes alone", () => {
    for (const text of ["/etc/hosts", "/homes/x", "/home/", "C:\\Windows\\x", "C:\\Users\\", "xC:\\Users\\a", "a/home/b", "C:Users"]) {
      expect(cleanText(text, 200)).toBe(text);
    }
  });

  it("collapses whitespace and trims", () => {
    expect(cleanText("  a \n\t b   c  ", 50)).toBe("a b c");
    expect(cleanText("   ", 50)).toBe("");
  });

  it("truncates with an ellipsis", () => {
    expect(cleanText("abcdefghij", 10)).toBe("abcdefghij");
    expect(cleanText("abcdefghijk", 10)).toBe("abcdefghi…");
    expect(cleanText("abc", 0)).toBe("");
  });

  it("stays fast on long and hostile input", () => {
    const started = Date.now();
    const inputs = [
      `${"/home/".repeat(200_000)}x`,
      `C:\\Users\\${"a".repeat(2_000_000)}`,
      " ".repeat(2_000_000),
      "a ".repeat(1_000_000),
      "C:\\Users\\".repeat(200_000),
    ];
    for (const input of inputs) expect(cleanText(input, 200).length).toBeLessThanOrEqual(200);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
