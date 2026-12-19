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
const rules = (change: FileChange) => checkChanges(policy, [change]).map((v) => v.rule).sort();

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

  // The wanted behaviour for the build profile (plan, Phase 6): content rules for SQL, publishing and
  // production URLs are scoped to files that can run, so a test fixture is not a violation. Secrets stay
  // checked everywhere. When the profile exists, drop `.fails` and make this pass.
  it.fails("allows the same fixtures in a test file under the build profile", () => {
    expect(rules(add("packages/policy/src/example.test.ts", FIXTURE_FILE))).toEqual([]);
  });

  it("still blocks the same lines in a source file", () => {
    expect(rules(add("packages/policy/src/example.ts", FIXTURE_FILE))).toEqual(["no_database_changes", "no_publish"]);
  });

  it("still blocks a real secret even inside a test file", () => {
    expect(rules(add("packages/policy/src/example.test.ts", "const k = '-----BEGIN RSA PRIVATE KEY-----';"))).toEqual(["no_secrets"]);
  });
});
