import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadVault, redact, VAULT_NAMES } from "./vault.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vault-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(content: string): string {
  const file = join(dir, "vault.json");
  writeFileSync(file, content);
  return file;
}

describe("loadVault", () => {
  it("loads names and values", () => {
    const vault = loadVault(write(JSON.stringify({ VERCEL_TOKEN: "test-token-1234567890" })));
    expect(vault).toEqual({ VERCEL_TOKEN: "test-token-1234567890" });
  });

  it("fails clearly when the file is missing", () => {
    expect(() => loadVault(join(dir, "nope.json"))).toThrow(/could not be read/);
  });

  it("fails on unparsable JSON without echoing the content", () => {
    const file = write("{ test-token-1234567890");
    expect(() => loadVault(file)).toThrow(/not valid JSON/);
    expect(() => loadVault(file)).not.toThrow(/test-token-1234567890/);
  });

  it.each([[{ A: "" }], [{ A: 5 }], [["x"]], [null]])("rejects %j", (value) => {
    const file = write(JSON.stringify(value));
    expect(() => loadVault(file)).toThrow(/vault/);
  });

  it("does not put a value in the error for a bad entry", () => {
    const file = write(JSON.stringify({ GOOD: "test-token-1234567890", BAD: 12345678 }));
    expect(() => loadVault(file)).toThrow("BAD");
    expect(() => loadVault(file)).not.toThrow(/test-token-1234567890/);
  });
});

describe("redact", () => {
  it("replaces secrets of 8 or more characters everywhere", () => {
    const text = "a test-token-1234567890 b test-token-1234567890";
    expect(redact(text, ["test-token-1234567890"])).toBe("a [redacted] b [redacted]");
  });

  it("accepts a record and leaves short values alone", () => {
    expect(redact("short abcdefgh", { A: "short", B: "abcdefgh" })).toBe("short [redacted]");
  });

  it("redacts the longer secret first when one contains another", () => {
    expect(redact("xx-abcdefgh-longer-xx", ["abcdefgh", "abcdefgh-longer"])).toBe("xx-[redacted]-xx");
  });
});

describe("VAULT_NAMES", () => {
  it("lists the three service tokens", () => {
    expect([...VAULT_NAMES]).toEqual(["SUPABASE_ACCESS_TOKEN", "RENDER_API_KEY", "VERCEL_TOKEN"]);
  });
});
