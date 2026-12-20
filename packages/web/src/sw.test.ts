import { describe, expect, it, vi } from "vitest";

const handlers = new Map<string, (event: any) => void>();
const store = new Map<string, Map<string, unknown>>();
const cache = {
  addAll: vi.fn(async () => {}),
  put: vi.fn(async (req: any, res: unknown) => void store.get("moonlighter-web-v2")?.set(req.url, res)),
};
const fake: any = {
  addEventListener: (name: string, fn: (event: any) => void) => handlers.set(name, fn),
  location: { origin: "https://app.test" },
  skipWaiting: vi.fn(async () => {}),
  clients: { claim: vi.fn(async () => {}) },
  fetch: vi.fn(),
  caches: {
    open: vi.fn(async () => cache),
    keys: vi.fn(async () => ["old-cache", "moonlighter-web-v2"]),
    delete: vi.fn(async () => true),
    match: vi.fn(async (req: any) => store.get("moonlighter-web-v2")?.get(req.url)),
  },
};
store.set("moonlighter-web-v2", new Map());
vi.stubGlobal("self", fake);
const path = "../public/sw.js";
await import(/* @vite-ignore */ path);

const fetchEvent = (url: string, method = "GET") => {
  const event: any = { request: { url, method }, respondWith: vi.fn() };
  handlers.get("fetch")!(event);
  return event;
};

describe("service worker", () => {
  it("caches the app's own files on install and drops old caches on activate", async () => {
    const install: any = { waitUntil: vi.fn() };
    handlers.get("install")!(install);
    await install.waitUntil.mock.calls[0][0];
    expect(cache.addAll).toHaveBeenCalledWith(expect.arrayContaining(["index.html", "app.js", "store.js", "supabase.js", "logic.js", "icons.js", "styles.css"]));
    expect(fake.skipWaiting).toHaveBeenCalled();

    const activate: any = { waitUntil: vi.fn() };
    handlers.get("activate")!(activate);
    await activate.waitUntil.mock.calls[0][0];
    expect(fake.caches.delete).toHaveBeenCalledWith("old-cache");
    expect(fake.caches.delete).not.toHaveBeenCalledWith("moonlighter-web-v2");
    expect(fake.clients.claim).toHaveBeenCalled();
  });

  it("never touches Supabase (another origin) or non-GET requests", () => {
    for (const event of [
      fetchEvent("https://proj.supabase.co/rest/v1/sessions"),
      fetchEvent("https://proj.supabase.co/auth/v1/token?grant_type=password"),
      fetchEvent("https://app.test/app.js", "POST"),
    ]) {
      expect(event.respondWith).not.toHaveBeenCalled();
    }
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("never caches the app's own /api/ requests", () => {
    cache.put.mockClear();
    const event = fetchEvent("https://app.test/api/ask");
    expect(event.respondWith).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("goes to the network first and stores good answers", async () => {
    const response = { ok: true, clone: () => "copy" };
    fake.fetch.mockResolvedValueOnce(response);
    const event = fetchEvent("https://app.test/app.js");
    expect(await event.respondWith.mock.calls[0][0]).toBe(response);
    await Promise.resolve();
    expect(cache.put).toHaveBeenCalled();
  });

  it("does not store failed answers", async () => {
    cache.put.mockClear();
    fake.fetch.mockResolvedValueOnce({ ok: false, clone: () => "copy" });
    const event = fetchEvent("https://app.test/missing.js");
    await event.respondWith.mock.calls[0][0];
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("a failed cache write does not break the response", async () => {
    cache.put.mockRejectedValueOnce(new Error("quota"));
    const response = { ok: true, clone: () => "copy" };
    fake.fetch.mockResolvedValueOnce(response);
    const event = fetchEvent("https://app.test/styles.css");
    expect(await event.respondWith.mock.calls[0][0]).toBe(response);
    await Promise.resolve();
    expect(cache.put).toHaveBeenCalled();
  });

  it("falls back to the cache when the network fails, then to an error response", async () => {
    fake.fetch.mockRejectedValueOnce(new Error("offline"));
    const event2 = fetchEvent("https://app.test/app.js");
    expect(await event2.respondWith.mock.calls[0][0]).toBe("copy");
    fake.fetch.mockRejectedValueOnce(new Error("offline"));
    const event3 = fetchEvent("https://app.test/never-cached.js");
    const result = await event3.respondWith.mock.calls[0][0];
    expect(result.type).toBe("error");
  });
});
