export interface FakeReply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface RecordedCall {
  method: string;
  url: string;
  path: string;
  body: unknown;
  authorization: string | null;
}

/** A fetch that answers from `handler` and records every call. Nothing leaves the process. */
export function routeFetch(handler: (call: RecordedCall) => FakeReply): { fetch: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const parsed = new URL(url);
    const headers = new Headers(init?.headers);
    const call: RecordedCall = {
      method: init?.method ?? "GET",
      url,
      path: parsed.pathname + parsed.search,
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      authorization: headers.get("authorization"),
    };
    calls.push(call);
    const reply = handler(call);
    const text = reply.body === undefined ? "" : JSON.stringify(reply.body);
    return new Response(text, { status: reply.status, headers: reply.headers });
  };
  return { fetch: fake as typeof fetch, calls };
}

export const noSleep = async (): Promise<void> => undefined;
