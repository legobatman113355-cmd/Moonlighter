export class HttpError extends Error {
  readonly status: number;
  readonly requestId: string | null;

  constructor(message: string, status: number, requestId: string | null) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.requestId = requestId;
  }
}

export interface HttpOptions {
  fetch: typeof fetch;
  baseUrl: string;
  token: string;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  maxRetries?: number;
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  body: unknown;
  requestId: string | null;
}

export interface Http {
  request(method: string, path: string, body?: unknown): Promise<HttpResponse>;
}

const REQUEST_ID_HEADERS = ["x-request-id", "x-render-id", "x-vercel-id", "sb-request-id"];
const MAX_BACKOFF_MS = 30_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestIdOf(headers: Headers): string | null {
  for (const name of REQUEST_ID_HEADERS) {
    const value = headers.get(name);
    if (value) return value;
  }
  return null;
}

function parseBody(text: string): unknown {
  if (text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function retryable(status: number): boolean {
  return status === 429 || status >= 500;
}

export function createHttp(options: HttpOptions): Http {
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const maxRetries = options.maxRetries ?? 4;
  const timeoutMs = options.timeoutMs ?? 30_000;

  function delayFor(attempt: number, retryAfter: string | null): number {
    const seconds = retryAfter === null ? Number.NaN : Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_BACKOFF_MS * 10);
    const base = Math.min(500 * 2 ** attempt, MAX_BACKOFF_MS);
    return base + Math.floor(random() * 250);
  }

  async function request(method: string, path: string, body?: unknown): Promise<HttpResponse> {
    const label = `${method} ${path}`;
    let lastStatus = 0;
    let lastId: string | null = null;
    let lastKind = "network error";
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let retryAfter: string | null = null;
      try {
        const response = await options.fetch(options.baseUrl + path, {
          method,
          headers: {
            Authorization: `Bearer ${options.token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const requestId = requestIdOf(response.headers);
        if (!retryable(response.status)) {
          return { status: response.status, body: parseBody(await response.text()), requestId };
        }
        lastStatus = response.status;
        lastId = requestId;
        lastKind = "retryable status";
        retryAfter = response.headers.get("retry-after");
      } catch (error) {
        lastStatus = 0;
        lastId = null;
        lastKind = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network error";
      }
      if (attempt < maxRetries) await sleep(delayFor(attempt, retryAfter));
    }
    throw new HttpError(`${label} failed with status ${lastStatus} (${lastKind}) after ${maxRetries + 1} attempts`, lastStatus, lastId);
  }

  return { request };
}

/** Throws an HttpError (no body, no headers) unless the response status is 2xx. */
export function expectOk(method: string, path: string, response: HttpResponse): HttpResponse {
  if (response.status < 200 || response.status >= 300) {
    throw new HttpError(`${method} ${path} failed with status ${response.status}`, response.status, response.requestId);
  }
  return response;
}
