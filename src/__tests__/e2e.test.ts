import type { TestContext } from 'vitest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { resolveDatasourceUid } from '../discovery.js';
import { flattenJaegerServices, flattenVlStream } from '../format.js';
import { grafanaRequest, grafanaRequestText } from '../http.js';
import { runCli } from '../run.js';
import type { JaegerServicesResponse } from '../types.js';
import { VERSION } from '../version.js';

/**
 * Checks against the real Grafana named by GRAFANA_SERVER and GRAFANA_TOKEN.
 *
 * Opt in with `INTEGRATION=1 npm test`. Everything here is read-only, but it is real traffic:
 * the datasource list, label names, service names, one log record, and SELECT 1 style statements
 * on a SQL datasource. No business table is read. A test whose datasource kind this Grafana
 * lacks is skipped; a Grafana that cannot be reached fails.
 */

interface Datasource {
  uid: string;
  name: string;
  type: string;
}

interface Result {
  code: number;
  out: string;
  err: string;
}

interface Envelope {
  error: string;
  message: string;
  detail?: { status?: number; error?: string };
}

const METRICS = ['prometheus', 'victoriametrics-metrics-datasource'];
const SQL = ['mysql', 'postgres', 'mssql'];

const ENV_KEYS = [
  'GRAFANA_SERVER',
  'GRAFANA_TOKEN',
  'GRAFANA_METRICS_UID',
  'GRAFANA_LOGS_UID',
  'GRAFANA_TRACES_UID',
  'NO_COLOR',
  'TERM'
] as const;

const SERVER = process.env.GRAFANA_SERVER ?? '';
const TOKEN = process.env.GRAFANA_TOKEN ?? '';
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
const originalWrite = { out: process.stdout.write, err: process.stderr.write };
// Captured before any test file can replace it with a stand-in.
const realFetch = globalThis.fetch;

let listing: Promise<Datasource[]> | undefined;

function datasources(): Promise<Datasource[]> {
  listing ??= grafanaRequest<Datasource[]>(loadConfig(process.env), {
    extraPath: '/api/datasources'
  });
  return listing;
}

/** The first datasource of one of these types, or undefined when this Grafana has none. */
async function findDatasource(...types: string[]): Promise<Datasource | undefined> {
  return (await datasources()).find((ds) => types.includes(ds.type));
}

