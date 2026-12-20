import { describe, expect, it } from "vitest";
import { createHttp } from "./http.ts";

const live = process.env.LIVE === "1";

// Read-only calls with tokens from the environment. Run with LIVE=1 to confirm the endpoint paths.
describe.skipIf(!live)("live services (read-only)", () => {
  it("lists Supabase projects", async () => {
    const http = createHttp({ fetch, baseUrl: "https://api.supabase.com", token: process.env.SUPABASE_ACCESS_TOKEN ?? "" });
    const response = await http.request("GET", "/v1/projects");
    expect(response.status).toBe(200);
  });

  it("lists Render services", async () => {
    const http = createHttp({ fetch, baseUrl: "https://api.render.com", token: process.env.RENDER_API_KEY ?? "" });
    const response = await http.request("GET", "/v1/services?limit=1");
    expect(response.status).toBe(200);
  });

  it("lists Vercel projects", async () => {
    const http = createHttp({ fetch, baseUrl: "https://api.vercel.com", token: process.env.VERCEL_TOKEN ?? "" });
    const response = await http.request("GET", "/v9/projects?limit=1");
    expect(response.status).toBe(200);
  });
});
