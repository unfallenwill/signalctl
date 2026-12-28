import { describe, expect, it } from 'vitest';
import {
  absentFields,
  compactTrace,
  contextChunk,
  failedPath,
  flattenJaegerServices,
  flattenVlStream,
  flattenVmLabels,
  flattenVmRange,
  flattenVmSeries,
  flattenVmVector,
  hasPipe,
  parseFields,
  pickFields,
  presentFields,
  rangeStats,
  selectTraces,
  summarizeJaegerTraces,
  topBy,
  traceStats,
  vlValueHits
} from '../format.js';
import type {
  JaegerTrace,
  TraceFilter,
  VmLabelsResponse,
  VmQueryResponse,
  VmSeriesResponse
} from '../types.js';

describe('flattenVmVector', () => {
  it('flattens vector result', () => {
    const out = flattenVmVector({
      status: 'success',
      data: {
        resultType: 'vector',
        result: [
          { metric: { job: 'api' }, value: [1700000000, '12'] },
          { metric: { job: 'db' }, value: [1700000001, '3'] }
        ]
      }
    });
    expect(out).toEqual([
      { metric: { job: 'api' }, value: [1700000000, '12'] },
      { metric: { job: 'db' }, value: [1700000001, '3'] }
    ]);
  });
  it('throws on error status', () => {
    expect(() =>
      flattenVmVector({
        status: 'error',
        data: { resultType: 'vector', result: [] },
        error: 'bad query'
      })
    ).toThrow(/bad query/);
  });
});

describe('flattenVmRange', () => {
  it('flattens matrix result', () => {
    const out = flattenVmRange({
      status: 'success',
      data: {
        resultType: 'matrix',
        result: [
          {
            metric: { __name__: 'up' },
            values: [
              [1700000000, '1'],
              [1700000030030, '1']
            ]
          }
        ]
      }
    });
    expect(out[0]?.metric.__name__).toBe('up');
    expect(out[0]?.values).toHaveLength(2);
  });
});

describe('flattenVmLabels/Series', () => {
  it('returns label names', () => {
    expect(flattenVmLabels({ status: 'success', data: ['__name__', 'job'] })).toEqual([
      '__name__',
      'job'
    ]);
  });
  it('returns series', () => {
    expect(flattenVmSeries({ status: 'success', data: [{ __name__: 'up', job: 'api' }] })).toEqual([
      { __name__: 'up', job: 'api' }
    ]);
  });
});

describe('flattenVlStream', () => {
  it('parses NDJSON, tolerates blanks and broken lines', () => {
    const ndjson = [
      JSON.stringify({ _time: '2025-01-01T00:00:00Z', _msg: 'hi', _stream: 'svc' }),
      '',
      '{not json',
      JSON.stringify({ _time: '2025-01-01T00:00:01Z', _msg: 'world' })
    ].join('\n');
    const out = flattenVlStream(ndjson);
    expect(out).toHaveLength(2);
    expect(out[0]?._msg).toBe('hi');
    expect(out[1]?._msg).toBe('world');
  });
});

describe('flattenJaegerServices', () => {
  it('returns service list', () => {
    expect(
      flattenJaegerServices({ data: ['a', 'b'], total: 2, limit: 0, offset: 0, errors: null })
    ).toEqual(['a', 'b']);
  });
});

