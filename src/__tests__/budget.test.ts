import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../run.js';
import type { FakeReply } from './_fakeGrafana.js';
import { datasource, fakeGrafana, ok, queryOk } from './_fakeGrafana.js';

// The output side of the commands, driven through real command lines: the byte budget,
// field projection, empty-result hints, compact traces, statistics and log field discovery.

const ENV_KEYS = [
  'GRAFANA_SERVER',
  'GRAFANA_TOKEN',
  'GRAFANA_METRICS_UID',
  'GRAFANA_LOGS_UID',
  'GRAFANA_TRACES_UID',
  'NO_COLOR'
] as const;

const stdout: string[] = [];
const stderr: string[] = [];
const originalWrite = { out: process.stdout.write, err: process.stderr.write };
let saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  // Explicit UIDs keep every request on the datasource it names.
  process.env.GRAFANA_SERVER = 'https://g';
  process.env.GRAFANA_TOKEN = 'tok';
  process.env.GRAFANA_METRICS_UID = 'm1';
  process.env.GRAFANA_LOGS_UID = 'l1';
  process.env.GRAFANA_TRACES_UID = 't1';
  stdout.length = 0;
  stderr.length = 0;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

const run = async (argv: string[]) => {
  process.stdout.write = ((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    return await runCli(argv);
  } finally {
    process.stdout.write = originalWrite.out;
    process.stderr.write = originalWrite.err;
  }
};
const out = () => stdout.join('');
const outJson = () => JSON.parse(out()) as unknown;
const warnings = () => stderr.map((line) => JSON.parse(line) as Record<string, unknown>);
const envelope = () => JSON.parse(stderr.join('')) as { error: string; message: string };

const M = '/api/datasources/proxy/uid/m1';
const L = '/api/datasources/proxy/uid/l1';
const T = '/api/datasources/proxy/uid/t1';
const vector = (result: unknown[]) =>
  ok({ status: 'success', data: { resultType: 'vector', result } });
const series = (job: string) => ({ metric: { job }, value: [1, '1'] });
const jaeger = (data: unknown) => ok({ data, total: 1, limit: 20, offset: 0 });

const span = (
  spanID: string,
  operationName: string,
  start: number,
  duration: number,
  extra = {}
) => ({
  traceID: 't1',
  spanID,
  operationName,
  references: [],
  startTime: start,
  duration,
  tags: [],
  processID: 'p1',
  ...extra
});
const trace = {
  traceID: 't1',
  processes: { p1: { serviceName: 'frontend' }, p2: { serviceName: 'cart' } },
  spans: [
    span('a', 'GET /cart', 1_000_000, 5000),
    span('b', 'SELECT cart', 1_001_000, 3000, {
      processID: 'p2',
      references: [{ refType: 'CHILD_OF', traceID: 't1', spanID: 'a' }],
      tags: [{ key: 'error', value: true }]
    })
  ]
};
const logs = (count: number, pad = 20) =>
  Array.from({ length: count }, (_, i) =>
    JSON.stringify({
      _time: '2026-01-01T00:00:00Z',
      _msg: `message ${i} ${'x'.repeat(pad)}`,
      severity: 'INFO'
    })
  ).join('\n');

describe('byte budget', () => {
  it('prints the results that fit and says on stderr what was left out', async () => {
    const g = fakeGrafana({
      [`GET ${M}/api/v1/query`]: vector([series('a'), series('b'), series('c')])
    });
    try {
      expect(await run(['metrics', 'query', 'up', '--max-bytes', '110'])).toBe(0);
      expect(outJson()).toEqual([series('a'), series('b')]);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatchObject({
        warning: 'result_truncated',
        returned: 2,
        total: 3,
        budget_bytes: 110
      });
      expect(String(warnings()[0]?.hint)).toContain('--max-bytes');
    } finally {
      g.restore();
    }
  });

  it('the default budget of 25000 bytes applies when the flag is absent', async () => {
    const g = fakeGrafana({
      [`GET ${L}/select/logsql/query`]: { status: 200, raw: logs(200, 300) }
    });
    try {
      expect(await run(['logs', 'query', '*', '--limit', '200'])).toBe(0);
      const shown = outJson() as unknown[];
      expect(shown.length).toBeGreaterThan(10);
      expect(shown.length).toBeLessThan(200);
      expect(warnings()[0]).toMatchObject({
        warning: 'result_truncated',
        total: 200,
        budget_bytes: 25_000
      });
      expect(String(warnings()[0]?.hint)).toContain('--fields');
    } finally {
      g.restore();
    }
  });

  it('--max-bytes 0 removes the budget', async () => {
    const g = fakeGrafana({ [`GET ${M}/api/v1/query`]: vector([series('a'), series('b')]) });
    try {
      expect(await run(['metrics', 'query', 'up', '--max-bytes=0'])).toBe(0);
      expect(outJson()).toEqual([series('a'), series('b')]);
      expect(stderr).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('a single result too large to print fails instead of passing for an empty one', async () => {
    const huge = {
      ...trace,
      spans: [{ ...trace.spans[0], tags: [{ key: 'blob', value: 'y'.repeat(3000) }] }]
    };
    const g = fakeGrafana({ [`GET ${T}/api/traces/t1`]: jaeger([huge]) });
    try {
      expect(await run(['traces', 'trace', 't1', '--raw', '--max-bytes', '500'])).toBe(1);
      expect(out()).toBe('');
      expect(envelope().error).toBe('result_too_large');
      expect(envelope().message).toContain('Drop --raw');
    } finally {
      g.restore();
    }
  });

  it('a malformed --max-bytes is refused before any request', async () => {
    const g = fakeGrafana({});
    try {
      expect(await run(['metrics', 'query', 'up', '--max-bytes=-5'])).toBe(1);
      expect(envelope()).toMatchObject({ error: 'validation_error' });
      expect(envelope().message).toContain('--max-bytes');
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('ndjson output honors the budget too', async () => {
    const g = fakeGrafana({ [`GET ${L}/select/logsql/query`]: { status: 200, raw: logs(5, 200) } });
    try {
      expect(await run(['logs', 'query', '*', '--format', 'ndjson', '--max-bytes', '300'])).toBe(0);
      expect(out().trim().split('\n')).toHaveLength(1);
      expect(warnings()[0]).toMatchObject({ warning: 'result_truncated', total: 5 });
    } finally {
      g.restore();
    }
  });
});

describe('logs query --fields', () => {
  const records = [
    {
      _time: '2026-01-01T00:00:00Z',
      _msg: 'boom',
      severity: 'ERROR',
      otelSpanID: 'abc',
      scope: { name: 'x' }
    },
    { _time: '2026-01-01T00:00:01Z', _msg: 'ok' }
  ];
  const reply = { status: 200, raw: records.map((record) => JSON.stringify(record)).join('\n') };

  it('keeps only the listed fields', async () => {
    const g = fakeGrafana({ [`GET ${L}/select/logsql/query`]: reply });
    try {
      expect(await run(['logs', 'query', '*', '--fields', '_time,_msg'])).toBe(0);
      expect(outJson()).toEqual([
        { _time: '2026-01-01T00:00:00Z', _msg: 'boom' },
        { _time: '2026-01-01T00:00:01Z', _msg: 'ok' }
      ]);
      expect(stderr).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('names a requested field that no record has', async () => {
    const g = fakeGrafana({ [`GET ${L}/select/logsql/query`]: reply });
    try {
      expect(await run(['logs', 'query', '*', '--fields', '_msg,severity,typo'])).toBe(0);
      expect(outJson()).toEqual([{ _msg: 'boom', severity: 'ERROR' }, { _msg: 'ok' }]);
      expect(warnings()).toEqual([
        {
          warning: 'missing_fields',
          fields: ['typo'],
          hint: expect.stringContaining('signalctl logs labels')
        }
      ]);
    } finally {
      g.restore();
    }
  });

  it('fails, listing what does exist, when none of the fields is on any record', async () => {
    const g = fakeGrafana({ [`GET ${L}/select/logsql/query`]: reply });
    try {
      expect(await run(['logs', 'query', '*', '--fields', 'level,service'])).toBe(1);
      expect(out()).toBe('');
      expect(envelope().error).toBe('validation_error');
      for (const present of ['_msg', '_time', 'severity', 'otelSpanID']) {
        expect(envelope().message).toContain(present);
      }
    } finally {
      g.restore();
    }
  });

  it('an empty --fields is a usage mistake', async () => {
    const g = fakeGrafana({});
    try {
      expect(await run(['logs', 'query', '*', '--fields='])).toBe(1);
      expect(envelope().error).toBe('validation_error');
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('no records is not a field mistake', async () => {
    const g = fakeGrafana({ [`GET ${L}/select/logsql/query`]: { status: 200, raw: '' } });
    try {
      expect(await run(['logs', 'query', '*', '--fields', '_msg'])).toBe(0);
      expect(out()).toBe('[]\n');
      expect(warnings()[0]).toMatchObject({ warning: 'empty_result' });
    } finally {
      g.restore();
    }
  });
});

describe('empty results say what to check', () => {
  // [kind, command line, discovery command the hint names, route, reply]
  const cases: Array<[string, string[], string, string, FakeReply]> = [
    [
      'logs',
      ['logs', 'query', 'no-such-thing'],
      'signalctl logs labels',
      `GET ${L}/select/logsql/query`,
      { status: 200, raw: '' }
    ],
    [
      'metrics',
      ['metrics', 'query', 'no_such_metric'],
      'signalctl metrics label-values __name__',
      `GET ${M}/api/v1/query`,
      vector([])
    ],
    [
      'traces',
      ['traces', 'get', 'no-such-service'],
      'signalctl traces services',
      `GET ${T}/api/traces`,
      jaeger([])
    ]
  ];

  it.each(cases)(
    'a %s query with no result hints at the discovery command',
    async (_kind, argv, hint, route, reply) => {
      const g = fakeGrafana({ [route]: reply });
      try {
        expect(await run([...argv])).toBe(0);
        expect(out()).toBe('[]\n');
        expect(warnings()).toEqual([
          { warning: 'empty_result', hint: expect.stringContaining(hint) }
        ]);
      } finally {
        g.restore();
      }
    }
  );
});

describe('datasources query with no rows', () => {
  it('prints [] and says how to check the names in the statement', async () => {
    const g = fakeGrafana({
      'GET /api/datasources/uid/mysql': datasource('mysql', 'mysql', 'mysql'),
      'POST /api/ds/query': queryOk([])
    });
    try {
      expect(await run(['datasources', 'query', 'mysql', '--sql', 'SELECT 1 WHERE 1 = 0'])).toBe(0);
      expect(out()).toBe('[]\n');
      expect(warnings()).toEqual([
        { warning: 'empty_result', hint: expect.stringContaining('information_schema.tables') }
      ]);
    } finally {
      g.restore();
    }
  });
});

describe('traces', () => {
  it('trace prints a compact span list by default, without tags or span IDs', async () => {
    const g = fakeGrafana({ [`GET ${T}/api/traces/t1`]: jaeger([trace]) });
    try {
      expect(await run(['traces', 'trace', 't1'])).toBe(0);
      expect(outJson()).toEqual([
        {
          traceID: 't1',
          startTime: '1970-01-01T00:00:01.000Z',
          duration_us: 5000,
          spanCount: 2,
          errorCount: 1,
          spans: [
            {
              depth: 0,
              service: 'frontend',
              operation: 'GET /cart',
              offset_us: 0,
              duration_us: 5000,
              status: 'unset'
            },
            {
              depth: 1,
              service: 'cart',
              operation: 'SELECT cart',
              offset_us: 1000,
              duration_us: 3000,
              status: 'error'
            }
          ],
          spans_shown: 2
        }
      ]);
      expect(out()).not.toContain('spanID');
    } finally {
      g.restore();
    }
  });

  it('trace --raw is the full Jaeger JSON', async () => {
    const g = fakeGrafana({ [`GET ${T}/api/traces/t1`]: jaeger([trace]) });
    try {
      expect(await run(['traces', 'trace', 't1', '--raw'])).toBe(0);
      expect(outJson()).toEqual([trace]);
    } finally {
      g.restore();
    }
  });

  it('get --stats describes the service asked about, with a traceID to open', async () => {
    // two traces: frontend calls cart; cart's span fails in both
    const g = fakeGrafana({
      [`GET ${T}/api/traces`]: jaeger([
        { ...trace, traceID: '1' },
        {
          ...trace,
          traceID: '2',
          spans: [trace.spans[0], { ...trace.spans[1], operationName: 'INSERT cart' }]
        }
      ])
    });
    try {
      await run(['traces', 'get', 'frontend', '--stats']);
      expect(outJson()).toEqual([
        {
          operation: 'GET /cart',
          spans: 2,
          traces: 2,
          error_spans: 0,
          error_rate: 0,
          p50_us: 5000,
          p95_us: 5000,
          max_us: 5000,
          slowest_trace: '1',
          latest_error_trace: null
        }
      ]);
      stdout.length = 0;
      stderr.length = 0;
      await run(['traces', 'get', 'cart', '--stats']);
      expect(outJson()).toEqual([
        {
          operation: 'INSERT cart',
          spans: 1,
          traces: 1,
          error_spans: 1,
          error_rate: 1,
          p50_us: 3000,
          p95_us: 3000,
          max_us: 3000,
          slowest_trace: '2',
          latest_error_trace: '2'
        },
        {
          operation: 'SELECT cart',
          spans: 1,
          traces: 1,
          error_spans: 1,
          error_rate: 1,
          p50_us: 3000,
          p95_us: 3000,
          max_us: 3000,
          slowest_trace: '1',
          latest_error_trace: '1'
        }
      ]);
    } finally {
      g.restore();
    }
  });

  it('get picks the failed and the slow traces instead of leaving them to be found by reading', async () => {
    const healthyChild = { ...trace.spans[1], tags: [] };
    const slow = {
      ...trace,
      traceID: 'slow',
      spans: [{ ...trace.spans[0], duration: 9_000_000 }, trace.spans[1]]
    };
    const g = fakeGrafana({
      [`GET ${T}/api/traces`]: jaeger([
        { ...trace, traceID: 'ok', spans: [trace.spans[0], healthyChild] },
        trace,
        slow
      ])
    });
    const ids = () => (outJson() as Array<{ traceID: string }>).map((row) => row.traceID);
    try {
      // each command prints a fresh answer, so the previous one is dropped before the next
      await run(['traces', 'get', 'frontend', '--errors']);
      expect(ids()).toEqual(['t1', 'slow']);
      stdout.length = 0;
      await run(['traces', 'get', 'frontend', '--min-duration', '2s']);
      expect(ids()).toEqual(['slow']);
      stdout.length = 0;
      await run(['traces', 'get', 'frontend', '--errors', '--min-duration', '2s']);
      expect(ids()).toEqual(['slow']);
      stdout.length = 0;
      await run(['traces', 'get', 'frontend']);
      expect(ids()).toEqual(['ok', 't1', 'slow']);
    } finally {
      g.restore();
    }
  });

  it('a filter that keeps nothing says how many traces there were to pick from', async () => {
    const g = fakeGrafana({
      [`GET ${T}/api/traces`]: jaeger([trace, { ...trace, traceID: 't2' }])
    });
    try {
      expect(await run(['traces', 'get', 'frontend', '--min-duration', '1h'])).toBe(0);
      expect(out()).toBe('[]\n');
      expect(warnings()[0]?.hint).toBe(
        'None of the 2 traces fetched passed --min-duration 1h. Raise --limit for a wider sample, or loosen the filter.'
      );
    } finally {
      g.restore();
    }
  });

  it('a duration without a unit is refused before any request', async () => {
    const g = fakeGrafana({});
    try {
      expect(await run(['traces', 'get', 'frontend', '--min-duration', '500'])).toBe(1);
      expect(envelope()).toMatchObject({ error: 'validation_error' });
      expect(envelope().message).toContain(
        '--min-duration needs a duration like 500ms, 2s or 1.5m, not "500"'
      );
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('get --raw --stats is refused without a request', async () => {
    const g = fakeGrafana({});
    try {
      expect(await run(['traces', 'get', 'frontend', '--raw', '--stats'])).toBe(1);
      expect(envelope().error).toBe('validation_error');
      expect(envelope().message).toContain('--raw and --stats');
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });
});

describe('logs query --around', () => {
  const QUERY = `GET ${L}/select/logsql/query`;
  const T0 = '2026-01-01T00:00:';
  const rec = (second: string, _msg: string, _stream_id = 's1') => ({
    _time: `${T0}${second}Z`,
    _msg,
    _stream_id
  });
  const lines = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n');

  /** A Grafana that answers the matches, then the records around each match it is asked about. */
  function serve(matches: unknown[]) {
    const original = globalThis.fetch;
    const requests: URL[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push(url);
      const query = url.searchParams.get('query') ?? '';
      if (!query.includes('stream_context')) {
        const limit = Number(url.searchParams.get('limit'));
        return new Response(lines(matches.slice(0, limit)), { status: 200 });
      }
      const time = /_time:"([^"]+)"/.exec(query)?.[1] ?? '';
      const stream = /_stream_id:"([^"]+)"/.exec(query)?.[1] ?? '';
      const shifted = (seconds: number) =>
        new Date(Date.parse(time) + seconds * 1000).toISOString().replace('.000Z', 'Z');
      const match = { _time: time, _msg: 'panic', _stream_id: stream };
      return new Response(
        lines([
          { ...rec('', 'before'), _time: shifted(-1), _stream_id: stream },
          match,
          { ...rec('', 'after'), _time: shifted(1), _stream_id: stream },
          { _time: time, _msg: '---', _stream_id: stream }
        ]),
        { status: 200 }
      );
    }) as typeof fetch;
    return { requests, restore: () => (globalThis.fetch = original) };
  }

  it('asks for the matches, then for the records around each one', async () => {
    const g = serve([rec('10', 'panic', 's1'), rec('20', 'panic', 's2')]);
    try {
      expect(await run(['logs', 'query', 'panic', '--around', '3'])).toBe(0);
      expect(g.requests).toHaveLength(3);
      const first = g.requests[0]?.searchParams;
      expect(first?.get('query')).toBe('panic');
      expect(first?.get('limit')).toBe('5');
      expect(first?.get('start')).toBeDefined();
      const second = g.requests[1]?.searchParams;
      expect(second?.get('query')).toBe(
        'panic _stream_id:"s1" _time:"2026-01-01T00:00:10Z" | stream_context before 3 after 3'
      );
      expect(second?.get('limit')).toBe('8');
      expect(outJson()).toEqual([
        { _time: `${T0}09Z`, _msg: 'before', _stream_id: 's1', _chunk: 1 },
        { _time: `${T0}10Z`, _msg: 'panic', _stream_id: 's1', _match: true, _chunk: 1 },
        { _time: `${T0}11Z`, _msg: 'after', _stream_id: 's1', _chunk: 1 },
        { _time: `${T0}19Z`, _msg: 'before', _stream_id: 's2', _chunk: 2 },
        { _time: `${T0}20Z`, _msg: 'panic', _stream_id: 's2', _match: true, _chunk: 2 },
        { _time: `${T0}21Z`, _msg: 'after', _stream_id: 's2', _chunk: 2 }
      ]);
    } finally {
      g.restore();
    }
  });

  it('--matches bounds how many matches get context, and so how many requests go out', async () => {
    const g = serve([rec('10', 'panic'), rec('20', 'panic'), rec('30', 'panic')]);
    try {
      expect(await run(['logs', 'query', 'panic', '--around', '1', '--matches', '2'])).toBe(0);
      expect(g.requests).toHaveLength(3);
      expect(g.requests[0]?.searchParams.get('limit')).toBe('2');
      expect(new Set((outJson() as Array<{ _chunk: number }>).map((row) => row._chunk))).toEqual(
        new Set([1, 2])
      );
    } finally {
      g.restore();
    }
  });

  it('a whole match fits or is left out; --limit never cuts into one', async () => {
    const g = serve([rec('10', 'panic'), rec('20', 'panic')]);
    try {
      expect(await run(['logs', 'query', 'panic', '--around', '1', '--limit', '4'])).toBe(0);
      expect((outJson() as unknown[]).length).toBe(3);
      expect(warnings()).toEqual([
        {
          warning: 'result_truncated',
          returned: 3,
          total: 6,
          budget_bytes: 25_000,
          hint: expect.stringMatching(/--around.*1 of 2 matches shown/)
        }
      ]);
    } finally {
      g.restore();
    }
  });

  it('one match whose records do not fit the budget fails whole', async () => {
    const g = serve([rec('10', 'panic')]);
    try {
      expect(await run(['logs', 'query', 'panic', '--around', '1', '--max-bytes', '40'])).toBe(1);
      expect(out()).toBe('');
      expect(envelope().error).toBe('result_too_large');
      expect(envelope().message).toContain('around one match');
    } finally {
      g.restore();
    }
  });

  it('--fields keeps the named fields, and the marks', async () => {
    const g = serve([{ ...rec('10', 'panic', 's1'), noise: 'x' }]);
    try {
      expect(await run(['logs', 'query', 'panic', '--around', '1', '--fields', '_time,_msg'])).toBe(
        0
      );
      expect(outJson()).toEqual([
        { _time: `${T0}09Z`, _msg: 'before', _chunk: 1 },
        { _time: `${T0}10Z`, _msg: 'panic', _match: true, _chunk: 1 },
        { _time: `${T0}11Z`, _msg: 'after', _chunk: 1 }
      ]);
    } finally {
      g.restore();
    }
  });

  it('a match without stream and time is shown alone, without a second request', async () => {
    const g = serve([{ _msg: 'panic' }]);
    try {
      expect(await run(['logs', 'query', 'panic', '--around', '1'])).toBe(0);
      expect(g.requests).toHaveLength(1);
      expect(outJson()).toEqual([{ _msg: 'panic', _match: true, _chunk: 1 }]);
    } finally {
      g.restore();
    }
  });

  it('no match still prints [] with the usual hint', async () => {
    const g = serve([]);
    try {
      expect(await run(['logs', 'query', 'zzqx', '--around', '2'])).toBe(0);
      expect(g.requests).toHaveLength(1);
      expect(out()).toBe('[]\n');
      expect(warnings()[0]).toMatchObject({ warning: 'empty_result' });
    } finally {
      g.restore();
    }
  });

  it('without --around the expression is sent as written', async () => {
    const g = fakeGrafana({ [QUERY]: { status: 200, raw: '{"_msg":"panic"}' } });
    try {
      await run(['logs', 'query', 'panic']);
      expect(g.requests[0]?.url).toContain(`query=panic&`);
      expect(outJson()).toEqual([{ _msg: 'panic' }]);
    } finally {
      g.restore();
    }
  });

  it.each([
    [['panic', '--around', '0'], 'positive integer'],
    [['panic', '--around', 'abc'], 'positive integer'],
    [['panic', '--around', '2', '--matches', '21'], 'cannot be more than 20'],
    [['panic', '--matches', '3'], 'it needs --around'],
    [['panic | fields _time', '--around', '2'], 'must be filters only']
  ])('%j is refused before any request', async (argv, wording) => {
    const g = fakeGrafana({});
    try {
      expect(await run(['logs', 'query', ...argv])).toBe(1);
      expect(envelope().error).toBe('validation_error');
      expect(envelope().message).toContain(wording);
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });
});
describe('metrics range --stats', () => {
  const matrix = () =>
    ok({
      status: 'success',
      data: {
        resultType: 'matrix',
        result: [
          {
            metric: { job: 'a' },
            values: [
              [1, '1'],
              [2, '2'],
              [3, '3']
            ]
          },
          {
            metric: { job: 'b' },
            values: [
              [1, '10'],
              [2, '20']
            ]
          }
        ]
      }
    });

  it('prints one row of numbers per series', async () => {
    const g = fakeGrafana({ [`GET ${M}/api/v1/query_range`]: matrix() });
    try {
      expect(await run(['metrics', 'range', 'up', '--stats'])).toBe(0);
      expect(outJson()).toEqual([
        { metric: { job: 'a' }, points: 3, min: 1, max: 3, avg: 2, last: 3 },
        { metric: { job: 'b' }, points: 2, min: 10, max: 20, avg: 15, last: 20 }
      ]);
    } finally {
      g.restore();
    }
  });

  it('renders as a table on request', async () => {
    const g = fakeGrafana({ [`GET ${M}/api/v1/query_range`]: matrix() });
    try {
      expect(await run(['metrics', 'range', 'up', '--stats', '--format', 'table'])).toBe(0);
      expect(out()).toContain('METRIC');
      expect(out()).toContain('AVG');
      expect(out()).toContain('{"job":"b"}');
      expect(out()).toContain('15');
    } finally {
      g.restore();
    }
  });
});

describe('log field discovery', () => {
  const NAMES = `GET ${L}/select/logsql/field_names`;
  const VALUES = `GET ${L}/select/logsql/field_values`;

  it('logs labels asks field_names, with the query the endpoint insists on', async () => {
    const g = fakeGrafana({
      [NAMES]: ok({
        values: [
          { value: '_msg', hits: 41 },
          { value: 'rare', hits: 1 }
        ]
      })
    });
    try {
      expect(await run(['logs', 'labels'])).toBe(0);
      expect(out()).toBe('["_msg","rare"]\n');
      const params = new URL(g.requests[0]?.url ?? '').searchParams;
      expect(params.get('query')).toBe('*');
      expect(params.get('start')).toBeDefined();
      expect(params.get('end')).toBeDefined();
    } finally {
      g.restore();
    }
  });

  it('logs labels --query looks only at the matching records', async () => {
    const g = fakeGrafana({ [NAMES]: ok({ values: [] }) });
    try {
      await run(['logs', 'labels', '--query', 'severity:ERROR', '--start', '24h']);
      expect(new URL(g.requests[0]?.url ?? '').searchParams.get('query')).toBe('severity:ERROR');
    } finally {
      g.restore();
    }
  });

  it('logs label-values prints a count per value', async () => {
    const g = fakeGrafana({
      [VALUES]: ok({
        values: [
          { value: 'ERROR', hits: 41 },
          { value: 'INFO', hits: 5 }
        ]
      })
    });
    try {
      expect(await run(['logs', 'label-values', 'severity', '--limit', '7'])).toBe(0);
      expect(out()).toBe('[{"value":"ERROR","hits":41},{"value":"INFO","hits":5}]\n');
      const params = new URL(g.requests[0]?.url ?? '').searchParams;
      expect(params.get('field')).toBe('severity');
      expect(params.get('query')).toBe('*');
      expect(params.get('limit')).toBe('7');
    } finally {
      g.restore();
    }
  });

  it('logs label-values --query counts only the matching records', async () => {
    const g = fakeGrafana({ [VALUES]: ok({ values: [] }) });
    try {
      await run(['logs', 'label-values', 'service.name', '--query', 'severity:ERROR']);
      expect(new URL(g.requests[0]?.url ?? '').searchParams.get('query')).toBe('severity:ERROR');
    } finally {
      g.restore();
    }
  });

  it('an answer of another shape is a parse error, never a wrong list', async () => {
    const g = fakeGrafana({ [NAMES]: { status: 200, raw: '{"values":["_msg"]}' } });
    try {
      expect(await run(['logs', 'labels'])).toBe(1);
      expect(out()).toBe('');
      expect(envelope().error).toBe('parse_error');
      expect(envelope().message).toContain('logs labels');
    } finally {
      g.restore();
    }
  });

  it('a value without its count is a parse error too', async () => {
    const g = fakeGrafana({ [VALUES]: ok({ values: [{ value: 'x' }] }) });
    try {
      expect(await run(['logs', 'label-values', 'severity'])).toBe(1);
      expect(envelope().error).toBe('parse_error');
    } finally {
      g.restore();
    }
  });
});
describe('argument names', () => {
  it.each([
    ['metrics', 'query', '<PROMQL>'],
    ['metrics', 'range', '<PROMQL>'],
    ['logs', 'query', '<LOGSQL>'],
    ['metrics', 'series', '<SELECTOR>'],
    ['metrics', 'label-values', '<LABEL>']
  ] as const)('%s %s names its argument %s', async (group, leaf, name) => {
    expect(await run([group, leaf, '--help'])).toBe(0);
    expect(out()).toContain(`USAGE signalctl ${group} ${leaf}`);
    expect(out()).toContain(name);
  });

  it('a missing positional is named after what it is', async () => {
    await run(['logs', 'query']);
    expect(envelope().message).toContain('<LOGSQL>');
  });
});

describe('the backend filters traces first', () => {
  it('--errors and --min-duration are sent to the server, not only applied here', async () => {
    const g = fakeGrafana({ [`GET ${T}/api/traces`]: jaeger([]) });
    try {
      await run(['traces', 'get', 'frontend', '--errors', '--min-duration', '2s']);
      const params = new URL(g.requests[0]?.url ?? '').searchParams;
      expect(params.get('tags')).toBe('{"error":"true"}');
      expect(params.get('minDuration')).toBe('2s');
      await run(['traces', 'get', 'frontend']);
      const plain = new URL(g.requests[1]?.url ?? '').searchParams;
      expect(plain.has('tags')).toBe(false);
      expect(plain.has('minDuration')).toBe(false);
    } finally {
      g.restore();
    }
  });
});

describe('the trace window', () => {
  // A backend in the shape of VictoriaTraces: it applies start/end, in Unix microseconds, and
  // ignores lookback. A window that is not sent as absolute bounds comes back unfiltered.
  const windowed = (traces: { traceID: string; startTime: number }[]) => {
    const previous = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (url: string | URL) => {
      urls.push(String(url));
      const params = new URL(String(url)).searchParams;
      const start = Number(params.get('start'));
      const end = Number(params.get('end'));
      const data = traces.filter((t) => t.startTime >= start && t.startTime <= end);
      return new Response(JSON.stringify({ data, total: data.length, limit: 20, offset: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }) as typeof fetch;
    return {
      urls,
      restore: () => {
        globalThis.fetch = previous;
      }
    };
  };
  const aged = (traceID: string, minutesAgo: number) => {
    const startTime = (Date.now() - minutesAgo * 60_000) * 1000;
    return { ...trace, traceID, spans: [span('a', 'GET /cart', startTime, 5000)], startTime };
  };

  it.each([
    ['1m', 0],
    ['5m', 1],
    ['1h', 2]
  ])(
    '--lookback %s finds %i of a trace from 2 minutes ago and one from 20',
    async (lookback, found) => {
      const g = windowed([aged('recent', 2), aged('old', 20)]);
      try {
        expect(await run(['traces', 'get', 'frontend', '--lookback', lookback])).toBe(0);
        expect(outJson()).toHaveLength(found);
      } finally {
        g.restore();
      }
    }
  );

  it('sends one clock reading as absolute bounds in Unix microseconds', async () => {
    const g = windowed([]);
    try {
      const before = Date.now() * 1000;
      expect(await run(['traces', 'get', 'frontend', '--lookback', '90s'])).toBe(0);
      const after = Date.now() * 1000;
      const params = new URL(g.urls[0] ?? '').searchParams;
      const start = Number(params.get('start'));
      const end = Number(params.get('end'));
      // The same reading at both ends: the window is exactly --lookback long, not a moment more.
      expect(end - start).toBe(90 * 1_000_000);
      expect(end).toBeGreaterThanOrEqual(before);
      expect(end).toBeLessThanOrEqual(after);
    } finally {
      g.restore();
    }
  });

  it('searches the last hour when --lookback is left out', async () => {
    const g = windowed([]);
    try {
      expect(await run(['traces', 'get', 'frontend'])).toBe(0);
      const params = new URL(g.urls[0] ?? '').searchParams;
      expect(Number(params.get('end')) - Number(params.get('start'))).toBe(3_600 * 1_000_000);
    } finally {
      g.restore();
    }
  });

  it.each(['0m', '-5m', '1.5h', 'soon', ''])(
    'refuses --lookback "%s" before asking the backend',
    async (lookback) => {
      const g = windowed([aged('recent', 2)]);
      try {
        expect(await run(['traces', 'get', 'frontend', '--lookback', lookback])).toBe(1);
        expect(g.urls).toHaveLength(0);
        expect(envelope().error).toBe('validation_error');
        expect(envelope().message).toContain('--lookback');
      } finally {
        g.restore();
      }
    }
  );
});

describe('traces trace --errors', () => {
  // root -> healthy, and root -> failed
  const tree = {
    ...trace,
    spans: [
      trace.spans[0],
      {
        ...trace.spans[0],
        spanID: 'h',
        operationName: 'GET /health',
        references: [{ refType: 'CHILD_OF', traceID: 't1', spanID: 'a' }]
      },
      trace.spans[1]
    ]
  };
  const ROUTE = `GET ${T}/api/traces/t1`;

  it('lists the failed span and the path to it, and leaves healthy siblings out', async () => {
    const g = fakeGrafana({ [ROUTE]: jaeger([tree]) });
    try {
      expect(await run(['traces', 'trace', 't1', '--errors'])).toBe(0);
      expect(outJson()).toMatchObject([
        {
          traceID: 't1',
          spanCount: 3,
          errorCount: 1,
          spans_shown: 2,
          spans: [
            { depth: 0, operation: 'GET /cart' },
            { depth: 1, operation: 'SELECT cart', status: 'error' }
          ]
        }
      ]);
      expect(out()).not.toContain('GET /health');
    } finally {
      g.restore();
    }
  });

  it('without --errors every span is listed', async () => {
    const g = fakeGrafana({ [ROUTE]: jaeger([tree]) });
    try {
      await run(['traces', 'trace', 't1']);
      expect(outJson()).toMatchObject([{ spanCount: 3, spans_shown: 3 }]);
    } finally {
      g.restore();
    }
  });

  it('a trace where nothing failed prints [] and says why', async () => {
    const healthy = { ...trace, spans: [trace.spans[0]] };
    const g = fakeGrafana({ [ROUTE]: jaeger([healthy]) });
    try {
      expect(await run(['traces', 'trace', 't1', '--errors'])).toBe(0);
      expect(out()).toBe('[]\n');
      expect(warnings()[0]?.hint).toMatch(
        /No span of this trace failed.*drop --errors to see its 1 spans/
      );
    } finally {
      g.restore();
    }
  });

  it('--raw with --errors is refused before any request', async () => {
    const g = fakeGrafana({});
    try {
      expect(await run(['traces', 'trace', 't1', '--raw', '--errors'])).toBe(1);
      expect(envelope().message).toContain('--raw and --errors cannot be combined');
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });
});

describe('metrics --top', () => {
  const Q = `GET ${M}/api/v1/query`;
  const R = `GET ${M}/api/v1/query_range`;

  it('an instant query keeps the N highest series, highest first', async () => {
    const g = fakeGrafana({
      [Q]: vector([
        series('a'),
        { metric: { job: 'b' }, value: [1, '9'] },
        { metric: { job: 'c' }, value: [1, '4'] }
      ])
    });
    try {
      expect(await run(['metrics', 'query', 'up', '--top', '2'])).toBe(0);
      expect(outJson()).toEqual([
        { metric: { job: 'b' }, value: [1, '9'] },
        { metric: { job: 'c' }, value: [1, '4'] }
      ]);
    } finally {
      g.restore();
    }
  });

  it('a range with --stats is ranked by its maximum', async () => {
    const g = fakeGrafana({
      [R]: ok({
        status: 'success',
        data: {
          resultType: 'matrix',
          result: [
            { metric: { job: 'a' }, values: [[1, '1']] },
            { metric: { job: 'b' }, values: [[1, '30']] }
          ]
        }
      })
    });
    try {
      expect(await run(['metrics', 'range', 'up', '--stats', '--top', '1'])).toBe(0);
      expect(outJson()).toMatchObject([{ metric: { job: 'b' }, max: 30 }]);
    } finally {
      g.restore();
    }
  });

  it.each([
    [['metrics', 'range', 'up', '--top', '5'], 'it needs --stats'],
    [['metrics', 'query', 'up', '--top', '0'], 'positive integer']
  ])('%j is refused before any request', async (argv, wording) => {
    const g = fakeGrafana({});
    try {
      expect(await run(argv)).toBe(1);
      expect(envelope().message).toContain(wording);
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });
});
