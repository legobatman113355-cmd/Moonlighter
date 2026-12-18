import { describe, expect, it, vi } from "vitest";

const handlers = new Map<string, (event: any) => void>();
const store = new Map<string, Map<string, unknown>>();
const cache = {
  addAll: vi.fn(async () => {}),
  put: vi.fn(async (req: any, res: unknown) => void store.get("moonlighter-shell-v1")?.set(req.url, res)),
};
const fake: any = {
  addEventListener: (name: string, fn: (event: any) => void) => handlers.set(name, fn),
  location: { origin: "http://phone.test" },
  skipWaiting: vi.fn(async () => {}),
  clients: { claim: vi.fn(async () => {}) },
  fetch: vi.fn(),
  caches: {
    open: vi.fn(async () => cache),
    keys: vi.fn(async () => ["old-cache", "moonlighter-shell-v1"]),
    delete: vi.fn(async () => true),
    match: vi.fn(async (req: any) => store.get("moonlighter-shell-v1")?.get(req.url)),
  },
};
store.set("moonlighter-shell-v1", new Map());
vi.stubGlobal("self", fake);
const path = "../public/sw.js";
await import(/* @vite-ignore */ path);

const fetchEvent = (url: string, method = "GET") => {
  const event: any = { request: { url, method }, respondWith: vi.fn() };
  handlers.get("fetch")!(event);
  return event;
};

describe("service worker", () => {
  it("caches the shell on install and drops old caches on activate", async () => {
    const install: any = { waitUntil: vi.fn() };
    handlers.get("install")!(install);
    await install.waitUntil.mock.calls[0][0];
    expect(cache.addAll).toHaveBeenCalledWith(expect.arrayContaining(["index.html", "app.js", "styles.css"]));
    expect(fake.skipWaiting).toHaveBeenCalled();

    const activate: any = { waitUntil: vi.fn() };
    handlers.get("activate")!(activate);
    await activate.waitUntil.mock.calls[0][0];
    expect(fake.caches.delete).toHaveBeenCalledWith("old-cache");
    expect(fake.caches.delete).not.toHaveBeenCalledWith("moonlighter-shell-v1");
    expect(fake.clients.claim).toHaveBeenCalled();
  });

  it("never handles /api/, /health, other origins or non-GET requests", () => {
    for (const event of [
      fetchEvent("http://phone.test/api/tonight"),
      fetchEvent("http://phone.test/api/events?key=x"),
      fetchEvent("http://phone.test/health"),
      fetchEvent("http://other.test/app.js"),
      fetchEvent("http://phone.test/app.js", "POST"),
    ]) {
      expect(event.respondWith).not.toHaveBeenCalled();
    }
  });

  it("goes to the network first and stores good answers", async () => {
    const response = { ok: true, clone: () => "copy" };
    fake.fetch.mockResolvedValueOnce(response);
    const event = fetchEvent("http://phone.test/app.js");
    expect(await event.respondWith.mock.calls[0][0]).toBe(response);
    await Promise.resolve();
    expect(cache.put).toHaveBeenCalled();
  });

  it("does not store failed answers", async () => {
    cache.put.mockClear();
    fake.fetch.mockResolvedValueOnce({ ok: false, clone: () => "copy" });
    const event = fetchEvent("http://phone.test/missing.js");
    await event.respondWith.mock.calls[0][0];
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("falls back to the cache when the network fails, then to an error response", async () => {
    fake.fetch.mockRejectedValueOnce(new Error("offline"));
    const event2 = fetchEvent("http://phone.test/app.js");
    expect(await event2.respondWith.mock.calls[0][0]).toBe("copy");
    fake.fetch.mockRejectedValueOnce(new Error("offline"));
    const event3 = fetchEvent("http://phone.test/never-cached.js");
    const result = await event3.respondWith.mock.calls[0][0];
    expect(result.type).toBe("error");
  });
});