describe('summarizeJaegerTraces', () => {
  const trace: JaegerTrace = {
    traceID: 'abc',
    processes: {
      p1: { serviceName: 'frontend' }
    },
    spans: [
      {
        traceID: 'abc',
        spanID: 's1',
        operationName: 'GET /users',
        references: [],
        startTime: 1700000000000000,
        duration: 1200,
        tags: [{ key: 'otel.status_code', value: 'OK' }],
        processID: 'p1',
        logs: []
      },
      {
        traceID: 'abc',
        spanID: 's2',
        operationName: 'db.query',
        references: [{ refType: 'CHILD_OF', traceID: 'abc', spanID: 's1' }],
        startTime: 1700000000100000,
        duration: 500,
        tags: [{ key: 'otel.status_code', value: 'ERROR' }],
        processID: 'p1',
        logs: []
      }
    ]
  };

  it('picks root span and computes summary', () => {
    const [s] = summarizeJaegerTraces([trace]);
    expect(s?.traceID).toBe('abc');
    expect(s?.spanCount).toBe(2);
    expect(s?.errorCount).toBe(1);
    expect(s?.rootSpan?.operation).toBe('GET /users');
    expect(s?.rootSpan?.duration_us).toBe(1200);
    expect(s?.rootSpan?.status).toBe('ok');
  });

  it('multi-root traces return first root only', () => {
    const dualRoot: JaegerTrace = {
      traceID: 'xyz',
      processes: { p1: { serviceName: 'svc' } },
      spans: [
        {
          traceID: 'xyz',
          spanID: 'r1',
          operationName: 'A',
          references: [],
          startTime: 1,
          duration: 1,
          tags: [],
          processID: 'p1',
          logs: []
        },
        {
          traceID: 'xyz',
          spanID: 'r2',
          operationName: 'B',
          references: [],
          startTime: 1,
          duration: 2,
          tags: [],
          processID: 'p1',
          logs: []
        }
      ]
    };
    const [s] = summarizeJaegerTraces([dualRoot]);
    expect(s?.rootSpan?.operation).toBe('A');
  });

  it('uses error:bool tag for status', () => {
    const t: JaegerTrace = {
      traceID: 't',
      processes: { p1: { serviceName: 'svc' } },
      spans: [
        {
          traceID: 't',
          spanID: 'r',
          operationName: 'X',
          references: [],
          startTime: 1,
          duration: 1,
          tags: [{ key: 'error', value: true }],
          processID: 'p1',
          logs: []
        }
      ]
    };
    const [s] = summarizeJaegerTraces([t]);
    expect(s?.rootSpan?.status).toBe('error');
    expect(s?.errorCount).toBe(1);
  });

  it('returns null rootSpan when no root exists', () => {
    const t: JaegerTrace = {
      traceID: 'orphan',
      processes: { p1: { serviceName: 'svc' } },
      spans: [
        {
          traceID: 'orphan',
          spanID: 'c',
          operationName: 'child',
          references: [{ refType: 'CHILD_OF', traceID: 'other', spanID: 'x' }],
          startTime: 1,
          duration: 1,
          tags: [],
          processID: 'p1',
          logs: []
        }
      ]
    };
    const [s] = summarizeJaegerTraces([t]);
    expect(s?.rootSpan).toBeNull();
  });
});

describe('flattenJaegerServices (defensive)', () => {
  it('throws parse_error on missing data field', () => {
    expect(() => flattenJaegerServices({} as never)).toThrow(/parse_error|unexpected/i);
  });
});

describe('flattenVmVector: who is wrong when the datasource reports an error', () => {
  const failed = (errorType: string): VmQueryResponse => ({
    status: 'error',
    errorType,
    error: 'x',
    data: { resultType: 'vector', result: [] }
  });

  // Prometheus says bad_data, VictoriaMetrics repeats its HTTP status.
  it.each(['bad_data', 'invalid_arguments', '422'])(
    'errorType %s blames the query',
    (errorType) => {
      expect(() => flattenVmVector(failed(errorType))).toThrowError(
        expect.objectContaining({ code: 'validation_error', message: expect.stringContaining('x') })
      );
    }
  );

  it('other error types blame the server', () => {
    expect(() => flattenVmVector(failed('timeout'))).toThrowError(
      expect.objectContaining({ code: 'server_error' })
    );
  });
});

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
const processes = { p1: { serviceName: 'frontend' }, p2: { serviceName: 'cart' } };
const cartTrace = {
  traceID: 't1',
  processes,
  spans: [
    span('a', 'GET /cart', 1_000_000, 5000),
    span('b', 'SELECT cart', 1_001_000, 3000, {
      processID: 'p2',
      references: [{ refType: 'CHILD_OF', traceID: 't1', spanID: 'a' }],
      tags: [
        { key: 'otel.status_code', value: 'ERROR' },
        { key: 'error.message', value: 'connection refused' }
      ]
    }),
    // its parent was not returned by the backend
    span('c', 'publish', 1_004_000, 100, {
      processID: 'p2',
      references: [{ refType: 'CHILD_OF', traceID: 't1', spanID: 'missing' }]
    })
  ]
};

