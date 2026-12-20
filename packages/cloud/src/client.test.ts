import { describe, expect, it } from "vitest";
import { CloudError, SupabaseClient } from "./client.ts";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

type Reply = { status?: number; body?: unknown; raw?: string } | Error;

function fake(replies: (call: Call) => Reply) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: any) => {
    const call: Call = { url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const reply = replies(call);
    if (reply instanceof Error) throw reply;
    const text = reply.raw ?? (reply.body === undefined ? "" : JSON.stringify(reply.body));
    return new Response(text, { status: reply.status ?? 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const PASSWORD = "hunter2-password";
const ANON = "anon-key-123";
const tokens = (n: number, expiresIn = 3600) => ({
  access_token: `access-${n}`,
  refresh_token: `refresh-${n}`,
  expires_in: expiresIn,
  user: { id: "user-1" },
});

function make(replies: (call: Call) => Reply, clock = { t: 0 }) {
  const f = fake(replies);
  const client = new SupabaseClient({
    url: "https://x.supabase.co/",
    anonKey: ANON,
    email: "me@example.com",
    password: PASSWORD,
    fetch: f.fetchFn,
    now: () => clock.t,
  });
  return { ...f, client, clock };
}

describe("SupabaseClient", () => {
  it("signs in once and sends the token with every request", async () => {
    let signIns = 0;
    const { client, calls } = make((c) => {
      if (c.url.includes("/auth/v1/token")) return { body: tokens(++signIns) };
      return { body: [{ id: "a" }] };
    });
    expect(await client.select("sessions", { limit: "1" })).toEqual([{ id: "a" }]);
    await client.select("sessions");
    expect(signIns).toBe(1);
    expect(calls[0]?.url).toBe("https://x.supabase.co/auth/v1/token?grant_type=password");
    expect(calls[0]?.body).toEqual({ email: "me@example.com", password: PASSWORD });
    expect(calls[0]?.headers.apikey).toBe(ANON);
    expect(calls[1]?.url).toBe("https://x.supabase.co/rest/v1/sessions?limit=1");
    expect(calls[1]?.headers).toMatchObject({ apikey: ANON, authorization: "Bearer access-1", "content-type": "application/json" });
    expect(await client.userId()).toBe("user-1");
  });

  it("refreshes a minute before expiry", async () => {
    const clock = { t: 0 };
    const { client, calls } = make((c) => {
      if (c.url.endsWith("grant_type=password")) return { body: tokens(1, 120) };
      if (c.url.endsWith("grant_type=refresh_token")) return { body: tokens(2) };
      return { body: [] };
    }, clock);
    await client.select("sessions");
    clock.t = 59_000;
    await client.select("sessions");
    expect(calls.filter((c) => c.url.includes("refresh_token"))).toHaveLength(0);
    clock.t = 61_000;
    await client.select("sessions");
    const refresh = calls.find((c) => c.url.endsWith("grant_type=refresh_token"));
    expect(refresh?.body).toEqual({ refresh_token: "refresh-1" });
    expect(calls.at(-1)?.headers.authorization).toBe("Bearer access-2");
  });

  it("signs in again when the refresh is refused", async () => {
    const clock = { t: 0 };
    let signIns = 0;
    const { client, calls } = make((c) => {
      if (c.url.endsWith("grant_type=password")) return { body: tokens(++signIns, 100) };
      if (c.url.endsWith("grant_type=refresh_token")) return { status: 400, body: { error: "bad" } };
      return { body: [] };
    }, clock);
    await client.select("sessions");
    clock.t = 90_000;
    await client.select("sessions");
    expect(signIns).toBe(2);
    expect(calls.at(-1)?.headers.authorization).toBe("Bearer access-2");
  });

  it("signs in again once after a 401 and retries once", async () => {
    let signIns = 0;
    let rest = 0;
    const { client } = make((c) => {
      if (c.url.includes("/auth/")) return { body: tokens(++signIns) };
      return ++rest === 1 ? { status: 401, body: {} } : { body: [{ ok: true }] };
    });
    expect(await client.select("sessions")).toEqual([{ ok: true }]);
    expect(signIns).toBe(2);
  });

  it("gives up after a second 401", async () => {
    const { client, calls } = make((c) => (c.url.includes("/auth/") ? { body: tokens(1) } : { status: 401, body: {} }));
    await expect(client.select("sessions")).rejects.toMatchObject({ status: 401 });
    expect(calls.filter((c) => c.url.includes("/rest/"))).toHaveLength(2);
  });

  it("returns null for an empty body and sends the prefer header", async () => {
    const { client, calls } = make((c) => (c.url.includes("/auth/") ? { body: tokens(1) } : { status: 201 }));
    expect(await client.request("POST", "events", { body: { a: 1 }, prefer: "return=minimal" })).toBeNull();
    expect(calls.at(-1)?.headers.prefer).toBe("return=minimal");
    expect(await client.insert("events", { a: 1 })).toEqual([]);
    expect(calls.at(-1)?.headers.prefer).toBe("return=minimal");
  });

  it("insert and update ask for the rows back when told to", async () => {
    const { client, calls } = make((c) => (c.url.includes("/auth/") ? { body: tokens(1) } : { body: [{ id: "r" }] }));
    expect(await client.insert("sessions", { title: "t" }, { returning: true })).toEqual([{ id: "r" }]);
    expect(calls.at(-1)?.headers.prefer).toBe("return=representation");
    expect(await client.update("commands", { id: "eq.1", status: "eq.pending" }, { status: "taken" })).toEqual([{ id: "r" }]);
    const last = calls.at(-1);
    expect(last?.method).toBe("PATCH");
    expect(last?.url).toContain("commands?id=eq.1&status=eq.pending");
    expect(last?.body).toEqual({ status: "taken" });
  });

  it("throws errors that hold no secrets", async () => {
    const bodyText = "SECRET-BODY";
    const cases: Reply[] = [
      { status: 500, raw: `${PASSWORD} ${ANON} access-1 ${bodyText}` },
      { status: 200, raw: "not json" },
      new Error(`boom ${PASSWORD} ${ANON}`),
    ];
    for (const reply of cases) {
      const { client } = make((c) => (c.url.includes("/auth/") ? { body: tokens(1) } : reply));
      const error = await client.insert("events", { text: bodyText }).catch((e) => e);
      expect(error).toBeInstanceOf(CloudError);
      for (const secret of [PASSWORD, ANON, "access-1", "refresh-1", bodyText]) expect(error.message).not.toContain(secret);
    }
  });

  it("reports a failed sign-in without secrets", async () => {
    for (const reply of [{ status: 400, raw: PASSWORD }, { body: { nothing: true } }, new Error(PASSWORD)] as Reply[]) {
      const { client } = make(() => reply);
      const error = await client.select("sessions").catch((e) => e);
      expect(error).toBeInstanceOf(CloudError);
      expect(error.message).not.toContain(PASSWORD);
    }
  });

  it("fails userId when the sign-in has no user", async () => {
    const { client } = make(() => ({ body: { access_token: "a", refresh_token: "r" } }));
    await expect(client.userId()).rejects.toBeInstanceOf(CloudError);
  });

  it("returns an empty list when a select answers with an object", async () => {
    const { client } = make((c) => (c.url.includes("/auth/") ? { body: tokens(1) } : { body: { a: 1 } }));
    expect(await client.select("sessions")).toEqual([]);
  });
});
