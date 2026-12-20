import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { addedLines, assertPushAllowed, checkChanges, loadPolicy, vaultValuesFromEnv, type FileChange, type Policy } from "./index.ts";

const policy: Policy = {
  presets: { no_database_changes: true, no_secrets: true, no_publish: true, no_prod_network: true },
  allowed_paths: ["src/**", "test/**"],
  max_files_per_change: 3,
  custom: [{ id: "no-major-bumps", deny_if: "package.json major version change", action: "ask" }],
  tripwires: [{ env: "FAKE_PROD_DB_URL" }],
};
const change = (path: string, after: string | null, before: string | null = null): FileChange => ({ path, before, after });
const rules = (...changes: FileChange[]) => checkChanges(policy, changes).map((v) => v.rule);

describe("checkChanges", () => {
  it.each([
    ["ordinary source edit", change("src/a.ts", "export const a = 1;"), []],
    ["file outside allowed paths", change(".github/workflows/ci.yml", "on: push"), ["allowed_paths"]],
    ["env file", change("src/.env.local", "A=1"), ["no_secrets"]],
    ["private key in source", change("src/a.ts", "-----BEGIN RSA PRIVATE KEY-----"), ["no_secrets"]],
    ["migration file", change("src/migrations/001.ts", "x"), ["no_database_changes"]],
    ["SQL write in source", change("src/a.ts", "db.run('DROP TABLE users')"), ["no_database_changes"]],
    ["publish command", change("src/a.ts", "exec('npm publish')"), ["no_publish"]],
    ["production URL", change("src/a.ts", "fetch('https://prod.example.com')"), ["no_prod_network"]],
    ["tripwire", change("src/a.ts", "process.env.FAKE_PROD_DB_URL"), ["tripwire"]],
  ])("%s", (_name, input, expected) => {
    expect(rules(input)).toEqual(expected);
  });

  it("only judges added lines", () => {
    expect(rules(change("src/a.ts", "DROP TABLE users\nconst b = 2;", "DROP TABLE users"))).toEqual([]);
  });

  it("limits files per change", () => {
    expect(rules(...[1, 2, 3, 4].map((n) => change(`src/${n}.ts`, "x")))).toEqual(["max_files_per_change"]);
  });

  it("asks about a major dependency bump but not a minor one", () => {
    const pkg = (v: string) => JSON.stringify({ dependencies: { left: v } });
    expect(checkChanges(policy, [change("package.json", pkg("^2.0.0"), pkg("^1.4.0"))])).toEqual([
      { rule: "no-major-bumps", action: "ask", detail: "left: ^1.4.0 -> ^2.0.0" },
    ]);
    expect(rules(change("package.json", pkg("^1.5.0"), pkg("^1.4.0")))).toEqual([]);
  });

  it("rejects a custom rule it cannot enforce", () => {
    const bad: Policy = { ...policy, custom: [{ id: "x", deny_if: "vibes", action: "block" }] };
    expect(() => checkChanges(bad, [change("src/a.ts", "x")])).toThrow(/unknown deny_if/);
  });
});

const dir = mkdtempSync(join(tmpdir(), "moonlighter-policy-"));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));
let count = 0;
function load(text: string): Policy {
  const file = join(dir, `p${count++}.yaml`);
  writeFileSync(file, text);
  return loadPolicy(file);
}

describe("loadPolicy profile", () => {
  it("defaults to the default profile", () => {
    expect(load("allowed_paths: ['src/**']").profile).toBe("default");
  });

  it("reads the build profile", () => {
    expect(load("profile: build\nallowed_paths: ['src/**']").profile).toBe("build");
  });

  it("rejects any other profile", () => {
    expect(() => load("profile: lax\nallowed_paths: ['src/**']")).toThrow(/profile must be "default" or "build"/);
  });
});

describe("vaultValuesFromEnv", () => {
  it("collects credential-like variables with values of 8 characters or more", () => {
    const env = {
      GITHUB_TOKEN: "ghtoken-123",
      OPENAI_API_KEY: "key-12345678",
      APP_SECRET: "secret-value",
      SUPABASE_SERVICE_KEY: "service-key-1",
      SHORT_TOKEN: "abc",
      PATH: "/usr/bin:/bin",
      EMPTY_TOKEN: undefined,
    };
    expect(vaultValuesFromEnv(env).sort((a, b) => a.localeCompare(b))).toEqual([
      "ghtoken-123",
      "key-12345678",
      "secret-value",
      "service-key-1",
    ]);
  });

  it("lists a repeated value once", () => {
    expect(vaultValuesFromEnv({ A_TOKEN: "same-value-1", B_TOKEN: "same-value-1" })).toEqual(["same-value-1"]);
  });
});

describe("addedLines", () => {
  it("counts duplicates", () => {
    expect(addedLines("a", "a\na")).toEqual(["a"]);
    expect(addedLines("a", null)).toEqual([]);
  });
});

describe("assertPushAllowed", () => {
  it.each(["main", "master", "develop", "feature/x"])("refuses %s", (branch) => {
    expect(() => assertPushAllowed(branch, "develop")).toThrow(/no_push_to_main/);
  });
  it("allows the crew's own branches", () => {
    expect(() => assertPushAllowed("moonlighter/task-1", "main")).not.toThrow();
  });
});
