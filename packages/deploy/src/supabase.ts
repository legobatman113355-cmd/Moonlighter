import { createHash, randomBytes } from "node:crypto";
import { pollUntil, type Adapter, type DeploySpec, type PollOptions } from "./adapter.ts";
import { createHttp, expectOk } from "./http.ts";

// These paths have not been checked against the live service yet. The optional live tests
// (live.test.ts, run with LIVE=1) are what confirm them.
const ENDPOINTS = {
  baseUrl: "https://api.supabase.com",
  projects: "/v1/projects",
  project: (ref: string) => `/v1/projects/${encodeURIComponent(ref)}`,
  query: (ref: string) => `/v1/projects/${encodeURIComponent(ref)}/database/query`,
};

export interface SupabaseProject {
  id: string;
  name: string;
  status: string;
}

export interface SupabaseOptions extends PollOptions {
  fetch: typeof fetch;
  token: string;
  organizationId: string;
  onSecret: (name: string, value: string) => void;
  log?: (line: string) => void;
  random?: () => number;
  httpSleep?: (ms: number) => Promise<void>;
  baseUrl?: string;
}

const HEALTHY = "ACTIVE_HEALTHY";

function asProject(value: unknown): SupabaseProject {
  const item = (value ?? {}) as Record<string, unknown>;
  if (typeof item.id !== "string" || typeof item.name !== "string") throw new Error("unexpected project shape from supabase");
  return { id: item.id, name: item.name, status: typeof item.status === "string" ? item.status : "UNKNOWN" };
}

export function supabaseAdapter(options: SupabaseOptions): Adapter<SupabaseProject> {
  const http = createHttp({
    fetch: options.fetch,
    baseUrl: options.baseUrl ?? ENDPOINTS.baseUrl,
    token: options.token,
    sleep: options.httpSleep ?? options.sleep,
    random: options.random,
  });
  const log = options.log ?? (() => undefined);

  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    return expectOk(method, path, await http.request(method, path, body)).body;
  }

  async function waitHealthy(ref: string): Promise<SupabaseProject> {
    return pollUntil(
      async () => {
        const project = asProject(await call("GET", ENDPOINTS.project(ref)));
        return project.status === HEALTHY ? project : null;
      },
      options,
      `project ${ref} did not become healthy`,
    );
  }

  async function migrate(ref: string, spec: DeploySpec): Promise<void> {
    const migrations = spec.migrations ?? [];
    if (migrations.length === 0) return;
    const path = ENDPOINTS.query(ref);
    await call("POST", path, { query: "CREATE TABLE IF NOT EXISTS moonlighter_migrations (hash text PRIMARY KEY)" });
    for (const migration of migrations) {
      const hash = createHash("sha256").update(migration.sql).digest("hex");
      const rows = await call("POST", path, { query: `SELECT hash FROM moonlighter_migrations WHERE hash = '${hash}'` });
      if (Array.isArray(rows) && rows.length > 0) {
        log(`supabase: migration ${migration.file} already applied`);
        continue;
      }
      await call("POST", path, { query: migration.sql });
      await call("POST", path, { query: `INSERT INTO moonlighter_migrations (hash) VALUES ('${hash}')` });
      log(`supabase: applied migration ${migration.file}`);
    }
  }

  return {
    name: "supabase",
    async find(spec) {
      const list = await call("GET", ENDPOINTS.projects);
      if (!Array.isArray(list)) throw new Error("unexpected project list from supabase");
      const match = list.map(asProject).find((project) => project.name === spec.name);
      return match ?? null;
    },
    async create(spec) {
      const password = randomBytes(24).toString("hex");
      const created = asProject(
        await call("POST", ENDPOINTS.projects, {
          name: spec.name,
          organization_id: options.organizationId,
          region: spec.region,
          db_pass: password,
        }),
      );
      options.onSecret("SUPABASE_DB_PASSWORD", password);
      log(`supabase: created project ${created.name}`);
      const project = await waitHealthy(created.id);
      await migrate(project.id, spec);
      return project;
    },
    async update(spec, resource) {
      const project = await waitHealthy(resource.id);
      await migrate(project.id, spec);
      log(`supabase: updated project ${project.name}`);
      return project;
    },
    async health(resource) {
      const project = asProject(await call("GET", ENDPOINTS.project(resource.id)));
      return { ok: project.status === HEALTHY, detail: project.status };
    },
  };
}
