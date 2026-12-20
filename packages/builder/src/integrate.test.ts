import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { freePort, redactEnvValues, runIntegration } from "./integrate.ts";
import type { ServiceSpec } from "./integrate.ts";

const root = mkdtempSync(join(tmpdir(), "moonlighter-integrate-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));

const node = `"${process.execPath}"`;

function script(name: string, source: string): string {
  const file = join(root, name);
  writeFileSync(file, source);
  return `${node} "${file}"`;
}

const server = script(
  "server.cjs",
  `const http = require("node:http");
const need = process.env.NEED_VAR;
http.createServer((req, res) => {
  res.statusCode = need && !process.env[need] ? 503 : 200;
  res.end("ok");
}).listen(Number(process.env.PORT), "127.0.0.1");
`,
);
const crash = script("crash.cjs", `console.log("boom from service"); process.exit(2);`);
const hang = script("hang.cjs", `setInterval(() => {}, 1000);`);
const pass = script("pass.cjs", `process.exit(0);`);

function service(name: string, command: string, extra: Partial<ServiceSpec> = {}): ServiceSpec {
  return { name, command, cwd: root, healthPath: "/health", ...extra };
}

function refused(port: number): Promise<boolean> {
  return new Promise((resolveRefused) => {
    const socket = connect(port, "127.0.0.1");
    socket.on("connect", () => {
      socket.destroy();
      resolveRefused(false);
    });
    socket.on("error", () => resolveRefused(true));
  });
}

describe("runIntegration", () => {
  it("starts two services, passes the backend URL on and runs e2e", async () => {
    const result = await runIntegration(
      {
        services: [
          service("backend", server),
          service("frontend", server, { env: { NEED_VAR: "BACKEND_URL" } }),
        ],
        e2e: { command: pass, cwd: root },
        pidDir: join(root, "pids1"),
        healthTimeoutMs: 8000,
      },
      async () => false,
    );
    expect(result).toMatchObject({ ok: true, rounds: 0, failures: [] });
    expect(result.ports.backend).not.toBe(result.ports.frontend);
    expect(await refused(result.ports.backend ?? 0)).toBe(true);
    expect(await refused(result.ports.frontend ?? 0)).toBe(true);
  }, 20000);

  it("reports a service that exits early as a start failure", async () => {
    const result = await runIntegration(
      { services: [service("api", crash)], pidDir: join(root, "pids2"), healthTimeoutMs: 5000 },
      async () => false,
    );
    expect(result.ok).toBe(false);
    expect(result.failures[0]).toMatchObject({ stage: "start", service: "api", round: 0 });
    expect(result.failures[0]?.output).toContain("boom from service");
  }, 15000);

  it("reports a service that never answers as a health failure and stops it", async () => {
    const port = await freePort();
    const result = await runIntegration(
      { services: [service("slow", hang, { port })], pidDir: join(root, "pids3"), healthTimeoutMs: 800 },
      async () => false,
    );
    expect(result.failures[0]).toMatchObject({ stage: "health", service: "slow" });
    expect(await refused(port)).toBe(true);
  }, 15000);

  it("repairs an e2e failure and passes in the second round", async () => {
    const e2eFile = join(root, "e2e-fix.cjs");
    writeFileSync(e2eFile, `console.log("e2e broken"); process.exit(1);`);
    const calls: string[] = [];
    const result = await runIntegration(
      {
        services: [service("backend", server)],
        e2e: { command: `${node} "${e2eFile}"`, cwd: root },
        pidDir: join(root, "pids4"),
        healthTimeoutMs: 8000,
      },
      async (failure) => {
        calls.push(`${failure.stage}:${failure.output.trim()}`);
        writeFileSync(e2eFile, `process.exit(0);`);
        return true;
      },
    );
    expect(calls).toEqual(["e2e:e2e broken"]);
    expect(result).toMatchObject({ ok: true, rounds: 1 });
    expect(result.failures).toHaveLength(1);
  }, 25000);

  it("stops when repair gives up", async () => {
    let repairs = 0;
    const result = await runIntegration(
      {
        services: [service("backend", server)],
        e2e: { command: script("fail.cjs", `process.exit(1);`), cwd: root },
        pidDir: join(root, "pids5"),
        healthTimeoutMs: 8000,
      },
      async () => {
        repairs += 1;
        return false;
      },
    );
    expect(repairs).toBe(1);
    expect(result.ok).toBe(false);
    expect(result.failures).toHaveLength(1);
  }, 20000);

  it("respects the round limit", async () => {
    let repairs = 0;
    const result = await runIntegration(
      {
        services: [service("backend", server)],
        e2e: { command: script("fail2.cjs", `process.exit(1);`), cwd: root },
        pidDir: join(root, "pids6"),
        healthTimeoutMs: 8000,
        repairRounds: 2,
      },
      async () => {
        repairs += 1;
        return true;
      },
    );
    expect(repairs).toBe(2);
    expect(result).toMatchObject({ ok: false, rounds: 2 });
    expect(result.failures).toHaveLength(3);
  }, 30000);
});

describe("freePort", () => {
  it("returns a usable port", async () => {
    const port = await freePort();
    expect(port).toBeGreaterThan(0);
    expect(await refused(port)).toBe(true);
  });
});

describe("redactEnvValues", () => {
  it("replaces long secret values only", () => {
    const env = { API_TOKEN: "abcdefgh1234", DB_PASSWORD: "short", NAME: "plainvalue1", X_KEY: undefined };
    const text = "token abcdefgh1234 pw short name plainvalue1";
    expect(redactEnvValues(text, env)).toBe("token [redacted] pw short name plainvalue1");
  });

  it("covers every secret suffix", () => {
    const env = { A_KEY: "keyvalue11", B_SECRET: "secretval22", C_PASSWORD: "passvalue33" };
    expect(redactEnvValues("keyvalue11 secretval22 passvalue33", env)).toBe("[redacted] [redacted] [redacted]");
  });
});
