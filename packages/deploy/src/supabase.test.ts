import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ensure, MemoryIntentStore } from "./adapter.ts";
import { supabaseAdapter } from "./supabase.ts";
import { noSleep, routeFetch, type RecordedCall } from "./testing/route.ts";

const TOKEN = "test-token-1234567890";

function service(existing: boolean, polls = 2) {
  const projects: { id: string; name: string; status: string }[] = existing
    ? [{ id: "ref1", name: "app-abc123", status: "ACTIVE_HEALTHY" }]
    : [];
  const applied = new Set<string>();
  const queries: string[] = [];
  let remaining = polls;
  const route = routeFetch((call: RecordedCall) => {
    const body = call.body as { query?: string; name?: string } | undefined;
    if (call.method === "GET" && call.path === "/v1/projects") return { status: 200, body: projects };
    if (call.method === "POST" && call.path === "/v1/projects") {
      projects.push({ id: "ref1", name: body?.name ?? "", status: "COMING_UP" });
      return { status: 201, body: projects[0] };
    }
    if (call.method === "GET" && call.path === "/v1/projects/ref1") {
      if (projects[0]!.status === "COMING_UP" && --remaining <= 0) projects[0]!.status = "ACTIVE_HEALTHY";
      return { status: 200, body: projects[0] };
    }
    if (call.method === "POST" && call.path === "/v1/projects/ref1/database/query") {
      const query = body?.query ?? "";
      queries.push(query);
      const select = /^SELECT hash FROM moonlighter_migrations WHERE hash = '([0-9a-f]+)'$/.exec(query);
      if (select) return { status: 201, body: applied.has(select[1]!) ? [{ hash: select[1]! }] : [] };
      const insert = /^INSERT INTO moonlighter_migrations \(hash\) VALUES \('([0-9a-f]+)'\)$/.exec(query);
      if (insert) applied.add(insert[1]!);
      return { status: 201, body: [] };
    }
    return { status: 404, body: { message: "unknown" } };
  });
  return { route, projects, queries, applied };
}

function build(fake: ReturnType<typeof service>, logs: string[], secrets: [string, string][]) {
  return supabaseAdapter({
    fetch: fake.route.fetch,
    token: TOKEN,
    organizationId: "org-1",
    onSecret: (name, value) => secrets.push([name, value]),
    log: (line) => logs.push(line),
    sleep: noSleep,
    pollIntervalMs: 1,
    maxPolls: 5,
  });
}

const sql = "create table t (id int);";
const hash = createHash("sha256").update(sql).digest("hex");
const spec = { name: "app-abc123", env: {}, region: "us-east-1", migrations: [{ file: "001.sql", sql }] };

describe("supabaseAdapter", () => {
  it("finds nothing, creates, polls to healthy and applies migrations", async () => {
    const fake = service(false);
    const logs: string[] = [];
    const secrets: [string, string][] = [];
    const { resource, created } = await ensure(build(fake, logs, secrets), spec, new MemoryIntentStore());
    expect(created).toBe(true);
    expect(resource).toEqual({ id: "ref1", name: "app-abc123", status: "ACTIVE_HEALTHY" });
    const create = fake.route.calls.find((c) => c.method === "POST" && c.path === "/v1/projects");
    const body = create?.body as Record<string, string>;
    expect(body.organization_id).toBe("org-1");
    expect(body.region).toBe("us-east-1");
    expect(secrets).toHaveLength(1);
    expect(secrets[0]![0]).toBe("SUPABASE_DB_PASSWORD");
    expect(secrets[0]![1]).toBe(body.db_pass);
    expect(fake.queries[0]).toContain("moonlighter_migrations");
    expect(fake.applied.has(hash)).toBe(true);
    expect(fake.route.calls.every((c) => c.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("finds an existing project and does not create", async () => {
    const fake = service(true);
    const adapter = build(fake, [], []);
    const found = await adapter.find(spec);
    expect(found?.id).toBe("ref1");
    expect(await adapter.find({ ...spec, name: "other" })).toBeNull();
    await ensure(adapter, spec, new MemoryIntentStore());
    expect(fake.route.calls.some((c) => c.method === "POST" && c.path === "/v1/projects")).toBe(false);
  });

  it("applies each migration once and skips it the second time", async () => {
    const fake = service(false);
    const adapter = build(fake, [], []);
    const store = new MemoryIntentStore();
    await ensure(adapter, spec, store);
    await ensure(adapter, spec, store);
    const runs = fake.queries.filter((q) => q === sql);
    expect(runs).toHaveLength(1);
    expect(fake.queries.filter((q) => q.startsWith("INSERT"))).toHaveLength(1);
  });

  it("reports health from the project status", async () => {
    const fake = service(true);
    const adapter = build(fake, [], []);
    expect(await adapter.health({ id: "ref1", name: "app-abc123", status: "x" })).toEqual({ ok: true, detail: "ACTIVE_HEALTHY" });
    fake.projects[0]!.status = "INACTIVE";
    expect((await adapter.health({ id: "ref1", name: "app-abc123", status: "x" })).ok).toBe(false);
  });

  it("gives up when the project never becomes healthy", async () => {
    const fake = service(false, 100);
    await expect(ensure(build(fake, [], []), spec, new MemoryIntentStore())).rejects.toThrow("did not become healthy");
  });

  it("keeps the token, password and response bodies out of errors and logs", async () => {
    const fake = service(false);
    const logs: string[] = [];
    const secrets: [string, string][] = [];
    await ensure(build(fake, logs, secrets), spec, new MemoryIntentStore());
    for (const line of logs) {
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain(secrets[0]![1]);
    }
    const failing = routeFetch(() => ({ status: 500, body: { detail: "body-secret-value" } }));
    const adapter = supabaseAdapter({
      fetch: failing.fetch,
      token: TOKEN,
      organizationId: "org-1",
      onSecret: () => undefined,
      sleep: noSleep,
    });
    const error = (await adapter.find(spec).catch((e: unknown) => e)) as Error;
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("body-secret-value");
  });
});
