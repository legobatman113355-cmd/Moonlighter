import { pollUntil, type Adapter, type DeploySpec, type PollOptions } from "./adapter.ts";
import { createHttp, expectOk } from "./http.ts";

// These paths have not been checked against the live service yet. The optional live tests
// (live.test.ts, run with LIVE=1) are what confirm them.
const ENDPOINTS = {
  baseUrl: "https://api.vercel.com",
  project: (name: string) => `/v9/projects/${encodeURIComponent(name)}`,
  projects: "/v10/projects",
  env: (id: string) => `/v10/projects/${encodeURIComponent(id)}/env`,
  deployments: "/v13/deployments",
  deployment: (id: string) => `/v13/deployments/${encodeURIComponent(id)}`,
};

export interface VercelProject {
  id: string;
  name: string;
  url: string;
}

export interface VercelOptions extends PollOptions {
  fetch: typeof fetch;
  token: string;
  teamId?: string;
  log?: (line: string) => void;
  random?: () => number;
  httpSleep?: (ms: number) => Promise<void>;
  baseUrl?: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function vercelAdapter(options: VercelOptions): Adapter<VercelProject> {
  const http = createHttp({
    fetch: options.fetch,
    baseUrl: options.baseUrl ?? ENDPOINTS.baseUrl,
    token: options.token,
    sleep: options.httpSleep ?? options.sleep,
    random: options.random,
  });
  const log = options.log ?? (() => undefined);

  function withTeam(path: string): string {
    if (!options.teamId) return path;
    return `${path}${path.includes("?") ? "&" : "?"}teamId=${encodeURIComponent(options.teamId)}`;
  }

  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const full = withTeam(path);
    return expectOk(method, full, await http.request(method, full, body)).body;
  }

  function asProject(value: unknown): VercelProject {
    const item = asRecord(value);
    if (typeof item.id !== "string" || typeof item.name !== "string") throw new Error("unexpected project shape from vercel");
    return { id: item.id, name: item.name, url: `https://${item.name}.vercel.app` };
  }

  async function deploy(project: VercelProject, spec: DeploySpec): Promise<VercelProject> {
    const env = Object.entries(spec.env).map(([key, value]) => ({
      key,
      value,
      type: "encrypted",
      target: ["production"],
    }));
    await call("POST", `${ENDPOINTS.env(project.id)}?upsert=true`, env);
    const created = asRecord(
      await call("POST", ENDPOINTS.deployments, {
        name: project.name,
        project: project.id,
        target: "production",
        gitSource: spec.repo ? { type: "github", repo: spec.repo, ref: spec.branch ?? "main" } : undefined,
      }),
    );
    const deploymentId = created.id;
    if (typeof deploymentId !== "string") throw new Error("vercel did not return a deployment id");
    log(`vercel: deployment ${deploymentId} started for ${project.name}`);
    const url = await pollUntil(
      async () => {
        const deployment = asRecord(await call("GET", ENDPOINTS.deployment(deploymentId)));
        const state = deployment.readyState;
        if (state === "ERROR" || state === "CANCELED") throw new Error(`vercel deployment ${deploymentId} ended as ${String(state)}`);
        if (state !== "READY") return null;
        return typeof deployment.url === "string" ? `https://${deployment.url}` : project.url;
      },
      options,
      `vercel deployment ${deploymentId} did not become ready`,
    );
    return { ...project, url };
  }

  return {
    name: "vercel",
    async find(spec) {
      const full = withTeam(ENDPOINTS.project(spec.name));
      const response = await http.request("GET", full);
      if (response.status === 404) return null;
      return asProject(expectOk("GET", full, response).body);
    },
    async create(spec) {
      const project = asProject(
        await call("POST", ENDPOINTS.projects, {
          name: spec.name,
          rootDirectory: spec.rootDir,
          buildCommand: spec.buildCommand,
          gitRepository: spec.repo ? { type: "github", repo: spec.repo } : undefined,
        }),
      );
      log(`vercel: created project ${project.name}`);
      return deploy(project, spec);
    },
    async update(spec, resource) {
      log(`vercel: updating project ${resource.name}`);
      return deploy(resource, spec);
    },
    async health(resource) {
      const response = await http.request("GET", withTeam(ENDPOINTS.project(resource.id)));
      return { ok: response.status === 200, detail: `status ${response.status}` };
    },
  };
}
