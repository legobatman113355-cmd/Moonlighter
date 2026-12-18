import { describe, expect, it, vi } from "vitest";

const path = "../public/api.js";
const { createClient, ApiError }: any = await import(/* @vite-ignore */ path);

function memory(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    data,
  };
}

const reply = (status: number, body: unknown) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

class FakeSource {
  static last: FakeSource;
  readyState = 0;
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  listeners = new Map<string, (m: { data: string }) => void>();
  constructor(readonly url: string) {
    FakeSource.last = this;
  }
  addEventListener(name: string, fn: (m: { data: string }) => void) {
    this.listeners.set(name, fn);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

function setup(fetchImpl: any, stored: Record<string, string> = { "moonlighter.key": "KEY123" }) {
  const storage = memory(stored);
  const fetch = vi.fn(fetchImpl);
  const client = createClient({ fetch, storage, EventSource: FakeSource });
  return { storage, fetch, client };
}

describe("api client", () => {
  it("sends the bearer key on GET and POST", async () => {
    const { client, fetch } = setup(async () => reply(200, { ok: true }));
    await client.get("/api/tonight");
    await client.post("/api/stop");
    await client.post("/api/topup", { tokens: 5 });
    const calls = fetch.mock.calls as any[][];
    expect(calls[0]![1].headers.authorization).toBe("Bearer KEY123");
    expect(calls[0]![1].method).toBe("GET");
    expect(calls[1]![1].body).toBe("{}");
    expect(calls[2]![1].body).toBe('{"tokens":5}');
    expect(calls[2]![1].headers["content-type"]).toBe("application/json");
  });

  it("clears the key on a 401 and reports unpaired", async () => {
    const { client, storage } = setup(async () => reply(401, { error: "missing or wrong device key" }));
    const unpaired = vi.fn();
    client.onUnpaired(unpaired);
    await expect(client.get("/api/needs")).rejects.toMatchObject({ status: 401 });
    expect(storage.data.has("moonlighter.key")).toBe(false);
    expect(client.hasKey()).toBe(false);
    expect(unpaired).toHaveBeenCalledTimes(1);
  });

  it("reports unpaired without calling the server when there is no key", async () => {
    const { client, fetch } = setup(async () => reply(200, {}), {});
    const unpaired = vi.fn();
    client.onUnpaired(unpaired);
    await expect(client.get("/api/needs")).rejects.toBeInstanceOf(ApiError);
    expect(fetch).not.toHaveBeenCalled();
    expect(unpaired).toHaveBeenCalled();
  });

  it("shows the server's error message, or a status line, and a network failure as status 0", async () => {
    const a = setup(async () => reply(400, { error: "tokens must be a whole number" }));
    await expect(a.client.post("/api/topup", { tokens: 0 })).rejects.toThrow("tokens must be a whole number");
    const b = setup(async () => ({ status: 502, ok: false, json: async () => Promise.reject(new Error("html")) }));
    await expect(b.client.get("/api/tonight")).rejects.toThrow("502");
    const c = setup(async () => Promise.reject(new TypeError("fetch failed")));
    await expect(c.client.get("/api/tonight")).rejects.toMatchObject({ status: 0 });
    expect(c.client.hasKey()).toBe(true);
  });

  it("pairs without a key and stores the device key and name", async () => {
    const { client, storage, fetch } = setup(async () => reply(200, { deviceKey: "NEWKEY" }), {});
    await client.pair("tok", "My phone");
    const call = (fetch.mock.calls as any[][])[0]!;
    expect(call[0]).toBe("/api/pair");
    expect(call[1].headers.authorization).toBeUndefined();
    expect(JSON.parse(call[1].body)).toEqual({ token: "tok", name: "My phone" });
    expect(storage.data.get("moonlighter.key")).toBe("NEWKEY");
    expect(client.deviceName()).toBe("My phone");
  });

  it("surfaces a pairing error and a 401 while pairing does not count as unpaired", async () => {
    const { client, storage } = setup(async () => reply(401, { error: "pairing token is wrong, expired or already used" }), {});
    const unpaired = vi.fn();
    client.onUnpaired(unpaired);
    await expect(client.pair("bad", "x")).rejects.toThrow("pairing token is wrong");
    expect(unpaired).not.toHaveBeenCalled();
    expect(storage.data.size).toBe(0);
  });

  it("rejects a pairing reply without a key", async () => {
    const { client } = setup(async () => reply(200, {}), {});
    await expect(client.pair("t", "n")).rejects.toThrow("no device key");
  });

  it("streams: states, events, and a key in the query only", () => {
    const { client } = setup(async () => reply(200, {}));
    const events: unknown[] = [];
    const states: string[] = [];
    const close = client.stream((e: unknown) => events.push(e), (s: string) => states.push(s));
    const source = FakeSource.last;
    expect(source.url).toBe("/api/events?key=KEY123");
    source.onopen?.();
    source.listeners.get("ledger")?.({ data: JSON.stringify({ at: "t", kind: "stop", detail: "d" }) });
    source.listeners.get("ledger")?.({ data: "not json" });
    source.readyState = 0;
    source.onerror?.();
    source.onopen?.();
    expect(states).toEqual(["connecting", "live", "offline", "live"]);
    expect(events).toEqual([{ at: "t", kind: "stop", detail: "d" }]);
    close();
    expect(source.closed).toBe(true);
    source.onerror?.();
    expect(states).toHaveLength(4);
  });

  it("probes the API when the stream is closed by the server, so a revoked key shows the pairing screen", async () => {
    const { client, storage, fetch } = setup(async () => reply(401, { error: "no" }));
    const unpaired = vi.fn();
    client.onUnpaired(unpaired);
    client.stream(() => {}, () => {});
    FakeSource.last.readyState = 2;
    FakeSource.last.onerror?.();
    await vi.waitFor(() => expect(unpaired).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalled();
    expect(storage.data.has("moonlighter.key")).toBe(false);
  });

  it("does not open a stream without a key", () => {
    const { client } = setup(async () => reply(200, {}), {});
    const unpaired = vi.fn();
    client.onUnpaired(unpaired);
    const close = client.stream(() => {}, () => {});
    close();
    expect(unpaired).toHaveBeenCalled();
  });

  it("never logs the key", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const { client } = setup(async () => reply(401, { error: "x" }));
    await client.get("/api/tonight").catch(() => {});
    const again = setup(async () => reply(200, {}));
    again.client.stream(() => {}, () => {});
    FakeSource.last.onerror?.();
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain("KEY123");
      spy.mockRestore();
    }
  });
});
