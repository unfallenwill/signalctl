import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../run.js';
import { VERSION } from '../version.js';
import { datasource, type FakeReply, fakeGrafana, ok, queryOk } from './_fakeGrafana.js';

const ENV_KEYS = [
  'GRAFANA_SERVER',
  'GRAFANA_TOKEN',
  'GRAFANA_METRICS_UID',
  'GRAFANA_LOGS_UID',
  'GRAFANA_TRACES_UID',
  'NO_COLOR',
  'FORCE_COLOR'
] as const;

const stdout: string[] = [];
const stderr: string[] = [];
const originalWrite = { out: process.stdout.write, err: process.stderr.write };
const originalTty = process.stdout.isTTY;
let saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.TERM = 'xterm-256color';
  stdout.length = 0;
  stderr.length = 0;
  process.stdout.write = ((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
});

afterEach(() => {
  process.stdout.write = originalWrite.out;
  process.stderr.write = originalWrite.err;
  process.stdout.isTTY = originalTty;
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

const run = (argv: string[]) => runCli(argv);
const out = () => stdout.join('');
const errText = () => stderr.join('');
const errJson = () => JSON.parse(errText()) as { error: string; message: string; detail: unknown };
const noColors = (text: string) => expect(text).not.toContain('\u001b');

const PROM = 'prometheus';
const METRICS = [{ uid: 'm1', name: 'Prometheus', type: PROM, isDefault: false }];
const M = '/api/datasources/proxy/uid/m1';
const vector = (result: unknown[] = []) =>
  ok({ status: 'success', data: { resultType: 'vector', result } });
const LIST = { 'GET /api/datasources': ok(METRICS) };
const configured = () => {
  process.env.GRAFANA_SERVER = 'http://env';
  process.env.GRAFANA_TOKEN = 'env-tok';
  process.env.GRAFANA_METRICS_UID = 'm1';
};

describe('runCli: global flags on a real command line', () => {
  it.each([
    '--server http://flagged --token flag-tok metrics labels',
    'metrics --server http://flagged --token flag-tok labels',
    'metrics labels --server http://flagged --token flag-tok',
    '--server=http://flagged --token=flag-tok metrics labels',
    'metrics --server=http://flagged --token=flag-tok labels',
    'metrics labels --server=http://flagged --token=flag-tok'
  ])('honors the flags in "%s"', async (line) => {
    const g = fakeGrafana({
      ...LIST,
      [`GET ${M}/api/v1/labels`]: ok({ status: 'success', data: ['job'] })
    });
    try {
      expect(await run(line.split(' '))).toBe(0);
      expect(g.requests.length).toBeGreaterThan(0);
      for (const request of g.requests) {
        expect(request.url.startsWith('http://flagged/')).toBe(true);
        expect(request.headers.authorization).toBe('Bearer flag-tok');
      }
    } finally {
      g.restore();
    }
  });

  it('a flag beats the environment', async () => {
    configured();
    const g = fakeGrafana({ [`GET ${M}/api/v1/labels`]: ok({ status: 'success', data: ['job'] }) });
    try {
      await run(['metrics', 'labels', '--server', 'http://flagged']);
      expect(
        g.requests[0]?.url.startsWith('http://flagged/api/datasources/proxy/uid/m1/api/v1/labels?')
      ).toBe(true);
    } finally {
      g.restore();
    }
  });

  it('a flag value that citty would drop stays out of the query', async () => {
    configured();
    const g = fakeGrafana({ [`GET ${M}/api/v1/query`]: vector() });
    try {
      await run(['metrics', 'query', '--server', 'http://wrong', 'up']);
      expect(g.requests).toHaveLength(1);
      const url = new URL(g.requests[0]?.url ?? '');
      expect(url.origin).toBe('http://wrong');
      expect(url.searchParams.get('query')).toBe('up');
    } finally {
      g.restore();
    }
  });

  it('an empty flag value is refused instead of falling back to the environment', async () => {
    configured();
    const g = fakeGrafana({});
    try {
      expect(await run(['datasources', 'list', '--server='])).toBe(1);
      expect(errJson().message).toContain('--server');
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('an unknown flag is named, corrected and sends nothing', async () => {
    configured();
    const g = fakeGrafana({});
    try {
      expect(await run(['datasources', 'list', '--formt', 'table'])).toBe(1);
      const env = errJson();
      expect(env.error).toBe('validation_error');
      expect(env.message).toContain('--formt');
      expect(env.message).toContain('did you mean --format?');
      expect(out()).toBe('');
      noColors(errText());
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('an invalid --format lists the valid values and sends nothing', async () => {
    configured();
    const g = fakeGrafana({});
    try {
      expect(await run(['metrics', 'query', 'up', '--format', 'yaml'])).toBe(1);
      expect(errJson().message).toMatch(/"yaml".*json.*ndjson.*table/);
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it.each([
    ['bogus', /unknown command "bogus".*Available commands: .*logs/],
    ['datasources', /needs a subcommand.*Available commands: list, query/],
    ['metrics query', /missing required argument <PROMQL>.*PromQL expression/],
    ['version extra', /unexpected argument "extra"/],
    ['metrics labels -x', /unknown option -x/]
  ])('the usage mistake "%s" is a validation_error', async (line, pattern) => {
    const g = fakeGrafana({});
    try {
      expect(await run(line.split(' '))).toBe(1);
      const env = errJson();
      expect(env.error).toBe('validation_error');
      expect(env.message).toMatch(pattern);
      noColors(errText());
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('no arguments at all is a usage error, not a silent success', async () => {
    expect(await run([])).toBe(1);
    expect(errJson().message).toMatch(/"signalctl" needs a subcommand.*metrics/);
    expect(out()).toBe('');
  });

  it('--no-color removes colors from a table on a terminal', async () => {
    configured();
    process.env.FORCE_COLOR = '1';
    process.stdout.isTTY = true;
    const g = fakeGrafana({ [`GET ${M}/api/v1/query`]: vector([{ metric: {}, value: [1, '2'] }]) });
    try {
      await run(['metrics', 'query', 'up', '--format', 'table']);
      expect(out()).toContain('\u001b[');
      stdout.length = 0;
      await run(['--no-color', 'metrics', 'query', 'up', '--format', 'table']);
      noColors(out());
    } finally {
      g.restore();
    }
  });

  it('group aliases resolve', async () => {
    configured();
    const g = fakeGrafana(LIST);
    try {
      expect(await run(['ds', 'list'])).toBe(0);
      expect(g.requests.map((r) => r.path)).toEqual(['/api/datasources']);
    } finally {
      g.restore();
    }
  });
});

describe('runCli: help and version', () => {
  it.each([
    [['--help']],
    [['-h']],
    [['metrics', '--help']],
    [['metrics', 'labels', '--help']],
    [['datasources', 'list', '--help']],
    [['datasources', 'query', '--help']]
  ])('the help for %j lists every global flag', async (argv) => {
    expect(await run(argv)).toBe(0);
    for (const flag of [
      '--server',
      '--token',
      '--metrics-uid',
      '--logs-uid',
      '--traces-uid',
      '--no-color'
    ]) {
      expect(out()).toContain(flag);
    }
    noColors(out());
    expect(errText()).toBe('');
  });

  it('leaf help keeps EXAMPLE, RETURNS and NOTES', async () => {
    await run(['metrics', 'query', '--help']);
    for (const section of ['EXAMPLE', 'RETURNS', 'NOTES']) expect(out()).toContain(section);
    expect(out()).toContain('rate(http_requests_total[5m])');
  });

  it('help for an unknown command shows the root usage', async () => {
    await run(['bogus', '--help']);
    expect(out()).toContain('COMMANDS');
    expect(out()).toContain('metrics');
  });

  it('--version prints the version object', async () => {
    expect(await run(['--version'])).toBe(0);
    expect(out()).toBe(`${JSON.stringify({ name: 'signalctl', version: VERSION })}\n`);
  });
});

describe('runCli: failures carry their cause', () => {
  const fail = async (reply: FakeReply, argv: string[]) => {
    configured();
    const g = fakeGrafana({ [`GET ${M}/api/v1/query`]: reply });
    try {
      expect(await run(argv)).toBe(1);
      expect(out()).toBe('');
      noColors(errText());
      return errJson();
    } finally {
      g.restore();
    }
  };

  it('an upstream 400 keeps status, path and JSON body', async () => {
    const body = { status: 'error', errorType: 'bad_data', error: '1:1: parse error' };
    const env = await fail({ status: 400, json: body }, ['metrics', 'query', '(']);
    expect(env.error).toBe('validation_error');
    expect(env.message).toContain('1:1: parse error');
    expect(env.detail).toMatchObject({ status: 400, method: 'GET', body });
    expect((env.detail as { path: string }).path).toContain(`${M}/api/v1/query?query=%28`);
  });

  it('an error wrapped in HTTP 200 keeps the whole response', async () => {
    const body = { status: 'error', errorType: 'bad_data', error: 'boom', data: { result: [] } };
    const env = await fail(ok(body), ['metrics', 'query', '(']);
    expect(env.error).toBe('validation_error');
    expect(env.message).toContain('boom');
    expect(env.detail).toMatchObject({ error: 'boom', status: 'error' });
  });

  it('VictoriaMetrics answers a query it cannot parse with 422: the query is still what is wrong', async () => {
    const body = { status: 'error', errorType: '422', error: 'singleExpr: unexpected token' };
    const env = await fail({ status: 422, json: body }, ['metrics', 'query', '(']);
    expect(env.error).toBe('validation_error');
    expect(env.message).toContain('HTTP 422');
    expect(env.message).not.toContain('HTTP 400');
    expect(env.message).toContain('singleExpr: unexpected token');
    expect(env.message).not.toContain('422: ');
    expect(env.detail).toMatchObject({ status: 422, body });
  });

  it('a non-JSON upstream body is kept as text', async () => {
    const env = await fail({ status: 500, raw: 'boom' }, ['metrics', 'query', 'up']);
    expect(env.error).toBe('server_error');
    expect(env.detail).toMatchObject({ status: 500, body: 'boom' });
  });

  it('404 names the datasource uid', async () => {
    const env = await fail({ status: 404, json: { message: 'data source not found' } }, [
      'metrics',
      'query',
      'up'
    ]);
    expect(env.error).toBe('not_found');
    expect(env.message).toContain('"m1"');
    expect(env.message).toContain('signalctl datasources list');
  });

  it('a 404 the datasource itself sent is not blamed on the uid', async () => {
    const env = await fail({ status: 404, json: { message: 'label not found' } }, [
      'metrics',
      'query',
      'up'
    ]);
    expect(env.error).toBe('not_found');
    expect(env.message).toContain('The datasource "m1" has nothing at this path');
    expect(env.message).not.toContain('No datasource has uid');
  });

  it('403 on a proxy path names the datasource', async () => {
    const env = await fail({ status: 403, json: { message: 'Forbidden' } }, [
      'metrics',
      'query',
      'up'
    ]);
    expect(env.error).toBe('auth_error');
    expect(env.message).toContain('Forbidden');
    expect(env.message).toContain('"m1"');
  });

  it('401 on the datasource list names the permission', async () => {
    process.env.GRAFANA_SERVER = 'http://env';
    process.env.GRAFANA_TOKEN = 'env-tok';
    const g = fakeGrafana({
      'GET /api/datasources': { status: 401, json: { message: 'Invalid token' } }
    });
    try {
      expect(await run(['metrics', 'labels'])).toBe(1);
      const env = errJson();
      expect(env.error).toBe('auth_error');
      expect(env.message).toContain('Invalid token');
      expect(env.message).toContain('datasources:read');
    } finally {
      g.restore();
    }
  });

  it('never prints the token, even when a message echoes arguments', async () => {
    configured();
    await run(['version', 'sekrit-token', '--token', 'sekrit-token']);
    expect(errText()).not.toContain('sekrit-token');
    expect(errText()).toContain('***');
    await run(['version', 'sekrit-token', '--token=sekrit-token']);
    expect(errText()).not.toContain('sekrit-token');
  });

  it('a very short token does not shred the message', async () => {
    await run(['version', 'net', '--token', 'net']);
    expect(errJson().message).toContain('unexpected argument "net"');
  });
});

describe('runCli: output', () => {
  it('zero results print []', async () => {
    configured();
    const g = fakeGrafana({ [`GET ${M}/api/v1/query`]: vector() });
    try {
      await run(['metrics', 'query', 'up']);
      expect(out()).toBe('[]\n');
    } finally {
      g.restore();
    }
  });

  it('logs default to one JSON array, and print [] when nothing matches', async () => {
    configured();
    const L = '/api/datasources/proxy/uid/l1';
    const g = fakeGrafana({
      [`GET ${L}/select/logsql/query`]: { status: 200, raw: '' },
      'GET /api/datasources': ok([
        { uid: 'l1', name: 'Logs', type: 'victoriametrics-logs-datasource' }
      ])
    });
    try {
      await run(['logs', 'query', '*']);
      expect(out()).toBe('[]\n');
    } finally {
      g.restore();
    }
  });

  it('datasources list prints one line of JSON', async () => {
    configured();
    const g = fakeGrafana(LIST);
    try {
      await run(['datasources', 'list']);
      expect(out()).toBe(`${JSON.stringify(METRICS.map((d) => ({ ...d, url: '' })))}\n`);
    } finally {
      g.restore();
    }
  });

  it('finds the datasource by type when no uid is configured', async () => {
    process.env.GRAFANA_SERVER = 'http://env';
    process.env.GRAFANA_TOKEN = 'env-tok';
    const g = fakeGrafana({
      ...LIST,
      [`GET ${M}/api/v1/labels`]: ok({ status: 'success', data: [] })
    });
    try {
      expect(await run(['metrics', 'labels'])).toBe(0);
      expect(g.requests.map((r) => r.path)).toEqual(['/api/datasources', `${M}/api/v1/labels`]);
    } finally {
      g.restore();
    }
  });

  it('refuses to guess between two datasources of the same kind', async () => {
    process.env.GRAFANA_SERVER = 'http://env';
    process.env.GRAFANA_TOKEN = 'env-tok';
    const g = fakeGrafana({
      'GET /api/datasources': ok([...METRICS, { uid: 'm2', name: 'Other', type: PROM }])
    });
    try {
      expect(await run(['metrics', 'labels'])).toBe(1);
      const env = errJson();
      expect(env.error).toBe('validation_error');
      expect(env.message).toContain('GRAFANA_METRICS_UID');
      expect(g.requests).toHaveLength(1);
    } finally {
      g.restore();
    }
  });
});

describe('runCli: datasources query', () => {
  const frame = { schema: { fields: [{ name: 'one', type: 'number' }] }, data: { values: [[1]] } };

  it('a write is refused before any request', async () => {
    configured();
    const g = fakeGrafana({});
    try {
      expect(await run(['datasources', 'query', 'mysql', '--sql', 'UPDATE t SET a = 1'])).toBe(1);
      expect(errJson().error).toBe('validation_error');
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('works with the global flags in the middle of the command line', async () => {
    const g = fakeGrafana({
      'GET /api/datasources/uid/mysql': datasource('mysql', 'mysql', 'mysql'),
      'POST /api/ds/query': queryOk([frame])
    });
    try {
      expect(
        await run([
          'datasources',
          '--server',
          'http://flagged',
          'query',
          'mysql',
          '--token',
          'flag-tok',
          '--sql',
          'SELECT 1'
        ])
      ).toBe(0);
      expect(out()).toBe('[{"one":1}]\n');
      const query = g.requests.find((r) => r.path === '/api/ds/query');
      expect(query?.url).toBe('http://flagged/api/ds/query');
      expect(query?.headers.authorization).toBe('Bearer flag-tok');
      expect(query?.body).toMatchObject({
        queries: [{ refId: 'A', datasource: { uid: 'mysql' }, rawSql: 'SELECT 1', format: 'table' }]
      });
    } finally {
      g.restore();
    }
  });
});

describe('runCli: help shows the full command path', () => {
  it('a leaf usage line can be copied as is', async () => {
    await run(['datasources', 'query', '--help']);
    expect(out()).toContain('USAGE signalctl datasources query [OPTIONS] <DATASOURCE>');
  });

  it('a group points at the full path of its subcommands', async () => {
    await run(['metrics', '--help']);
    expect(out()).toContain('Use signalctl metrics <command> --help');
    expect(out()).toContain('USAGE signalctl metrics');
  });

  it('group aliases are shown next to their command', async () => {
    await run(['--help']);
    expect(out()).toContain('datasources, datasource, ds');
    await run(['bogus']);
    expect(errJson().message).toContain('datasources (datasource, ds)');
    expect(errJson().detail).toMatchObject({ help: 'signalctl <command> --help' });
  });
});
