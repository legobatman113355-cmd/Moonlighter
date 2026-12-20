import { describe, expect, it } from "vitest";
import { ensure, MemoryIntentStore } from "./adapter.ts";
import { renderAdapter } from "./render.ts";
import { noSleep, routeFetch, type RecordedCall } from "./testing/route.ts";

const TOKEN = "test-token-1234567890";
const ENV_VALUE = "env-secret-value-98765";

function service(existing: boolean, finalStatus = "live") {
  const services: { id: string; name: string; serviceDetails: { url: string } }[] = existing
    ? [{ id: "srv-1", name: "app-abc123", serviceDetails: { url: "https://app-abc123.onrender.com" } }]
    : [];
  let polls = 0;
  const route = routeFetch((call: RecordedCall) => {
    const body = call.body as { name?: string } | undefined;
    if (call.method === "GET" && call.path.startsWith("/v1/services?")) {
      const name = new URL(call.url).searchParams.get("name");
      return { status: 200, body: services.filter((s) => s.name === name).map((s) => ({ cursor: "c", service: s })) };
    }
    if (call.method === "POST" && call.path === "/v1/services") {
      services.push({ id: "srv-1", name: body?.name ?? "", serviceDetails: { url: "https://app-abc123.onrender.com" } });
      return { status: 201, body: { service: services[0], deployId: "dep-0" } };
    }
    if (call.method === "PUT" && call.path === "/v1/services/srv-1/env-vars") return { status: 200, body: [] };
    if (call.method === "POST" && call.path === "/v1/services/srv-1/deploys") return { status: 201, body: { id: "dep-1" } };
    if (call.method === "GET" && call.path === "/v1/services/srv-1/deploys/dep-1") {
      polls++;
      return { status: 200, body: { id: "dep-1", status: polls < 3 ? "build_in_progress" : finalStatus } };
    }
    if (call.method === "GET" && call.path === "/v1/services/srv-1") return { status: 200, body: { suspended: "not_suspended" } };
    return { status: 404, body: {} };
  });
  return { route, services };
}

function build(fake: ReturnType<typeof service>, logs: string[] = []) {
  return renderAdapter({
    fetch: fake.route.fetch,
    token: TOKEN,
    ownerId: "own-1",
    log: (line) => logs.push(line),
    sleep: noSleep,
    pollIntervalMs: 1,
    maxPolls: 5,
  });
}

const spec = { name: "app-abc123", env: { DATABASE_URL: ENV_VALUE }, repo: "https://github.com/o/r", branch: "main", buildCommand: "npm ci", startCommand: "npm start" };

describe("renderAdapter", () => {
  it("creates, sets env vars, deploys and polls until live", async () => {
    const fake = service(false);
    const logs: string[] = [];
    const { resource, created } = await ensure(build(fake, logs), spec, new MemoryIntentStore());
    expect(created).toBe(true);
    expect(resource.url).toBe("https://app-abc123.onrender.com");
    const create = fake.route.calls.find((c) => c.method === "POST" && c.path === "/v1/services");
    expect(create?.body).toMatchObject({ type: "web_service", ownerId: "own-1", repo: spec.repo, branch: "main" });
    const env = fake.route.calls.find((c) => c.method === "PUT");
    expect(env?.body).toEqual([{ key: "DATABASE_URL", value: ENV_VALUE }]);
    expect(fake.route.calls.filter((c) => c.path === "/v1/services/srv-1/deploys/dep-1")).toHaveLength(3);
    for (const line of logs) expect(line).not.toContain(ENV_VALUE);
  });

  it("finds an existing service, updates it and does not create", async () => {
    const fake = service(true);
    const { created } = await ensure(build(fake), spec, new MemoryIntentStore());
    expect(created).toBe(false);
    expect(fake.route.calls.some((c) => c.method === "POST" && c.path === "/v1/services")).toBe(false);
    expect(fake.route.calls.some((c) => c.method === "PUT")).toBe(true);
  });

  it.each(["build_failed", "update_failed", "canceled"])("fails when the deploy ends as %s", async (status) => {
    const fake = service(false, status);
    const error = (await ensure(build(fake), spec, new MemoryIntentStore()).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain(status);
    expect(error.message).not.toContain(ENV_VALUE);
    expect(error.message).not.toContain(TOKEN);
  });

  it("reports health", async () => {
    const fake = service(true);
    const result = await build(fake).health({ id: "srv-1", name: "app-abc123", url: "" });
    expect(result.ok).toBe(true);
  });

  it("does not leak the token or body when the API fails", async () => {
    const failing = routeFetch(() => ({ status: 401, body: { message: "body-secret-value" } }));
    const adapter = renderAdapter({ fetch: failing.fetch, token: TOKEN, ownerId: "o", sleep: noSleep });
    const error = (await adapter.find(spec).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("401");
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("body-secret-value");
  });
});
