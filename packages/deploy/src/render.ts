import { pollUntil, type Adapter, type DeploySpec, type PollOptions } from "./adapter.ts";
import { createHttp, expectOk } from "./http.ts";

// These paths have not been checked against the live service yet. The optional live tests
// (live.test.ts, run with LIVE=1) are what confirm them.
const ENDPOINTS = {
  baseUrl: "https://api.render.com",
  services: "/v1/services",
  service: (id: string) => `/v1/services/${encodeURIComponent(id)}`,
  envVars: (id: string) => `/v1/services/${encodeURIComponent(id)}/env-vars`,
  deploys: (id: string) => `/v1/services/${encodeURIComponent(id)}/deploys`,
  deploy: (id: string, deployId: string) => `/v1/services/${encodeURIComponent(id)}/deploys/${encodeURIComponent(deployId)}`,
};

export interface RenderService {
  id: string;
  name: string;
  url: string;
}

export interface RenderOptions extends PollOptions {
  fetch: typeof fetch;
  token: string;
  ownerId: string;
  log?: (line: string) => void;
  random?: () => number;
  httpSleep?: (ms: number) => Promise<void>;
  baseUrl?: string;
}

const FAILED = ["build_failed", "update_failed", "canceled"];

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asService(value: unknown): RenderService {
  const item = asRecord(value);
  const details = asRecord(item.serviceDetails);
  if (typeof item.id !== "string" || typeof item.name !== "string") throw new Error("unexpected service shape from render");
  return { id: item.id, name: item.name, url: typeof details.url === "string" ? details.url : "" };
}

export function renderAdapter(options: RenderOptions): Adapter<RenderService> {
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

  async function deploy(service: RenderService, spec: DeploySpec): Promise<RenderService> {
    const envVars = Object.entries(spec.env).map(([key, value]) => ({ key, value }));
    await call("PUT", ENDPOINTS.envVars(service.id), envVars);
    const started = asRecord(await call("POST", ENDPOINTS.deploys(service.id), {}));
    const deployId = started.id;
    if (typeof deployId !== "string") throw new Error("render did not return a deploy id");
    log(`render: deploy ${deployId} started for ${service.name}`);
    await pollUntil(
      async () => {
        const status = asRecord(await call("GET", ENDPOINTS.deploy(service.id, deployId))).status;
        if (typeof status === "string" && FAILED.includes(status)) throw new Error(`render deploy ${deployId} ended as ${status}`);
        return status === "live" ? true : null;
      },
      options,
      `render deploy ${deployId} did not become live`,
    );
    return service;
  }

  return {
    name: "render",
    async find(spec) {
      const list = await call("GET", `${ENDPOINTS.services}?name=${encodeURIComponent(spec.name)}&limit=20`);
      if (!Array.isArray(list)) throw new Error("unexpected service list from render");
      for (const entry of list) {
        const service = asRecord(asRecord(entry).service);
        if (service.name === spec.name) return asService(service);
      }
      return null;
    },
    async create(spec) {
      const created = asRecord(
        await call("POST", ENDPOINTS.services, {
          type: "web_service",
          name: spec.name,
          ownerId: options.ownerId,
          repo: spec.repo,
          branch: spec.branch,
          rootDir: spec.rootDir,
          autoDeploy: "no",
          serviceDetails: {
            runtime: "node",
            region: spec.region,
            envSpecificDetails: { buildCommand: spec.buildCommand, startCommand: spec.startCommand },
          },
        }),
      );
      const service = asService(created.service ?? created);
      log(`render: created service ${service.name}`);
      return deploy(service, spec);
    },
    async update(spec, resource) {
      log(`render: updating service ${resource.name}`);
      return deploy(resource, spec);
    },
    async health(resource) {
      const service = asRecord(await call("GET", ENDPOINTS.service(resource.id)));
      const suspended = service.suspended === "suspended";
      return { ok: !suspended, detail: suspended ? "suspended" : "running" };
    },
  };
}