describe('compactTrace', () => {
  it('lists the spans in start order with their depth, and nothing else', () => {
    // the command prints one trace as a list of one
    expect([compactTrace(cartTrace as JaegerTrace)]).toEqual([
      {
        traceID: 't1',
        startTime: '1970-01-01T00:00:01.000Z',
        duration_us: 5000,
        spanCount: 3,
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
            status: 'error',
            error: 'connection refused'
          },
          {
            depth: 0,
            service: 'cart',
            operation: 'publish',
            offset_us: 4000,
            duration_us: 100,
            status: 'unset'
          }
        ],
        spans_shown: 3
      }
    ]);
  });

  it('measures the trace to its last span end, not its root', () => {
    const trace = {
      ...cartTrace,
      spans: [span('a', 'root', 0, 10), span('c', 'straggler', 5, 500)]
    };
    expect(compactTrace(trace as JaegerTrace).duration_us).toBe(505);
  });

  it('survives a loop of references without hanging', () => {
    const loop = {
      traceID: 't1',
      processes,
      spans: [
        span('a', 'a', 0, 1, {
          references: [{ refType: 'CHILD_OF', traceID: 't1', spanID: 'b' }]
        }),
        span('b', 'b', 1, 1, {
          references: [{ refType: 'CHILD_OF', traceID: 't1', spanID: 'a' }]
        })
      ]
    };
    const spans = compactTrace(loop as JaegerTrace).spans;
    expect(spans.map((row) => row.depth)).toEqual([1, 1]);
  });

  it('an empty trace is an empty list, not a crash', () => {
    expect(compactTrace({ traceID: 't1', processes: {}, spans: [] })).toEqual({
      traceID: 't1',
      startTime: null,
      duration_us: 0,
      spanCount: 0,
      errorCount: 0,
      spans: [],
      spans_shown: 0
    });
  });
});

describe('traceStats', () => {
  // a trace whose root is frontend's GET /a and whose cart span `operation` failed
  const throughCart = (id: string, operation: string, duration: number) => ({
    traceID: id,
    processes,
    spans: [
      span('root', 'GET /a', 0, 900),
      span('c1', operation, 10, duration, {
        processID: 'p2',
        references: [{ refType: 'CHILD_OF', traceID: id, spanID: 'root' }],
        tags: [{ key: 'error', value: true }]
      })
    ]
  });
  const entry = {
    traceID: '1',
    processes,
    spans: [span('a', 'GET /a', 0, 100), span('b', 'GET /b', 5, 50)]
  };

  it('counts the spans of the service asked about, by operation', () => {
    const stats = traceStats(
      [entry, throughCart('2', 'SELECT', 700), throughCart('3', 'INSERT', 10)],
      'frontend'
    );
    expect(stats).toEqual([
      // ran in all three traces: 100, 900, 900; the first of the two slowest is named
      {
        operation: 'GET /a',
        spans: 3,
        traces: 3,
        error_spans: 0,
        error_rate: 0,
        p50_us: 900,
        p95_us: 900,
        max_us: 900,
        slowest_trace: '2',
        latest_error_trace: null
      },
      {
        operation: 'GET /b',
        spans: 1,
        traces: 1,
        error_spans: 0,
        error_rate: 0,
        p50_us: 50,
        p95_us: 50,
        max_us: 50,
        slowest_trace: '1',
        latest_error_trace: null
      }
    ]);
  });

  it('describes the service asked about, not the services that call it', () => {
    const traces = [throughCart('1', 'SELECT', 700), throughCart('2', 'INSERT', 10)];
    expect(traceStats(traces, 'cart')).toEqual([
      {
        operation: 'INSERT',
        spans: 1,
        traces: 1,
        error_spans: 1,
        error_rate: 1,
        p50_us: 10,
        p95_us: 10,
        max_us: 10,
        slowest_trace: '2',
        latest_error_trace: '2'
      },
      {
        operation: 'SELECT',
        spans: 1,
        traces: 1,
        error_spans: 1,
        error_rate: 1,
        p50_us: 700,
        p95_us: 700,
        max_us: 700,
        slowest_trace: '1',
        latest_error_trace: '1'
      }
    ]);
    expect(traceStats(traces, 'frontend').map((row) => row.operation)).toEqual(['GET /a']);
  });

  it('names the slowest trace and the most recent failure of an operation', () => {
    // GET /a ran in traces 4, 5 and 6: 6 is the slowest, 5 failed last, 6 did not fail
    const run = (id: string, start: number, duration: number, failed: boolean) => ({
      traceID: id,
      processes,
      spans: [
        span(
          'a',
          'GET /a',
          start,
          duration,
          failed ? { tags: [{ key: 'error', value: true }] } : {}
        )
      ]
    });
    const [row] = traceStats(
      [run('4', 10, 500, true), run('5', 30, 100, true), run('6', 20, 900, false)],
      'frontend'
    );
    expect(row).toMatchObject({
      slowest_trace: '6',
      latest_error_trace: '5',
      error_spans: 2,
      error_rate: 0.667
    });
  });

  it('an operation that ran twice in one trace counts two spans in one trace', () => {
    const twice = {
      traceID: '1',
      processes,
      spans: [
        span('a', 'retry', 0, 30, { tags: [{ key: 'error', value: true }] }),
        span('b', 'retry', 1, 10)
      ]
    };
    expect(traceStats([twice], 'frontend')).toEqual([
      {
        operation: 'retry',
        spans: 2,
        traces: 1,
        error_spans: 1,
        error_rate: 0.5,
        p50_us: 10,
        p95_us: 30,
        max_us: 30,
        slowest_trace: '1',
        latest_error_trace: '1'
      }
    ]);
  });

  it('a service without a span in these traces gives no rows', () => {
    expect(traceStats([entry], 'nobody')).toEqual([]);
  });
});

