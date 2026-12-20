import { describe, expect, it } from "vitest";
import { createHttp, HttpError } from "./http.ts";
import { routeFetch, type FakeReply } from "./testing/route.ts";

const TOKEN = "test-token-1234567890";

function setup(replies: FakeReply[], extra: { maxRetries?: number; random?: () => number } = {}) {
  let index = 0;
  const route = routeFetch(() => replies[Math.min(index++, replies.length - 1)]!);
  const sleeps: number[] = [];
  const http = createHttp({
    fetch: route.fetch,
    baseUrl: "https://example.test",
    token: TOKEN,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: extra.random ?? (() => 0),
    maxRetries: extra.maxRetries,
  });
  return { http, route, sleeps };
}

describe("createHttp", () => {
  it("sends the bearer token and JSON", async () => {
    const { http, route } = setup([{ status: 200, body: { ok: true } }]);
    const response = await http.request("POST", "/things", { a: 1 });
    expect(response).toEqual({ status: 200, body: { ok: true }, requestId: null });
    expect(route.calls[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    expect(route.calls[0]!.body).toEqual({ a: 1 });
    expect(route.calls[0]!.url).toBe("https://example.test/things");
  });

  it("retries 429 and 5xx with growing backoff", async () => {
    const { http, route, sleeps } = setup([{ status: 429 }, { status: 503 }, { status: 200, body: {} }]);
    const response = await http.request("GET", "/x");
    expect(response.status).toBe(200);
    expect(route.calls).toHaveLength(3);
    expect(sleeps).toEqual([500, 1000]);
  });

  it("adds jitter from the injected random", async () => {
    const { http, sleeps } = setup([{ status: 500 }, { status: 200, body: {} }], { random: () => 0.5 });
    await http.request("GET", "/x");
    expect(sleeps).toEqual([625]);
  });

  it("does not retry other 4xx", async () => {
    const { http, route, sleeps } = setup([{ status: 400, body: { message: "bad" } }]);
    const response = await http.request("GET", "/x");
    expect(response.status).toBe(400);
    expect(route.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("honours Retry-After in seconds", async () => {
    const { http, sleeps } = setup([{ status: 429, headers: { "retry-after": "3" } }, { status: 200, body: {} }]);
    await http.request("GET", "/x");
    expect(sleeps).toEqual([3000]);
  });

  it("throws an HttpError after the retries are used, without token or body", async () => {
    const { http, route } = setup([{ status: 502, body: { secret: "response-body-secret" }, headers: { "x-vercel-id": "req-9" } }], {
      maxRetries: 2,
    });
    const error = await http.request("GET", "/projects").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    const failure = error as HttpError;
    expect(route.calls).toHaveLength(3);
    expect(failure.status).toBe(502);
    expect(failure.requestId).toBe("req-9");
    expect(failure.message).toContain("GET /projects");
    expect(failure.message).toContain("502");
    expect(failure.message).not.toContain(TOKEN);
    expect(failure.message).not.toContain("response-body-secret");
  });

  it("retries network errors and then throws", async () => {
    let attempts = 0;
    const http = createHttp({
      fetch: (async () => {
        attempts++;
        throw new TypeError(`connect failed for ${TOKEN}`);
      }) as typeof fetch,
      baseUrl: "https://example.test",
      token: TOKEN,
      sleep: async () => undefined,
      maxRetries: 1,
    });
    const error = (await http.request("GET", "/x").catch((e: unknown) => e)) as HttpError;
    expect(attempts).toBe(2);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.status).toBe(0);
    expect(error.message).not.toContain(TOKEN);
  });

  it("times out a request that never answers", async () => {
    const http = createHttp({
      fetch: ((_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        })) as unknown as typeof fetch,
      baseUrl: "https://example.test",
      token: TOKEN,
      sleep: async () => undefined,
      maxRetries: 0,
      timeoutMs: 20,
    });
    const error = (await http.request("GET", "/slow").catch((e: unknown) => e)) as HttpError;
    expect(error).toBeInstanceOf(HttpError);
    expect(error.message).toContain("timeout");
  });

  it.each(["x-request-id", "x-render-id", "x-vercel-id", "sb-request-id"])("captures %s as the request id", async (header) => {
    const { http } = setup([{ status: 200, body: {}, headers: { [header]: "abc-123" } }]);
    expect((await http.request("GET", "/x")).requestId).toBe("abc-123");
  });
});
