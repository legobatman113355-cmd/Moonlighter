import { describe, expect, it } from "vitest";
import { ensure, MemoryIntentStore } from "./adapter.ts";
import { vercelAdapter } from "./vercel.ts";
import { noSleep, routeFetch, type RecordedCall } from "./testing/route.ts";

const TOKEN = "test-token-1234567890";
const ENV_VALUE = "env-secret-value-98765";

function service(existing: boolean, finalState = "READY") {
  let exists = existing;
  let polls = 0;
  const route = routeFetch((call: RecordedCall) => {
    const path = call.path;
    if (call.method === "GET" && path.startsWith("/v9/projects/app-abc123")) {
      return exists ? { status: 200, body: { id: "prj_1", name: "app-abc123" } } : { status: 404, body: { error: {} } };
    }
    if (call.method === "GET" && path.startsWith("/v9/projects/prj_1")) return { status: 200, body: { id: "prj_1", name: "app-abc123" } };
    if (call.method === "POST" && (path === "/v10/projects" || path.startsWith("/v10/projects?"))) {
      exists = true;
      return { status: 200, body: { id: "prj_1", name: "app-abc123" } };
    }
    if (call.method === "POST" && path.startsWith("/v10/projects/prj_1/env")) return { status: 201, body: {} };
    if (call.method === "POST" && path.startsWith("/v13/deployments")) return { status: 200, body: { id: "dpl_1", readyState: "QUEUED" } };
    if (call.method === "GET" && path.startsWith("/v13/deployments/dpl_1")) {
      polls++;
      return { status: 200, body: { id: "dpl_1", url: "app-abc123-xyz.vercel.app", readyState: polls < 3 ? "BUILDING" : finalState } };
    }
    return { status: 404, body: {} };
  });
  return { route };
}

function build(fake: ReturnType<typeof service>, teamId?: string, logs: string[] = []) {
  return vercelAdapter({
    fetch: fake.route.fetch,
    token: TOKEN,
    teamId,
    log: (line) => logs.push(line),
    sleep: noSleep,
    pollIntervalMs: 1,
    maxPolls: 5,
  });
}

const spec = { name: "app-abc123", env: { API_KEY: ENV_VALUE }, repo: "o/r", branch: "main" };

describe("vercelAdapter", () => {
  it("treats 404 as none, creates, sets env vars and polls until READY", async () => {
    const fake = service(false);
    const logs: string[] = [];
    const adapter = build(fake, undefined, logs);
    expect(await adapter.find(spec)).toBeNull();
    const { resource, created } = await ensure(adapter, spec, new MemoryIntentStore());
    expect(created).toBe(true);
    expect(resource.url).toBe("https://app-abc123-xyz.vercel.app");
    const env = fake.route.calls.find((c) => c.path.includes("/env"));
    expect(env?.path).toContain("upsert=true");
    expect(env?.body).toEqual([{ key: "API_KEY", value: ENV_VALUE, type: "encrypted", target: ["production"] }]);
    for (const line of logs) expect(line).not.toContain(ENV_VALUE);
  });

  it("finds an existing project and does not create", async () => {
    const fake = service(true);
    const { created } = await ensure(build(fake), spec, new MemoryIntentStore());
    expect(created).toBe(false);
    expect(fake.route.calls.some((c) => c.method === "POST" && c.path === "/v10/projects")).toBe(false);
  });

  it("adds the team id as a query parameter", async () => {
    const fake = service(true);
    await ensure(build(fake, "team_9"), spec, new MemoryIntentStore());
    expect(fake.route.calls.length).toBeGreaterThan(0);
    for (const call of fake.route.calls) expect(call.path).toContain("teamId=team_9");
  });

  it.each(["ERROR", "CANCELED"])("fails when the deployment ends as %s", async (state) => {
    const fake = service(true, state);
    const error = (await ensure(build(fake), spec, new MemoryIntentStore()).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain(state);
    expect(error.message).not.toContain(ENV_VALUE);
    expect(error.message).not.toContain(TOKEN);
  });

  it("reports health", async () => {
    const fake = service(true);
    const result = await build(fake).health({ id: "prj_1", name: "app-abc123", url: "" });
    expect(result.ok).toBe(true);
  });

  it("does not leak the token or body when the API fails", async () => {
    const failing = routeFetch(() => ({ status: 403, body: { message: "body-secret-value" } }));
    const adapter = vercelAdapter({ fetch: failing.fetch, token: TOKEN, sleep: noSleep });
    const error = (await adapter.find(spec).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("403");
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("body-secret-value");
  });
});