describe('selectTraces', () => {
  const failing = (id: string, duration: number) => ({
    traceID: id,
    processes,
    spans: [span('a', 'GET /a', 0, duration, { tags: [{ key: 'error', value: true }] })]
  });
  const clean = (id: string, duration: number) => ({
    traceID: id,
    processes,
    spans: [span('a', 'GET /a', 0, duration)]
  });
  // every span refers to a parent that was not returned, so the trace has no root
  const rootless = {
    traceID: 'r',
    processes,
    spans: [
      span('c', 'step', 0, 9000, {
        references: [{ refType: 'CHILD_OF', traceID: 'r', spanID: 'gone' }]
      })
    ]
  };
  const traces = [
    failing('1', 100),
    clean('2', 9000),
    failing('3', 5000),
    clean('4', 10),
    rootless
  ];
  const ids = (filter: TraceFilter) => selectTraces(traces, filter).map((trace) => trace.traceID);

  it('keeps the traces with a failed span', () => {
    expect(ids({ errors: true })).toEqual(['1', '3']);
  });

  it('keeps the traces whose root span took long; one without a root cannot pass', () => {
    expect(ids({ minDurationUs: 1000 })).toEqual(['2', '3']);
  });

  it('combines the two', () => {
    expect(ids({ errors: true, minDurationUs: 1000 })).toEqual(['3']);
  });

  it('with no filter it keeps everything', () => {
    expect(ids({})).toEqual(['1', '2', '3', '4', 'r']);
  });

  it('a failure in a child span counts', () => {
    const child = {
      traceID: 'c',
      processes,
      spans: [
        span('a', 'GET', 0, 5),
        span('b', 'db', 1, 1, {
          references: [{ refType: 'CHILD_OF', traceID: 'c', spanID: 'a' }],
          tags: [{ key: 'error', value: true }]
        })
      ]
    };
    expect(selectTraces([child], { errors: true }).map((trace) => trace.traceID)).toEqual(['c']);
  });
});

describe('contextChunk', () => {
  const record = (_time: string, _msg: string, _stream_id = 's1') => ({ _time, _msg, _stream_id });
  const t = (second: number) => `2026-01-01T00:00:0${second}Z`;

  it('lists one match and its records in time order, the match marked, the separator gone', () => {
    const match = record(t(4), 'panic');
    const rows = contextChunk(match, [
      record(t(5), 'after'),
      { _time: `${t(5)}000000001`, _msg: '---', _stream: '{}', _stream_id: 's1' },
      record(t(3), 'before'),
      match
    ]);
    expect(rows).toEqual([
      record(t(3), 'before'),
      { ...match, _match: true },
      record(t(5), 'after')
    ]);
  });

  it('a record of another stream at the same time is not the match', () => {
    const match = record(t(4), 'panic', 's1');
    const rows = contextChunk(match, [record(t(4), 'panic', 's2')]);
    expect(rows.map((row) => row._match)).toEqual([undefined, true]);
  });

  it('keeps the match even when the answer left it out', () => {
    const match = record(t(4), 'panic');
    expect(contextChunk(match, [record(t(3), 'before')]).map((row) => row._msg)).toEqual([
      'before',
      'panic'
    ]);
  });

  it('prints what keep returns', () => {
    const match = record(t(4), 'panic');
    expect(contextChunk(match, [match], (r) => ({ _msg: r._msg }))).toEqual([
      { _msg: 'panic', _match: true }
    ]);
  });
});

