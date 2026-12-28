import type { SignalctlConfig } from './config.js';
import { SignalctlError } from './errors.js';

export interface RequestOptions {
  method?: 'GET' | 'POST';
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  timeoutMs?: number;
  proxyUid?: string;
  datasourcePath?: string;
  extraPath?: string;
  accept?: string;
}

/** What was asked of Grafana and what came back. Enough to say what failed and why. */
interface ResponseFacts {
  method: string;
  /** Path and query of the request, without the server. */
  path: string;
  proxyUid: string | undefined;
  status: number;
  text: string;
}

function buildUrl(server: string, opts: RequestOptions): string {
  const path = opts.extraPath ?? '';
  let base = server;
  if (opts.proxyUid) {
    base = `${base}/api/datasources/proxy/uid/${encodeURIComponent(opts.proxyUid)}`;
    if (opts.datasourcePath) {
      base = `${base}/${opts.datasourcePath.replace(/^\/+/, '')}`;
    }
  }
  const full = `${base}${path}`;
  if (opts.query) {
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query)) {
      if (v === undefined || v === null) continue;
      usp.set(k, String(v));
    }
    const q = usp.toString();
    if (q) return `${full}?${q}`;
  }
  return full;
}

/** The upstream body as an object when it is JSON, otherwise its first 500 characters. */
function bodyDetail(text: string): unknown {
  if (!text) return '';
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text.slice(0, 500);
  }
}

/** The reason Grafana gave, in whichever of its error shapes it appears. */
function upstreamMessage(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  let body: unknown = trimmed;
  try {
    body = JSON.parse(trimmed) as unknown;
  } catch {
    // plain text
  }
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    if (typeof record.message === 'string') return record.message;
    if (typeof record.error === 'string') {
      // VictoriaMetrics repeats the HTTP status as errorType ("422"); that prefix says nothing.
      const typed = record.errorType;
      return typeof typed === 'string' && !/^[0-9]+$/.test(typed)
        ? `${typed}: ${record.error}`
        : record.error;
    }
    return undefined;
  }
  return trimmed.slice(0, 200);
}

/** Which permission this request depends on, so a 401/403 can point at the right one. */
function permissionHint(facts: ResponseFacts): string {
  if (facts.proxyUid) return `the token needs query access to datasource "${facts.proxyUid}"`;
  if (facts.path.startsWith('/api/ds/query')) {
    return 'calling /api/ds/query needs the "datasources:query" permission';
  }
  if (facts.path.startsWith('/api/datasources')) {
    return 'listing and inspecting datasources needs the "datasources:read" permission';
  }
  return '';
}

function mapStatus(facts: ResponseFacts): SignalctlError {
  const at = `${facts.method} ${facts.path}`;
  const reason = upstreamMessage(facts.text);
  const because = reason ? `: ${reason}` : '';
  const detail = {
    status: facts.status,
    method: facts.method,
    path: facts.path,
    body: bodyDetail(facts.text)
  };
  if (facts.status === 401 || facts.status === 403) {
    const hint = permissionHint(facts);
    return new SignalctlError(
      'auth_error',
      `grafana rejected the request (HTTP ${facts.status}, ${at})${because}. Check the token (GRAFANA_TOKEN / --token)${
        hint ? `; ${hint}` : ''
      }`,
      detail
    );
  }
  if (facts.status === 404) {
    // Grafana says so itself when the uid is unknown. Any other 404 came from the datasource:
    // a trace ID, a field or an endpoint it does not have.
    const body = bodyDetail(facts.text);
    const grafanasMessage =
      typeof body === 'object' && body !== null && 'message' in body ? String(body.message) : '';
    const datasourceMissing = /data\s*source/i.test(grafanasMessage);
    const hint = !facts.proxyUid
      ? ''
      : datasourceMissing
        ? ` No datasource has uid "${facts.proxyUid}": run "signalctl datasources list" and select one with --metrics-uid, --logs-uid or --traces-uid.`
        : ` The datasource "${facts.proxyUid}" has nothing at this path: check the ID or the name in the command.`;
    return new SignalctlError(
      'not_found',
      `grafana has nothing at ${at} (HTTP 404)${because}.${hint}`,
      detail
    );
  }
  // Prometheus answers a query it cannot parse with 400, VictoriaMetrics with 422.
  if (facts.status === 400 || facts.status === 422) {
    return new SignalctlError(
      'validation_error',
      `grafana rejected the request (HTTP ${facts.status}, ${at})${because}`,
      detail
    );
  }
  if (facts.status >= 500) {
    return new SignalctlError(
      'server_error',
      `grafana upstream error (HTTP ${facts.status}, ${at})${because}`,
      detail
    );
  }
  return new SignalctlError(
    'server_error',
    `unexpected HTTP ${facts.status} from ${at}${because}`,
    detail
  );
}

async function send(
  cfg: SignalctlConfig,
  opts: RequestOptions,
  accept: string
): Promise<ResponseFacts> {
  const url = buildUrl(cfg.server, opts);
  const method = opts.method ?? 'GET';
  const path = url.startsWith(cfg.server) ? url.slice(cfg.server.length) || '/' : url;
  const timeoutMs = opts.timeoutMs ?? cfg.timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.token}`,
    Accept: opts.accept ?? accept
  };
  const init: RequestInit = { method, headers, signal: controller.signal };
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  try {
    const res = await fetch(url, init);
    const text = await res.text();
    const facts: ResponseFacts = {
      method,
      path,
      proxyUid: opts.proxyUid,
      status: res.status,
      text
    };
    if (!res.ok) throw mapStatus(facts);
    return facts;
  } catch (e) {
    if (e instanceof SignalctlError) throw e;
    if ((e as { name?: string }).name === 'AbortError') {
      throw new SignalctlError(
        'timeout',
        `request timed out after ${timeoutMs}ms (${method} ${path}). Narrow the time range (--start / --end), raise --step or lower --limit`,
        { method, path, timeoutMs }
      );
    }
    throw new SignalctlError(
      'network_error',
      `network error calling ${method} ${url}: ${(e as Error).message ?? String(e)}`,
      { url }
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function grafanaRequest<T>(cfg: SignalctlConfig, opts: RequestOptions): Promise<T> {
  const facts = await send(cfg, opts, 'application/json');
  if (!facts.text) return undefined as T;
  try {
    return JSON.parse(facts.text) as T;
  } catch {
    throw new SignalctlError(
      'parse_error',
      `failed to parse JSON response from ${facts.method} ${facts.path}`,
      {
        snippet: facts.text.slice(0, 500)
      }
    );
  }
}

export async function grafanaRequestText(
  cfg: SignalctlConfig,
  opts: RequestOptions
): Promise<string> {
  return (await send(cfg, opts, 'application/x-ndjson')).text;
}
