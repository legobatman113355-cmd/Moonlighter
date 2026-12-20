import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { untrustedEnv } from "../../agents/src/exec.ts";
import { VAULT_NAMES } from "./vault.ts";

const saved = new Map<string, string | undefined>();

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
});

describe("untrustedEnv", () => {
  it("keeps the deploy tokens away from a child process", () => {
    for (const name of VAULT_NAMES) {
      saved.set(name, process.env[name]);
      process.env[name] = "test-token-1234567890";
    }
    const child = spawnSync(process.execPath, ["-e", "console.log(JSON.stringify(Object.keys(process.env)))"], {
      env: untrustedEnv(),
      encoding: "utf8",
    });
    expect(child.status).toBe(0);
    const names = JSON.parse(child.stdout) as string[];
    for (const name of VAULT_NAMES) expect(names).not.toContain(name);
    expect(child.stdout).not.toContain("test-token-1234567890");
  });
});