describe('vlValueHits', () => {
  it('reads the answer of field_names and field_values', () => {
    expect(
      vlValueHits(
        {
          values: [
            { value: 'ERROR', hits: 41 },
            { value: 'INFO', hits: 5 }
          ]
        },
        'x'
      )
    ).toEqual([
      { value: 'ERROR', hits: 41 },
      { value: 'INFO', hits: 5 }
    ]);
  });

  it.each([
    { values: ['ERROR'] },
    { values: [{ value: 'ERROR' }] },
    { data: [{ value: 'ERROR', hits: 1 }] },
    [],
    undefined
  ])('refuses any other shape: %j', (raw) => {
    expect(() => vlValueHits(raw, 'logs labels')).toThrowError(
      expect.objectContaining({
        code: 'parse_error',
        message: expect.stringContaining('logs labels')
      })
    );
  });
});

describe('failedPath', () => {
  // root -> a -> b (fails), and root -> c (healthy)
  const link = (spanID: string, parent: string, extra = {}) =>
    span(spanID, spanID, 0, 10, {
      references: [{ refType: 'CHILD_OF', traceID: 't1', spanID: parent }],
      ...extra
    });
  const tree = {
    traceID: 't1',
    processes,
    spans: [
      span('root', 'root', 0, 100),
      link('c', 'root'),
      link('a', 'root'),
      link('b', 'a', { tags: [{ key: 'error', value: 'true' }] })
    ]
  };

  it('keeps a failed span and the spans that led to it, at their depth in the whole tree', () => {
    const path = failedPath(tree as JaegerTrace);
    expect(path.spans.map((row) => [row.depth, row.operation, row.status])).toEqual([
      [0, 'root', 'unset'],
      [1, 'a', 'unset'],
      [2, 'b', 'error']
    ]);
    expect(path).toMatchObject({ spanCount: 4, spans_shown: 3, errorCount: 1 });
  });

  it('two failures share the path above them', () => {
    const two = {
      ...tree,
      spans: [...tree.spans, link('d', 'root', { tags: [{ key: 'error', value: true }] })]
    };
    // c is a healthy sibling: on the way to neither failure
    expect(failedPath(two as JaegerTrace).spans.map((row) => row.operation)).toEqual([
      'root',
      'a',
      'b',
      'd'
    ]);
  });

  it('when nothing failed no span is listed, while the counts still count the trace', () => {
    const healthy = { ...tree, spans: [span('root', 'root', 0, 100), link('c', 'root')] };
    expect(failedPath(healthy as JaegerTrace)).toMatchObject({
      spanCount: 2,
      errorCount: 0,
      spans: [],
      spans_shown: 0
    });
  });
});

describe('topBy', () => {
  it('takes the highest first and leaves ties in their places', () => {
    expect(topBy([{ v: 2 }, { v: 9 }, { v: 2 }, { v: 5 }], (row) => row.v, 3)).toEqual([
      { v: 9 },
      { v: 5 },
      { v: 2 }
    ]);
  });

  it('rows without a number rank last', () => {
    const rows = [{ v: null }, { v: Number.NaN }, { v: 1 }];
    expect(topBy(rows, (row) => row.v, 3)).toEqual([{ v: 1 }, { v: null }, { v: Number.NaN }]);
  });
});

describe('rangeStats', () => {
  it('summarizes the numeric samples of each series', () => {
    expect(
      rangeStats([
        {
          metric: { job: 'a' },
          values: [
            [1, '1'],
            [2, '2'],
            [3, 'NaN'],
            [4, '3']
          ]
        },
        { metric: { job: 'b' }, values: [[1, 'NaN']] }
      ])
    ).toEqual([
      { metric: { job: 'a' }, points: 3, min: 1, max: 3, avg: 2, last: 3 },
      { metric: { job: 'b' }, points: 0, min: null, max: null, avg: null, last: null }
    ]);
  });

  it('rounds the average enough to hide float noise', () => {
    const stat = rangeStats([
      {
        metric: {},
        values: [
          [1, '0.1'],
          [2, '0.2'],
          [3, '0.3']
        ]
      }
    ])[0];
    expect(stat?.avg).toBe(0.2);
  });
});

