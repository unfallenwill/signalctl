export interface FakeRequest {
  method: string;
  /** Pathname without the query string. */
  path: string;
  url: string;
  headers: Record<string, string>;
  rawBody: string | undefined;
  body: unknown;
}

export interface FakeReply {
  /** HTTP status, 404 when omitted. */
  status?: number;
  /** Exact response text — use for numbers JSON.parse would round. */
  raw?: string;
  /** Response text, serialized as JSON. */
  json?: unknown;
}

/** A fetch that refuses everything, so a test that forgets its routes cannot reach the network. */
export function blockNetwork(): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('network is blocked in tests');
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/**
 * Stand-in for Grafana, routed by `"METHOD /path"`. Replies 404 `Data source not found`
 * to anything unrouted and records every request it saw.
 */
export function fakeGrafana(routes: Record<string, FakeReply>): {
  requests: FakeRequest[];
  restore: () => void;
} {
  const previous = globalThis.fetch;
  const requests: FakeRequest[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(url));
    const method = (init?.method ?? 'GET').toUpperCase();
    const rawBody = typeof init?.body === 'string' ? init.body : undefined;
    requests.push({
      method,
      path: target.pathname,
      url: target.toString(),
      headers: lowercaseKeys(init?.headers),
      rawBody,
      body: rawBody === undefined ? undefined : JSON.parse(rawBody)
    });
    const reply = routes[`${method} ${target.pathname}`];
    const text = reply?.raw ?? JSON.stringify(reply?.json ?? { message: 'Data source not found' });
    return new Response(text, {
      status: reply?.status ?? 404,
      headers: { 'content-type': 'application/json' }
    });
  }) as typeof fetch;
  return {
    requests,
    restore: () => {
      globalThis.fetch = previous;
    }
  };
}

const reply = (json: unknown, status = 200): FakeReply => ({ json, status });

export const ok = (json: unknown): FakeReply => reply(json);

function lowercaseKeys(headers: HeadersInit | undefined): Record<string, string> {
  const entries = new Headers(headers ?? {}).entries();
  return Object.fromEntries([...entries].map(([name, value]) => [name.toLowerCase(), value]));
}

export const datasource = (uid: string, name: string, type: string): FakeReply =>
  reply({ id: 1, uid, name, type, url: 'http://db', access: 'proxy', isDefault: false });

export const forbidden = (): FakeReply => reply({ message: 'Forbidden' }, 403);

/** A successful `results.A` envelope. */
export const queryOk = (frames: unknown): FakeReply =>
  reply({ results: { A: { status: 200, frames } } });

/** A failed query: Grafana answers 400 but still wraps the reason in `results.A`. */
export const queryFailed = (result: Record<string, unknown>): FakeReply =>
  reply({ results: { A: { frames: [], ...result } } }, 400);
