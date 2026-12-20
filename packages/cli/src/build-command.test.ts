import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Config } from "@moonlighter/agents";
import type { runNight } from "@moonlighter/daemon";
import { buildCommand, buildProfileProblem, buildStart } from "./build-command.ts";

function plan(acceptance: string): string {
  return [
    "---",
    "name: Todo app",
    "stack:",
    "  backend: node-express",
    "  frontend: react-vite",
    "  database: supabase-postgres",
    "deploy:",
    "  backend: render",
    "  frontend: vercel",
    "env:",
    "  backend: [SUPABASE_URL]",
    "---",
    "## Schema",
    "todos(id, title)",
    "## Milestones",
    "### M1 Health endpoint (area: backend)",
    "Depends on: none",
    "Acceptance:",
    `- ${acceptance}`,
    "### M2 Todo list (area: frontend)",
    "Depends on: M1",
    "Acceptance:",
    "- `npm test` passes",
    "## Smoke tests",
    "- GET /health returns 200",
    "",
  ].join("\n");
}

describe("buildCommand lint", () => {
  it("passes a good plan with exit code 0", () => {
    const result = buildCommand("lint", plan("`npm test` passes"));
    expect(result).toEqual({ code: 0, lines: ["0 error(s), 0 warning(s)"] });
  });

  it("prints one line per issue and exits 1 for a vague plan", () => {
    const result = buildCommand("lint", plan("it works well"));
    expect(result.code).toBe(1);
    expect(result.lines[0]).toBe(
      "error acceptance-checkable M1: Milestone M1 has no machine-checkable acceptance line",
    );
    expect(result.lines.at(-1)).toBe("1 error(s), 0 warning(s)");
  });

  it("prints a parse error and exits 1", () => {
    const result = buildCommand("lint", "# not a plan\n");
    expect(result.code).toBe(1);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toContain("Missing front matter");
  });

  it("warns without failing when the estimate is over the budget", () => {
    const result = buildCommand("lint", plan("`npm test` passes"), { budgetTokens: 1000 });
    expect(result.code).toBe(0);
    expect(result.lines[0]).toMatch(/^warning size-estimate: Estimated 500000 tokens exceeds the budget of 1000$/);
    expect(result.lines.at(-1)).toBe("0 error(s), 1 warning(s)");
  });

  it("reports a secret value found in the raw text", () => {
    const result = buildCommand("lint", `${plan("`npm test` passes")}\nJWT_SECRET: abcdefghijklmnop\n`);
    expect(result.code).toBe(1);
    expect(result.lines.some((line) => line.startsWith("error secret-value:"))).toBe(true);
  });
});

describe("buildCommand preview", () => {
  it("lists the milestones in order with the estimate and the budget", () => {
    const result = buildCommand("preview", plan("`npm test` passes"), { budgetTokens: 600000 });
    expect(result.code).toBe(0);
    const text = result.lines.join("\n");
    expect(text).toContain("1. M1 Health endpoint [backend] depends on: none");
    expect(text).toContain("2. M2 Todo list [frontend] depends on: M1");
    expect(text).toContain("Estimated tokens: 500000");
    expect(text).toContain("Budget tokens: 600000");
  });

  it("exits 1 on a parse error", () => {
    expect(buildCommand("preview", "nope").code).toBe(1);
  });
});

describe("buildStart", () => {
  const root = mkdtempSync(join(tmpdir(), "moonlighter-build-cli-"));
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

  function guardrails(name: string, text: string): string {
    const file = join(root, name);
    writeFileSync(file, text);
    return file;
  }

  function configFor(guardrailsFile: string): Config {
    return { guardrailsFile, budgetTokens: 2_000_000 } as unknown as Config;
  }

  const options = (planFile: string) => ({ planFile, deploy: false });

  it("refuses the default guardrail profile and starts nothing", async () => {
    const night = vi.fn<typeof runNight>();
    const file = guardrails("default.yaml", "allowed_paths: ['src/**']\n");
    const result = await buildStart(configFor(file), options("plan.md"), { runNight: night });
    expect(result.code).toBe(1);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toContain("profile: build");
    expect(night).not.toHaveBeenCalled();
  });

  it("refuses a guardrails file that cannot be read", async () => {
    const night = vi.fn<typeof runNight>();
    const result = await buildStart(configFor(join(root, "missing.yaml")), options("plan.md"), { runNight: night });
    expect(result.code).toBe(1);
    expect(night).not.toHaveBeenCalled();
  });

  it("accepts the build profile", () => {
    const file = guardrails("build.yaml", "profile: build\nallowed_paths: ['src/**']\n");
    expect(buildProfileProblem(file)).toBeNull();
  });

  it("runs the build under the build profile and prints its summary", async () => {
    const night = vi.fn<typeof runNight>();
    const file = guardrails("build2.yaml", "profile: build\nallowed_paths: ['src/**']\n");
    const planFile = join(root, "vague.md");
    writeFileSync(planFile, plan("it works well"));
    const result = await buildStart(configFor(file), options(planFile), { runNight: night });
    expect(result.code).toBe(1);
    expect(result.lines.join("\n")).toContain("acceptance-checkable");
    expect(night).not.toHaveBeenCalled();
  });
});

describe("buildCommand with an unknown subcommand", () => {
  it("exits 1 and says what is accepted", () => {
    const result = buildCommand("build", plan("`npm test` passes"));
    expect(result.code).toBe(1);
    expect(result.lines[0]).toContain("use lint or preview");
  });
});