/** The live server and token, no datasource UID (so discovery is what gets exercised). */
function useLiveEnv(overrides: Record<string, string | undefined> = {}): void {
  const env: Record<string, string | undefined> = {
    GRAFANA_SERVER: SERVER,
    GRAFANA_TOKEN: TOKEN,
    GRAFANA_METRICS_UID: undefined,
    GRAFANA_LOGS_UID: undefined,
    GRAFANA_TRACES_UID: undefined,
    NO_COLOR: undefined,
    TERM: 'xterm-256color',
    ...overrides
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** One command line, in-process, with its output captured. The token never reaches a log. */
async function cli(argv: string[]): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  process.stdout.write = ((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await runCli(argv);
    const text = err.join('');
    // A very short value occurs inside ordinary words; blanking it would make messages unreadable.
    return {
      code,
      out: out.join(''),
      err: TOKEN.length >= 8 ? text.split(TOKEN).join('***') : text
    };
  } finally {
    process.stdout.write = originalWrite.out;
    process.stderr.write = originalWrite.err;
  }
}

const envelope = (r: Result): Envelope => JSON.parse(r.err) as Envelope;
const isArrayOfStrings = (r: Result): boolean => {
  const value: unknown = JSON.parse(r.out);
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
};
const GLOBAL_FLAGS = [
  '--server',
  '--token',
  '--metrics-uid',
  '--logs-uid',
  '--traces-uid',
  '--no-color'
];

describe.skipIf(!process.env.INTEGRATION)('live Grafana (INTEGRATION=1)', () => {
  beforeAll(() => {
    if (!SERVER || !TOKEN) {
      throw new Error('INTEGRATION=1 needs GRAFANA_SERVER and GRAFANA_TOKEN in the environment');
    }
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    useLiveEnv();
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    globalThis.fetch = realFetch;
  });

  beforeEach(() => {
    useLiveEnv();
    globalThis.fetch = realFetch;
  });

  describe('datasource API', () => {
    it('metrics label-values returns the metric names', async () => {
      const cfg = loadConfig(process.env);
      const now = Math.floor(Date.now() / 1000);
      const raw = await grafanaRequest<{ status: string; data: string[] }>(cfg, {
        proxyUid: await resolveDatasourceUid(cfg, 'metrics'),
        datasourcePath: 'api/v1/label/__name__/values',
        query: { start: now - 86400, end: now }
      });
      expect(raw.status).toBe('success');
      expect(Array.isArray(raw.data)).toBe(true);
    });

    it('traces services returns a non-empty list', async () => {
      const cfg = loadConfig(process.env);
      const raw = await grafanaRequest<JaegerServicesResponse>(cfg, {
        proxyUid: await resolveDatasourceUid(cfg, 'traces'),
        datasourcePath: 'api/services'
      });
      expect(flattenJaegerServices(raw).length).toBeGreaterThan(0);
    });

    it('logs query returns records', async () => {
      const cfg = loadConfig(process.env);
      const text = await grafanaRequestText(cfg, {
        proxyUid: await resolveDatasourceUid(cfg, 'logs'),
        datasourcePath: 'select/logsql/query',
        query: { query: '*', limit: 3 },
        accept: 'application/x-ndjson'
      });
      const records = flattenVlStream(text);
      expect(records.length).toBeGreaterThan(0);
      expect(records[0]).toHaveProperty('_msg');
    });
  });

  describe('with no datasource UID configured', () => {
    it('prints the version object', async () => {
      const r = await cli(['version']);
      expect(r.code).toBe(0);
      expect(r.out).toBe(`${JSON.stringify({ name: 'signalctl', version: VERSION })}\n`);
    });

    it('metrics labels finds a metrics datasource by type', async () => {
      const r = await cli(['metrics', 'labels']);
      expect(r.code).toBe(0);
      expect(isArrayOfStrings(r)).toBe(true);
    });

    it('traces services finds a traces datasource by type', async () => {
      const r = await cli(['traces', 'services']);
      expect(r.code).toBe(0);
      expect(isArrayOfStrings(r)).toBe(true);
    });

    it('logs query answers with an array and honors --limit', async () => {
      const r = await cli(['logs', 'query', '*', '--limit', '1']);
      expect(r.code).toBe(0);
      expect(Array.isArray(JSON.parse(r.out))).toBe(true);
      expect(JSON.parse(r.out).length).toBeLessThanOrEqual(1);
    });

    it('zero log matches print []', async () => {
      const r = await cli(['logs', 'query', 'zzqx-no-such-log-token-8f3a', '--limit', '1']);
      expect(r.code).toBe(0);
      expect(r.out).toBe('[]\n');
    });
  });

  describe('the command line', () => {
    it.each([
      [
        'after the root, environment cleared',
        undefined,
        ['--server', SERVER, '--token', TOKEN, 'metrics', 'labels']
      ],
      ['after the group', 'http://127.0.0.1:9', ['metrics', '--server', SERVER, 'labels']],
      ['after the leaf, = form', 'http://127.0.0.1:9', ['metrics', 'labels', `--server=${SERVER}`]]
    ])('global flags work %s', async (_where, wrongServer, argv) => {
      useLiveEnv({ GRAFANA_SERVER: wrongServer, GRAFANA_TOKEN: wrongServer ? TOKEN : undefined });
      const r = await cli(argv);
      expect(r.code).toBe(0);
      expect(isArrayOfStrings(r)).toBe(true);
    });

    it('a flag beats a wrong server in the environment, and its value never becomes the query', async () => {
      useLiveEnv({ GRAFANA_SERVER: 'http://127.0.0.1:9' });
      const r = await cli(['metrics', 'query', '--server', SERVER, 'vector(1)']);
      expect(r.code).toBe(0);
      const vector: unknown = JSON.parse(r.out);
      expect(Array.isArray(vector)).toBe(true);
      expect((vector as [{ value: unknown[] }])[0]?.value[1]).toBe('1');
    });

    it('a flag pointing elsewhere is honored, not replaced by the environment', async (ctx) => {
      const ds = await findDatasource(...METRICS);
      if (!ds) return ctx.skip('needs a metrics datasource');
      const r = await cli([
        'metrics',
        'query',
        'up',
        '--metrics-uid',
        ds.uid,
        '--server',
        'http://127.0.0.1:9',
        '--token',
        'dummy'
      ]);
      expect(r.code).toBe(1);
      expect(envelope(r).error).toBe('network_error');
      expect(r.err).toContain('127.0.0.1:9');
    });

    it('a UID flag works before the root command, and in camel case after the leaf', async (ctx) => {
      const ds = await findDatasource(...METRICS);
      if (!ds) return ctx.skip('needs a metrics datasource');
      for (const argv of [
        ['--metrics-uid', ds.uid, 'metrics', 'labels'],
        ['metrics', 'labels', `--metricsUid=${ds.uid}`]
      ]) {
        const r = await cli(argv);
        expect(r.code, argv.join(' ')).toBe(0);
        expect(isArrayOfStrings(r), argv.join(' ')).toBe(true);
      }
    });

    it('an unknown flag is named and corrected before any request', async () => {
      const r = await cli(['datasources', 'list', '--formt', 'table']);
      expect(r.code).toBe(1);
      expect(r.out).toBe('');
      expect(envelope(r).error).toBe('validation_error');
      expect(envelope(r).message).toContain('--formt');
      expect(envelope(r).message).toContain('did you mean --format?');
    });

    it('a misspelled --server is rejected instead of falling back', async () => {
      useLiveEnv({ GRAFANA_SERVER: undefined, GRAFANA_TOKEN: undefined });
      const r = await cli(['datasources', 'list', `--servr=${SERVER}`]);
      expect(r.code).toBe(1);
      expect(envelope(r).error).toBe('validation_error');
      expect(envelope(r).message).toContain('did you mean --server?');
    });

    it('an invalid --format lists the valid values', async () => {
      const r = await cli(['metrics', 'query', 'up', '--format', 'yaml']);
      expect(r.code).toBe(1);
      expect(envelope(r).message).toMatch(/"yaml".*json.*ndjson.*table/);
    });

    it.each([
      ['bogus', /unknown command "bogus"/],
      ['datasources', /needs a subcommand/],
      ['metrics query', /missing required argument <PROMQL>/]
    ])('the usage mistake "%s" is a validation_error without colors', async (line, pattern) => {
      const r = await cli(line.split(' '));
      expect(r.code).toBe(1);
      const env = envelope(r);
      expect(env.error).toBe('validation_error');
      expect(env.message).toMatch(pattern);
      expect(`${env.message}${JSON.stringify(env.detail)}`).toContain('--help');
      expect(r.err).not.toContain('\u001b');
    });

    it('a query the datasource cannot parse keeps the upstream reason', async () => {
      const r = await cli(['metrics', 'query', '(']);
      expect(r.code).toBe(1);
      const env = envelope(r);
      // Prometheus answers 400, VictoriaMetrics 422.
      expect(env.error).toBe('validation_error');
      expect([400, 422]).toContain(env.detail?.status);
      expect(env.message).toContain(`HTTP ${env.detail?.status}`);
      expect(env.message).toContain(env.detail?.error ?? '');
    });

    it('404 names the path and the datasource uid', async () => {
      const r = await cli(['metrics', 'query', 'up', '--metrics-uid', 'no-such-uid-xyz']);
      expect(r.code).toBe(1);
      const env = envelope(r);
      expect(env.error).toBe('not_found');
      expect(env.message).toContain('/api/datasources/proxy/uid/no-such-uid-xyz/');
    });

    it('a rejected token is reported with the missing permission', async () => {
      useLiveEnv({ GRAFANA_SERVER: undefined, GRAFANA_TOKEN: undefined });
      const r = await cli([
        'datasources',
        'list',
        '--server',
        SERVER,
        '--token',
        'invalid-token-4'
      ]);
      expect(r.code).toBe(1);
      const env = envelope(r);
      expect(env.error).toBe('auth_error');
      expect([401, 403]).toContain(env.detail?.status);
      expect(env.message).toContain('datasources:read');
    });

    it('leaf help lists every global flag, without colors', async () => {
      const r = await cli(['datasources', 'list', '--help']);
      expect(r.code).toBe(0);
      expect(r.out).toContain('USAGE signalctl datasources list');
      for (const flag of GLOBAL_FLAGS) expect(r.out).toContain(flag);
      expect(r.out).not.toContain('\u001b');
    });
  });

  describe('datasources query', () => {
    const byName = (ds: Datasource, statement: string) =>
      cli(['datasources', 'query', ds.name, '--sql', statement]);
    const native = (ds: Datasource, model: object) =>
      cli(['datasources', 'query', ds.name, '--body', JSON.stringify(model)]);

    it('runs a read-only statement against the datasource named', async (ctx) => {
      const ds = await findDatasource(...SQL);
      if (!ds) return ctx.skip('needs a SQL datasource');
      expect(await byName(ds, 'SELECT 1 AS one')).toMatchObject({ code: 0, out: '[{"one":1}]\n' });
    });

    it('accepts the UID where it accepts the name', async (ctx) => {
      const ds = await findDatasource(...SQL);
      if (!ds) return ctx.skip('needs a SQL datasource');
      const r = await cli(['datasources', 'query', ds.uid, '--sql', 'SELECT 1 AS one']);
      expect(r).toMatchObject({ code: 0, out: '[{"one":1}]\n' });
    });

    it('keeps an integer beyond the safe range as a string with its digits intact', async (ctx) => {
      const ds = await findDatasource(...SQL);
      if (!ds) return ctx.skip('needs a SQL datasource');
      expect(await byName(ds, 'SELECT 9007199254740993 AS big')).toMatchObject({
        code: 0,
        out: '[{"big":"9007199254740993"}]\n'
      });
    });

    it('prints [] for a statement that returns no rows', async (ctx) => {
      const ds = await findDatasource(...SQL);
      if (!ds) return ctx.skip('needs a SQL datasource');
      expect(await byName(ds, 'SELECT 1 AS one WHERE 1 = 0')).toMatchObject({
        code: 0,
        out: '[]\n'
      });
    });

    it('refuses a statement that does not start with a read-only keyword, unsent', async (ctx) => {
      const ds = await findDatasource(...SQL);
      if (!ds) return ctx.skip('needs a SQL datasource');
      const r = await byName(ds, 'SELEC 1');
      expect(r.code).toBe(1);
      expect(envelope(r).error).toBe('validation_error');
      expect(envelope(r).message).toMatch(/read-only guard.*Nothing was sent/);
    });

    it('refuses a write, unsent', async (ctx) => {
      const ds = await findDatasource(...SQL);
      if (!ds) return ctx.skip('needs a SQL datasource');
      const r = await byName(ds, 'UPDATE t SET a = 1');
      expect(r.code).toBe(1);
      expect(envelope(r).error).toBe('validation_error');
      expect(envelope(r).message).toMatch(/read-only guard.*Nothing was sent/);
    });

    it('refuses a write smuggled in through --body', async (ctx) => {
      const ds = await findDatasource(...SQL);
      if (!ds) return ctx.skip('needs a SQL datasource');
      const r = await native(ds, { rawSql: 'DELETE FROM t', format: 'table' });
      expect(r.code).toBe(1);
      expect(envelope(r).error).toBe('validation_error');
      expect(envelope(r).message).toContain('read-only guard');
    });

    it('brings back the database text of a syntax error', async (ctx) => {
      const ds = await findDatasource(...SQL);
      if (!ds) return ctx.skip('needs a SQL datasource');
      const r = await byName(ds, 'SELECT * FORM t');
      expect(r.code).toBe(1);
      const env = envelope(r);
      expect(env.error).toBe('validation_error');
      expect(env.message).toContain(env.detail?.error ?? '');
      if (ds.type === 'mysql') expect(env.message).toContain('1064');
    });

    it('explains duplicate column names and suggests aliases', async (ctx) => {
      const ds = await findDatasource(...SQL);
      if (!ds) return ctx.skip('needs a SQL datasource');
      const r = await byName(ds, 'SELECT 1 AS id, 1 AS id');
      const env = envelope(r);
      expect(r.code).toBe(1);
      expect(env.error).toBe('validation_error');
      expect(env.message).toMatch(/duplicate column names.*alias/is);
    });

    it('explains an error Grafana hides instead of showing a bare "query failed"', async (ctx) => {
      const ds = await findDatasource('mysql');
      if (!ds) return ctx.skip('needs a MySQL datasource');
      const r = await byName(ds, 'SHOW TABLES');
      if (r.code === 0) {
        // This datasource has a default database, so Grafana has nothing to hide.
        expect(Array.isArray(JSON.parse(r.out))).toBe(true);
        return;
      }
      const env = envelope(r);
      expect(env.error).toBe('server_error');
      expect(env.message).toContain('inspect Grafana server log');
      expect(env.message).toMatch(/hid/i);
    });

    it('lists the visible datasources when the name matches nothing', async () => {
      const r = await cli(['datasources', 'query', 'no-such-ds', '--sql', 'SELECT 1']);
      const env = envelope(r);
      expect(r.code).toBe(1);
      expect(env.error).toBe('not_found');
      for (const ds of await datasources()) {
        expect(env.message).toContain(`${ds.uid} (name "${ds.name}"`);
      }
      // Nothing here looks like the name, so a "closest match" would send an agent to the wrong one.
      expect(env.message).not.toContain('Closest match');
    });

    it('points at --body when --sql targets a datasource that is not SQL', async (ctx) => {
      const ds = await findDatasource(...METRICS);
      if (!ds) return ctx.skip('needs a metrics datasource');
      const r = await cli(['datasources', 'query', ds.name, '--sql', 'SELECT 1']);
      expect(r.code).toBe(1);
      expect(envelope(r).error).toBe('validation_error');
      expect(envelope(r).message).toContain('--body');
    });

    it('passes the native query model to a datasource that is not SQL', async (ctx) => {
      const ds = await findDatasource(...METRICS);
      if (!ds) return ctx.skip('needs a metrics datasource');
      const r = await native(ds, { expr: 'vector(1)', instant: true });
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/^\[\{"Time":"[^"]+","Value":1\}\]\n$/);
    });

    it('keeps the labels of a value field, and only then', async (ctx) => {
      const ds = await findDatasource(...METRICS);
      if (!ds) return ctx.skip('needs a metrics datasource');
      const r = await native(ds, {
        expr: 'label_replace(vector(1), "src", "probe", "", "")',
        instant: true
      });
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/^\[\{"Time":"[^"]+","Value":1,"labels":\{"src":"probe"\}\}\]\n$/);
    });

    it('prints [] for a query without data', async (ctx) => {
      const ds = await findDatasource(...METRICS);
      if (!ds) return ctx.skip('needs a metrics datasource');
      const r = await native(ds, { expr: 'signalctl_no_such_metric_8f3a', instant: true });
      expect(r).toMatchObject({ code: 0, out: '[]\n' });
    });
  });

  describe('keeping the output small', () => {
    it('logs labels lists the field names this Grafana really has', async () => {
      const r = await cli(['logs', 'labels']);
      expect(r.code, r.err).toBe(0);
      const names: unknown = JSON.parse(r.out);
      expect(Array.isArray(names)).toBe(true);
      expect((names as string[]).length).toBeGreaterThan(0);
    });

    it('logs label-values lists the values of a field', async () => {
      const names = JSON.parse((await cli(['logs', 'labels'])).out) as string[];
      const field =
        ['severity', 'level', 'service.name', 'service', 'app', 'otelServiceName'].find((name) =>
          names.includes(name)
        ) ?? names[0];
      if (!field) return;
      const r = await cli(['logs', 'label-values', field, '--limit', '5']);
      expect(r.code, r.err).toBe(0);
      expect(Array.isArray(JSON.parse(r.out))).toBe(true);
    });

    it('logs query --fields keeps only the named fields of real records', async (ctx) => {
      const r = await cli(['logs', 'query', '*', '--limit', '3', '--fields', '_time,_msg']);
      expect(r.code, r.err).toBe(0);
      const rows = JSON.parse(r.out) as Array<Record<string, unknown>>;
      if (rows.length === 0) return ctx.skip('no logs in the last hour');
      expect(rows[0]?._msg).toBeDefined();
      for (const row of rows)
        expect(Object.keys(row).every((key) => key === '_time' || key === '_msg')).toBe(true);
    });

    it('one real result over the budget fails with result_too_large', async (ctx) => {
      const r = await cli(['logs', 'query', '*', '--limit', '1', '--max-bytes', '1']);
      if (r.code === 0) return ctx.skip('no logs in the last hour');
      expect(r.out).toBe('');
      expect(envelope(r).error).toBe('result_too_large');
      expect(envelope(r).message).toContain('--max-bytes');
    });

    it('metrics range --stats summarizes a real series', async (ctx) => {
      const ds = await findDatasource(...METRICS);
      if (!ds) return ctx.skip('needs a metrics datasource');
      const r = await cli(['metrics', 'range', 'vector(1)', '--start', '1h', '--stats']);
      expect(r.code, r.err).toBe(0);
      expect(JSON.parse(r.out)[0]).toMatchObject({
        points: expect.any(Number),
        min: 1,
        max: 1,
        last: 1
      });
    });
  });

  describe('the tool picks, the reader does not search', () => {
    interface Span {
      tags?: Array<{ key: string; value: unknown }>;
    }
    interface TraceRef {
      traceID: string;
      spans: Span[];
    }

    /** The backend's own answer, with the tool out of the way. */
    const rawGet = async <T>(
      uid: string,
      path: string,
      params: Record<string, string>
    ): Promise<T> => {
      const url = `${SERVER}/api/datasources/proxy/uid/${uid}/${path}?${new URLSearchParams(params)}`;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
      if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
      return (await res.json()) as T;
    };

    /** The first service with traces the backend itself files under error=true: the oracle. */
    const serviceWithErrorTraces = async (): Promise<
      { service: string; traces: TraceRef[] } | undefined
    > => {
      const services = JSON.parse((await cli(['traces', 'services'])).out) as string[];
      const uid = (await datasources()).find((ds) => ds.type === 'jaeger')?.uid ?? '';
      for (const service of services) {
        const oracle = await rawGet<{ data: TraceRef[] }>(uid, 'api/traces', {
          service,
          lookback: '24h',
          limit: '5',
          tags: '{"error":"true"}'
        });
        if (oracle.data?.length) return { service, traces: oracle.data };
      }
      return undefined;
    };

    // The first run of these checks passed while every error feature was dead on this Grafana:
    // the tool only looked for a boolean error tag, the backend writes "true". The oracle keeps
    // that from passing again.
    it('a trace the backend files as an error is counted as failed here', async (ctx) => {
      const found = await serviceWithErrorTraces();
      if (!found) return ctx.skip('no trace carries an error tag');
      for (const ref of found.traces.slice(0, 3)) {
        const r = await cli(['traces', 'trace', ref.traceID]);
        expect(r.code, r.err).toBe(0);
        expect(JSON.parse(r.out)[0]?.errorCount, ref.traceID).toBeGreaterThan(0);
      }
    });

    it('traces get --errors finds failures without reading every trace', async (ctx) => {
      const found = await serviceWithErrorTraces();
      if (!found) return ctx.skip('no trace carries an error tag');
      const r = await cli(['traces', 'get', found.service, '--errors', '--limit', '50']);
      expect(r.code, r.err).toBe(0);
      const rows = JSON.parse(r.out) as Array<{ errorCount: number }>;
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.errorCount).toBeGreaterThan(0);
    });

    it('traces trace --errors lists the path to the failure and nothing else', async (ctx) => {
      const found = await serviceWithErrorTraces();
      if (!found) return ctx.skip('no trace carries an error tag');
      const r = await cli(['traces', 'trace', found.traces[0]?.traceID ?? '', '--errors']);
      expect(r.code, r.err).toBe(0);
      const trace = JSON.parse(r.out)[0] as {
        spanCount: number;
        spans_shown: number;
        spans: Array<{ status: string }>;
      };
      expect(trace.spans.filter((span) => span.status === 'error').length).toBeGreaterThan(0);
      expect(trace.spans_shown).toBeLessThanOrEqual(trace.spanCount);
    });

    it('a --stats row names traces that can be opened', async () => {
      const services = JSON.parse((await cli(['traces', 'services'])).out) as string[];
      const stats = JSON.parse(
        (await cli(['traces', 'get', services[0] ?? '', '--stats', '--limit', '200'])).out
      ) as Array<{ slowest_trace: string; latest_error_trace: string | null }>;
      if (stats.length === 0) return;
      const opened = await cli(['traces', 'trace', stats[0]?.slowest_trace ?? '']);
      expect(opened.code, opened.err).toBe(0);
      expect(JSON.parse(opened.out)[0]?.traceID).toBe(stats[0]?.slowest_trace);
    });

    it('a | stats pipe returns one row per group, without the records', async () => {
      const names = JSON.parse((await cli(['logs', 'labels'])).out) as string[];
      const field =
        ['severity', 'level', 'otelServiceName', 'service.name', 'deployment.environment'].find(
          (name) => names.includes(name)
        ) ?? names[0];
      if (!field) return;
      const r = await cli([
        'logs',
        'query',
        `* | stats by (${field}) count() as n`,
        '--start',
        '1h'
      ]);
      expect(r.code, r.err).toBe(0);
      const rows = JSON.parse(r.out) as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThan(0);
      // VictoriaLogs writes the counts as strings
      for (const row of rows) {
        expect(typeof row[field]).toBe('string');
        expect(typeof row.n).toBe('string');
        expect(row.n).toMatch(/^\d+$/);
      }
      expect(r.out).not.toContain('"_msg"');
    });

    it('logs label-values counts the records per value', async (ctx) => {
      const names = JSON.parse((await cli(['logs', 'labels'])).out) as string[];
      const field =
        ['severity', 'level', 'otelServiceName', 'deployment.environment'].find((name) =>
          names.includes(name)
        ) ?? names[0];
      if (!field) return ctx.skip('no log field in the last hour');
      const r = await cli(['logs', 'label-values', field, '--limit', '5']);
      expect(r.code, r.err).toBe(0);
      const rows = JSON.parse(r.out) as Array<{ value: string; hits: number }>;
      for (const row of rows) {
        expect(typeof row.value).toBe('string');
        // 0 when the field has more distinct values than the limit
        expect(typeof row.hits).toBe('number');
      }
    });

    it('--around marks each match among its neighbours', async (ctx) => {
      const r = await cli(['logs', 'query', '*', '--around', '2', '--matches', '3']);
      expect(r.code, r.err).toBe(0);
      const rows = JSON.parse(r.out) as Array<{ _chunk: number; _match?: boolean; _time: string }>;
      if (rows.length === 0) return ctx.skip('no logs in the last hour');
      const chunks = new Map<number, typeof rows>();
      for (const row of rows) chunks.set(row._chunk, [...(chunks.get(row._chunk) ?? []), row]);
      expect(chunks.size).toBeGreaterThan(0);
      for (const group of chunks.values()) {
        expect(group.filter((row) => row._match === true)).toHaveLength(1);
        // at most two before, the match and two after, oldest first
        expect(group.length).toBeLessThanOrEqual(5);
        const times = group.map((row) => row._time);
        expect([...times].sort()).toEqual(times);
      }
    });

    it('metrics query --top keeps the highest series only, highest first', async () => {
      const promql =
        'vector(1) or label_replace(vector(2), "x", "y", "", "") or label_replace(vector(3), "z", "w", "", "")';
      const r = await cli(['metrics', 'query', promql, '--top', '2']);
      expect(r.code, r.err).toBe(0);
      const values = (JSON.parse(r.out) as Array<{ value: [number, string] }>).map(
        (row) => row.value[1]
      );
      expect(values).toEqual(['3', '2']);
    });
  });

  describe('traces in compact form', () => {
    it('traces get --stats ranks the operations of a service', async () => {
      const services = JSON.parse((await cli(['traces', 'services'])).out) as string[];
      expect(services.length).toBeGreaterThan(0);
      const r = await cli(['traces', 'get', services[0] ?? '', '--stats', '--limit', '200']);
      expect(r.code, r.err).toBe(0);
      const stats = JSON.parse(r.out) as Array<Record<string, unknown>>;
      for (const row of stats) {
        expect(row).toMatchObject({ operation: expect.any(String), traces: expect.any(Number) });
      }
    });

    it('traces trace prints a compact span list of a real trace', async (ctx) => {
      const services = JSON.parse((await cli(['traces', 'services'])).out) as string[];
      const summaries = JSON.parse(
        (await cli(['traces', 'get', services[0] ?? '', '--lookback', '24h', '--limit', '50'])).out
      ) as Array<{ traceID: string; spanCount: number }>;
      const withSpans = summaries.find((summary) => summary.spanCount > 0);
      if (!withSpans) return ctx.skip('no traces with spans in the last day');
      const r = await cli(['traces', 'trace', withSpans.traceID]);
      expect(r.code, r.err).toBe(0);
      const trace = JSON.parse(r.out)[0] as { spans: Array<Record<string, unknown>> };
      expect(trace.spans.length).toBe(withSpans.spanCount);
      expect(trace.spans[0]).toMatchObject({
        depth: expect.any(Number),
        service: expect.any(String),
        operation: expect.any(String),
        duration_us: expect.any(Number)
      });
      // span IDs and tags are what --raw is for
      expect(r.out).not.toContain('"spanID"');
      expect(r.out).not.toContain('"tags"');
    });
  });

  describe('finding what a SQL datasource holds', () => {
    const sql = async (ctx: TestContext, statement: string) => {
      const ds = await findDatasource('mysql');
      if (!ds) {
        ctx.skip('needs a MySQL datasource');
        return undefined;
      }
      return cli(['datasources', 'query', ds.name, '--sql', statement]);
    };

    it('SHOW DATABASES lists the databases', async (ctx) => {
      const r = await sql(ctx, 'SHOW DATABASES');
      if (!r) return;
      expect(r.code, r.err).toBe(0);
      expect(JSON.parse(r.out).length).toBeGreaterThan(0);
    });

    it('information_schema.tables lists tables without a default database', async (ctx) => {
      const r = await sql(
        ctx,
        "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys') LIMIT 5"
      );
      if (!r) return;
      expect(r.code, r.err).toBe(0);
      expect(Array.isArray(JSON.parse(r.out))).toBe(true);
    });
  });
});