describe('log field projection', () => {
  const records = [
    { _time: '1', _msg: 'a', severity: 'ERROR' },
    { _time: '2', _msg: 'b' }
  ];

  it('parseFields trims and deduplicates', () => {
    expect(parseFields(' _msg, severity,,_msg ')).toEqual(['_msg', 'severity']);
    expect(() => parseFields('')).toThrowError(
      expect.objectContaining({ code: 'validation_error' })
    );
  });

  it('keeps the fields a record has and drops the rest', () => {
    expect(pickFields(records, ['_msg', 'severity'])).toEqual([
      { _msg: 'a', severity: 'ERROR' },
      { _msg: 'b' }
    ]);
  });

  it('names the requested fields that no record has, and the ones that exist', () => {
    expect(absentFields(records, ['_msg', 'typo'])).toEqual(['typo']);
    expect(absentFields([], ['typo'])).toEqual([]);
    expect(presentFields(records)).toEqual(['_msg', '_time', 'severity']);
  });
});

describe('span status', () => {
  const statusOf = (tags: Array<{ key: string; value: unknown }>) =>
    summarizeJaegerTraces([
      { traceID: 's', processes: {}, spans: [span('a', 'op', 0, 1, { tags })] }
    ])[0]?.rootSpan?.status;

  it.each([
    [[{ key: 'otel.status_code', value: 'UNSET' }], 'unset'],
    [[{ key: 'otel.status_code', value: 'ERROR' }], 'error'],
    [[{ key: 'status.code', value: 'OK' }], 'ok'],
    [[{ key: 'error', value: false }], 'ok'],
    [[{ key: 'error', value: true }], 'error'],
    [[{ key: 'status', value: false }], 'error'],
    [[{ key: 'status', value: true }], 'ok'],
    [[{ key: 'error', value: 'true' }], 'error'],
    [[{ key: 'error', value: 'false' }], 'ok'],
    [[{ key: 'error', value: 'timeout' }], 'unset'],
    [[], 'unset']
  ] as const)('tags %j read as %s', (tags, expected) => {
    expect(statusOf([...tags])).toBe(expected);
  });

  it('a label or series response that is not an array is a parse error', () => {
    // well-formed for the type checker, wrong on the wire
    const malformed = {
      status: 'success',
      data: { resultType: 'vector', result: [] }
    } as unknown as VmLabelsResponse;
    expect(() => flattenVmLabels(malformed)).toThrowError(
      expect.objectContaining({ code: 'parse_error' })
    );
    expect(() => flattenVmSeries(malformed as unknown as VmSeriesResponse)).toThrowError(
      expect.objectContaining({ code: 'parse_error' })
    );
  });
});

describe('hasPipe', () => {
  it('sees a pipe outside quotes only', () => {
    expect(hasPipe('error')).toBe(false);
    expect(hasPipe('_msg:"a | b"')).toBe(false);
    expect(hasPipe("it's | fine")).toBe(false);
    expect(hasPipe('error | stats count()')).toBe(true);
    expect(hasPipe('* | fields _time')).toBe(true);
  });
});

describe('why a span failed, as the backends report it', () => {
  // the tags of the span, followed by the reason expected in the list
  const reasonOf = (key: string): string | undefined =>
    compactTrace({
      traceID: 's',
      processes: {},
      spans: [
        span('a', 'op', 0, 1, {
          tags: [
            { key: 'error', value: 'true' },
            { key, value: 'db is down' }
          ]
        })
      ]
    }).spans[0]?.error;

  it.each(['otel.status_description', 'status.description', 'error.message', 'exception.message'])(
    'reads the reason from the %s tag',
    (key) => {
      expect(reasonOf(key)).toBe('db is down');
    }
  );

  it('does not pass the bare outcome off as a reason', () => {
    expect(
      compactTrace({
        traceID: 's',
        processes: {},
        spans: [span('a', 'op', 0, 1, { tags: [{ key: 'error', value: 'true' }] })]
      }).spans[0]?.error
    ).toBeUndefined();
  });
});
