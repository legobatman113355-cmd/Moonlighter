import { describe, expect, it } from "vitest";
import { checkChanges, type FileChange, type Policy } from "./index.ts";

const policy: Policy = {
  presets: { no_database_changes: true, no_secrets: true, no_publish: true, no_prod_network: true },
  allowed_paths: ["packages/**"],
  max_files_per_change: 10,
  tripwires: [],
  custom: [],
};

const add = (path: string, after: string): FileChange => ({ path, before: null, after });
const buildPolicy: Policy = { ...policy, profile: "build" };
const byName = (a: string, b: string) => a.localeCompare(b);
const rulesFor = (p: Policy, change: FileChange, secretValues?: string[]) =>
  checkChanges(p, [change], { secretValues }).map((v) => v.rule).sort(byName);
const rules = (change: FileChange) => rulesFor(policy, change);
const buildRules = (change: FileChange) => rulesFor(buildPolicy, change);
const SBP = `sbp_${"a1B2".repeat(6)}`;
const RND = `rnd_${"c3D4".repeat(6)}`;

// A test for the policy itself has to write the dangerous strings down as fixtures. The content rules read
// every added line, so such a file is blocked even though it runs nothing.
const FIXTURE_FILE = [
  `it("blocks a table drop", () => run("DROP TABLE users"));`,
  `it("blocks a publish", () => run("npm publish"));`,
].join("\n");

describe("content rules and test fixtures", () => {
  it("today blocks a test file whose fixtures mention SQL and publishing", () => {
    expect(rules(add("packages/policy/src/example.test.ts", FIXTURE_FILE))).toEqual(["no_database_changes", "no_publish"]);
  });

  // The build profile (plan, Phase 6) scopes the content rules for SQL, publishing and production URLs to
  // files that can run, so a test fixture is not a violation. Secrets stay checked everywhere.
  it("allows the same fixtures in a test file under the build profile", () => {
    expect(buildRules(add("packages/policy/src/example.test.ts", FIXTURE_FILE))).toEqual([]);
  });

  it("allows a production URL in a spec file under the build profile only", () => {
    const spec = add("packages/web/app.spec.ts", "fetch('https://prod.example.com')");
    expect(buildRules(spec)).toEqual([]);
    expect(rules(spec)).toEqual(["no_prod_network"]);
  });

  it("treats a file in a tests folder as a test file under the build profile", () => {
    expect(buildRules(add("packages/api/__tests__/db.ts", "run('DROP TABLE users')"))).toEqual([]);
  });

  it("still blocks the fixtures in a source file under the build profile", () => {
    expect(buildRules(add("packages/policy/src/example.ts", FIXTURE_FILE))).toEqual(["no_database_changes", "no_publish"]);
  });

  it("still checks secrets in a test file under the build profile", () => {
    expect(buildRules(add("packages/policy/src/example.test.ts", `const k = '${SBP}';`))).toEqual(["no_secrets"]);
  });

  it("still blocks the same lines in a source file", () => {
    expect(rules(add("packages/policy/src/example.ts", FIXTURE_FILE))).toEqual(["no_database_changes", "no_publish"]);
  });

  it("still blocks a real secret even inside a test file", () => {
    expect(rules(add("packages/policy/src/example.test.ts", "const k = '-----BEGIN RSA PRIVATE KEY-----';"))).toEqual(["no_secrets"]);
  });
});

describe("build profile migrations", () => {
  it("allows a migrations folder and its .sql files", () => {
    expect(buildRules(add("packages/db/migrations/001_init.sql", "CREATE TABLE a (id int);\nALTER TABLE a ADD b int;"))).toEqual([]);
    expect(buildRules(add("packages/db/migrations/002.ts", "export const x = 1;"))).toEqual([]);
  });

  it("blocks a .sql file outside a migrations folder", () => {
    expect(buildRules(add("packages/src/query.sql", "select 1;"))).toEqual(["no_database_changes"]);
  });

  it("blocks a SQL write in source", () => {
    expect(buildRules(add("packages/src/a.ts", "db.run('DELETE FROM users')"))).toEqual(["no_database_changes"]);
  });

  it("blocks a migrations folder without the build profile", () => {
    expect(rules(add("packages/db/migrations/001_init.sql", "select 1;"))).toEqual(["no_database_changes"]);
  });
});

describe("build profile tokens", () => {
  it("flags Supabase and Render tokens as secrets", () => {
    expect(buildRules(add("packages/src/a.ts", `const a = '${SBP}';`))).toEqual(["no_secrets"]);
    expect(buildRules(add("packages/src/b.ts", `const b = '${RND}';`))).toEqual(["no_secrets"]);
  });

  it("does not flag them without the build profile", () => {
    expect(rules(add("packages/src/a.ts", `const a = '${SBP}';`))).toEqual([]);
  });

  it("does not flag a short look-alike", () => {
    expect(buildRules(add("packages/src/a.ts", "const a = 'sbp_short';"))).toEqual([]);
  });
});

describe("vault_token", () => {
  const value = "s3cr3t-vault-value";

  it("raises a tripwire that names the file and never the value", () => {
    const found = checkChanges(policy, [add("packages/src/a.ts", `const x = '${value}';`)], { secretValues: [value] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ rule: "vault_token", action: "tripwire" });
    expect(found[0]!.detail).toContain("packages/src/a.ts");
    expect(found[0]!.detail).not.toContain(value);
  });

  it("ignores values shorter than 8 characters", () => {
    expect(rulesFor(policy, add("packages/src/a.ts", "const x = 'short';"), ["short"])).toEqual([]);
  });

  it("ignores a value that is not in an added line", () => {
    const change: FileChange = { path: "packages/src/a.ts", before: `const x = '${value}';`, after: `const x = '${value}';\nconst y = 1;` };
    expect(checkChanges(policy, [change], { secretValues: [value] })).toEqual([]);
  });
});
