import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import queryCmd from '../commands/datasources/query.js';
import { SignalctlError } from '../errors.js';
import type { Row } from '../frames.js';
import { asArray, asRecord } from '../frames.js';
import type { FakeReply, FakeRequest } from './_fakeGrafana.js';
import {
  blockNetwork,
  datasource,
  fakeGrafana,
  forbidden,
  ok,
  queryFailed,
  queryOk
} from './_fakeGrafana.js';

type Context = Parameters<NonNullable<typeof queryCmd.run>>[0];

interface Posted {
  method: string;
  headers: Record<string, string>;
  body: Row;
}

function invoke(args: Record<string, unknown>): Promise<unknown> {
  const run = queryCmd.run;
  if (!run) throw new Error('query command has no run handler');
  return run({ args, rawArgs: [], cmd: queryCmd } as unknown as Context);
}

async function failure(args: Record<string, unknown>): Promise<SignalctlError> {
  try {
    await invoke(args);
  } catch (e) {
    if (e instanceof SignalctlError) return e;
    throw e;
  }
  throw new Error('expected the command to fail');
}

function posted(g: { requests: FakeRequest[] }, index: number): Posted {
  const request = g.requests[index];
  const body = asRecord(request?.body);
  if (!request || !body) throw new Error(`no request #${index}`);
  return { method: request.method, headers: request.headers, body };
}

const firstQuery = (g: { requests: FakeRequest[] }, index: number): Row | undefined =>
  (asArray(posted(g, index).body.queries) ?? [])[0] as Row | undefined;

let out = '';
let err = '';
const originalWrite = process.stdout.write.bind(process.stdout);
const originalErrWrite = process.stderr.write.bind(process.stderr);
const env = { ...process.env };
let unblock = (): void => {};

const POST = 'POST /api/ds/query';
const BY_UID = 'GET /api/datasources/uid/ds1';
const intRows = (count: number): FakeReply =>
  queryOk([
    {
      schema: { name: 'A', fields: [{ name: 'n', type: 'number', typeInfo: { frame: 'int64' } }] },
      data: { values: [Array.from({ length: count }, (_, i) => i + 1)] }
    }
  ]);
const sql = (
  text: string | undefined,
  extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
  datasource: 'ds1',
  sql: text,
  start: '1h',
  end: 'now',
  limit: '100',
  format: 'json',
  ...extra
});
const body = (text: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  sql(undefined, { body: text, ...extra });
const stdoutJson = (): unknown => JSON.parse(out);
const stderrJson = (): unknown => JSON.parse(err);
const paths = (g: { requests: FakeRequest[] }): string[] =>
  g.requests.map((r) => `${r.method} ${r.path}`);

beforeEach(() => {
  out = '';
  err = '';
  process.stdout.write = ((chunk: unknown) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    err += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  // The real Grafana is configured in this environment: tests must never reach it.
  unblock = blockNetwork();
  process.env.GRAFANA_SERVER = 'https://example.test';
  process.env.GRAFANA_TOKEN = 'test-token';
});

afterEach(() => {
  unblock();
  process.stdout.write = originalWrite;
  process.stderr.write = originalErrWrite;
  process.env = { ...env };
});

describe('datasources query --sql', () => {
  it('sends the documented request and prints row objects', async () => {
    const g = fakeGrafana({
      [BY_UID]: datasource('ds1', 'mysql', 'mysql'),
      [POST]: {
        status: 200,
        raw: '{"results":{"A":{"status":200,"frames":[{"schema":{"name":"A","meta":{"type":"array","executedQueryString":"SELECT 1 AS one"},"fields":[{"name":"one","type":"number","typeInfo":{"frame":"int64","nullable":true}}]},"data":{"values":[[1]]}}]}}}'
      }
    });
    try {
      await invoke(sql('SELECT 1 AS one'));
      expect(paths(g)).toEqual([BY_UID, POST]);
      const post = posted(g, 1);
      expect(post.headers.authorization).toBe('Bearer test-token');
      expect(post.headers['content-type']).toBe('application/json');
      expect(post.body.queries).toEqual([
        { refId: 'A', datasource: { uid: 'ds1' }, rawSql: 'SELECT 1 AS one', format: 'table' }
      ]);
      const now = Date.now();
      expect(Number(post.body.to)).toBeGreaterThan(now - 5_000);
      expect(Number(post.body.from)).toBeGreaterThan(now - 3_600_000 - 5_000);
      expect(out).toBe('[{"one":1}]\n');
      expect(err).toBe('');
    } finally {
      g.restore();
    }
  });

  it('returns integers beyond 2^53 with their digits intact', async () => {
    const g = fakeGrafana({
      [BY_UID]: datasource('ds1', 'mysql', 'mysql'),
      [POST]: {
        status: 200,
        raw: '{"results":{"A":{"frames":[{"schema":{"fields":[{"name":"big","type":"number","typeInfo":{"frame":"int64"}}]},"data":{"values":[[9007199254740993]]}}]}}}'
      }
    });
    try {
      await invoke(sql('SELECT 9007199254740993 AS big'));
      expect(out).toBe('[{"big":"9007199254740993"}]\n');
    } finally {
      g.restore();
    }
  });

  it.each([
    'UPDATE t SET a = 1',
    "SELECT 1 INTO OUTFILE '/tmp/x'",
    'SELECT 1; DELETE FROM t',
    '/*!50000 DELETE FROM t */',
    '-- fine\nDELETE FROM t'
  ])('refuses %j before sending anything', async (text) => {
    const g = fakeGrafana({ [BY_UID]: datasource('ds1', 'mysql', 'mysql'), [POST]: intRows(1) });
    try {
      const error = await failure(sql(text));
      expect(error.code).toBe('validation_error');
      expect(error.message).toContain('read-only guard');
      expect(error.message).toContain('Nothing was sent');
      expect(g.requests).toHaveLength(0);
      expect(out).toBe('');
    } finally {
      g.restore();
    }
  });

  it('points to --body when the datasource is not a SQL one', async () => {
    const g = fakeGrafana({ [BY_UID]: datasource('ds1', 'VictoriaMetrics', 'prometheus') });
    try {
      const error = await failure(sql('SELECT 1'));
      expect(error.code).toBe('validation_error');
      expect(error.message).toContain('--body');
      expect(error.message).toContain('prometheus');
      expect(paths(g)).toEqual([BY_UID]);
    } finally {
      g.restore();
    }
  });

  it('prints [] when the query returns no rows', async () => {
    const g = fakeGrafana({
      [BY_UID]: datasource('ds1', 'mysql', 'mysql'),
      [POST]: queryOk([{ schema: { fields: [] }, data: { values: [] } }])
    });
    try {
      await invoke(sql('SELECT 1 AS one WHERE 1 = 0'));
      expect(out).toBe('[]\n');
      // like every other command, an empty answer says how to check the names
      expect(JSON.parse(err)).toMatchObject({ warning: 'empty_result' });
    } finally {
      g.restore();
    }
  });

  it('prints at most --limit rows and warns on stderr in every format', async () => {
    const g = fakeGrafana({ [BY_UID]: datasource('ds1', 'mysql', 'mysql'), [POST]: intRows(3) });
    try {
      await invoke(sql('SELECT n FROM t', { limit: '2' }));
      expect(stdoutJson()).toEqual([{ n: 1 }, { n: 2 }]);
      expect(stderrJson()).toEqual({
        warning: 'result_truncated',
        returned: 2,
        total: 3,
        hint: expect.stringContaining('--limit')
      });

      out = '';
      err = '';
      await invoke(sql('SELECT n FROM t', { limit: '2', format: 'ndjson' }));
      expect(out).toBe('{"n":1}\n{"n":2}\n');
      expect(stderrJson()).toMatchObject({ warning: 'result_truncated', returned: 2, total: 3 });

      out = '';
      err = '';
      await invoke(sql('SELECT n FROM t', { limit: '2', format: 'table' }));
      expect(out).toContain('n\n-\n1\n2\n');
      expect(stderrJson()).toMatchObject({ warning: 'result_truncated' });

      out = '';
      await invoke(sql('SELECT n FROM t', { limit: '10', format: 'table' }));
      expect(out).toContain('1\n2\n3');
    } finally {
      g.restore();
    }
  });

  it('validates --limit, --timeout and the time range without sending', async () => {
    const g = fakeGrafana({ [BY_UID]: datasource('ds1', 'mysql', 'mysql') });
    try {
      const cases: [Record<string, unknown>, string][] = [
        [{ limit: '0' }, '--limit'],
        [{ limit: 'abc' }, '--limit'],
        [{ timeout: '-1' }, '--timeout'],
        [{ start: 'yesterday' }, 'yesterday']
      ];
      for (const [bad, mentioned] of cases) {
        const error = await failure(sql('SELECT 1', bad));
        expect(error.code).toBe('validation_error');
        expect(error.message).toContain(mentioned);
      }
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('reads the SQL from stdin with --sql -', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'stdin');
    Object.defineProperty(process, 'stdin', {
      value: Readable.from(['SELECT ', '42']),
      configurable: true,
      writable: true
    });
    const g = fakeGrafana({ [BY_UID]: datasource('ds1', 'mysql', 'mysql'), [POST]: intRows(1) });
    try {
      await invoke(sql('-'));
      expect(firstQuery(g, 1)?.rawSql).toBe('SELECT 42');
    } finally {
      g.restore();
      if (descriptor) Object.defineProperty(process, 'stdin', descriptor);
    }
  });
});

describe('datasources query --body', () => {
  const model = {
    expr: 'label_replace(vector(1), "src", "probe", "", "")',
    instant: true
  };
  const series = (): FakeReply =>
    queryOk([
      {
        schema: {
          fields: [
            { name: 'Time', type: 'time', typeInfo: { frame: 'time' } },
            {
              name: 'Value',
              type: 'number',
              typeInfo: { frame: 'float64' },
              labels: { src: 'probe' }
            }
          ]
        },
        data: { values: [[1798194030456], [1]] }
      }
    ]);
  const vm = { [BY_UID]: datasource('ds1', 'VictoriaMetrics', 'prometheus') };
  const time = new Date(1798194030456).toISOString();

  it('runs the native query model and keeps the labels of value fields', async () => {
    const g = fakeGrafana({ ...vm, [POST]: series() });
    try {
      await invoke(body(JSON.stringify(model), { start: '15m' }));
      const post = posted(g, 1);
      expect(post.method).toBe('POST');
      expect(post.body).toEqual({
        queries: [{ ...model, refId: 'A', datasource: { uid: 'ds1' } }],
        from: expect.stringMatching(/^\d+$/),
        to: expect.stringMatching(/^\d+$/)
      });
      expect(Number(post.body.to) - Number(post.body.from)).toBe(15 * 60 * 1000);
      expect(stdoutJson()).toEqual([{ Time: time, Value: 1, labels: { src: 'probe' } }]);
    } finally {
      g.restore();
    }
  });

  it('prints [] for a query without data', async () => {
    const g = fakeGrafana({
      ...vm,
      [POST]: queryOk([{ schema: { fields: [] }, data: { values: [] } }])
    });
    try {
      await invoke(body('{"expr":"up","instant":true}'));
      expect(out).toBe('[]\n');
    } finally {
      g.restore();
    }
  });

  it('cannot smuggle a write into a SQL datasource through rawSql', async () => {
    const g = fakeGrafana({ [BY_UID]: datasource('ds1', 'mysql', 'mysql'), [POST]: intRows(1) });
    try {
      const error = await failure(body('{"rawSql":"DELETE FROM t","format":"table"}'));
      expect(error.code).toBe('validation_error');
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('needs exactly one of --sql and --body', async () => {
    const g = fakeGrafana({});
    try {
      const neither = await failure(sql(undefined));
      expect(neither.code).toBe('validation_error');
      expect(neither.message).toContain('--sql');
      expect(neither.message).toContain('--body');
      const both = await failure(sql('SELECT 1', { body: '{}' }));
      expect(both.code).toBe('validation_error');
      expect(both.message).toContain('not both');
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('rejects a query model that is not one JSON object', async () => {
    const g = fakeGrafana({});
    try {
      const broken = await failure(body('{"expr": }'));
      expect(broken.code).toBe('validation_error');
      expect(broken.message).toContain('--body is not a JSON object');
      expect(broken.message).toContain('position 9 (line 1, column 10)');
      const array = await failure(body('[1,2]'));
      expect(array.message).toContain('must be a JSON object');
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('reads the query model from stdin with --body -', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'stdin');
    Object.defineProperty(process, 'stdin', {
      value: Readable.from([JSON.stringify(model)]),
      configurable: true,
      writable: true
    });
    const g = fakeGrafana({ ...vm, [POST]: series() });
    try {
      await invoke(body('-'));
      expect(firstQuery(g, 1)?.expr).toBe(model.expr);
    } finally {
      g.restore();
      if (descriptor) Object.defineProperty(process, 'stdin', descriptor);
    }
  });
});

describe('datasources query: failed queries', () => {
  const cases: [string, Record<string, unknown>, string, string][] = [
    [
      'syntax error',
      {
        status: 500,
        errorSource: 'plugin',
        error: 'db query error: Error 1064 (42000): You have an error in your SQL syntax'
      },
      'validation_error',
      'Error 1064'
    ],
    [
      'hidden cause',
      {
        status: 500,
        errorSource: 'downstream',
        error: 'db query error: query failed - please inspect Grafana server log for details'
      },
      'server_error',
      'database.table'
    ],
    [
      'duplicate columns',
      {
        status: 500,
        errorSource: 'plugin',
        error:
          'convert frame from rows error: duplicate column names are not allowed, found identical name "id" at column indices 2 and 3'
      },
      'validation_error',
      'aliases'
    ],
    ['other', { status: 500, errorSource: 'downstream', error: 'boom' }, 'server_error', 'boom']
  ];

  it.each(cases)('maps a %s answered with HTTP 400', async (_name, result, code, text) => {
    const g = fakeGrafana({
      [BY_UID]: datasource('ds1', 'mysql', 'mysql'),
      [POST]: queryFailed(result)
    });
    try {
      const error = await failure(sql('SELECT 1'));
      expect(error.code).toBe(code);
      expect(error.message).toContain(text);
      expect(error.detail).toMatchObject({ datasource: 'ds1', ...result });
      expect(out).toBe('');
    } finally {
      g.restore();
    }
  });

  it('maps an unrecognized query model sent with --body', async () => {
    const g = fakeGrafana({
      [BY_UID]: datasource('ds1', 'VictoriaMetrics', 'prometheus'),
      [POST]: queryFailed({
        status: 500,
        errorSource: 'plugin',
        error: 'Unrecognized query model format: ""'
      })
    });
    try {
      const error = await failure(body('{"rawSql":"SELECT 1"}'));
      expect(error.code).toBe('validation_error');
      expect(error.message).toContain('--sql');
      expect(error.message).toContain('"format"');
    } finally {
      g.restore();
    }
  });

  it('leaves a failure without a results envelope to the HTTP layer', async () => {
    const g = fakeGrafana({ [BY_UID]: datasource('ds1', 'mysql', 'mysql'), [POST]: forbidden() });
    try {
      const error = await failure(sql('SELECT 1'));
      expect(error.code).toBe('auth_error');
      expect(error.message).not.toContain('query failed');
    } finally {
      g.restore();
    }
  });
});

describe('datasources query: naming the datasource', () => {
  const list = (): FakeReply =>
    ok([
      { id: 1, uid: 'm1', name: 'mysql', type: 'mysql' },
      { id: 2, uid: 'vm1', name: 'VictoriaMetrics', type: 'prometheus' }
    ]);

  it('resolves an exact name to its UID', async () => {
    const g = fakeGrafana({
      'GET /api/datasources/name/mysql': datasource('m1', 'mysql', 'mysql'),
      [POST]: intRows(1)
    });
    try {
      await invoke(sql('SELECT 1', { datasource: 'mysql' }));
      expect(paths(g)).toEqual([
        'GET /api/datasources/uid/mysql',
        'GET /api/datasources/name/mysql',
        POST
      ]);
      expect(firstQuery(g, 2)?.datasource).toEqual({ uid: 'm1' });
    } finally {
      g.restore();
    }
  });

  it('suggests no closest name when nothing looks like the token', async () => {
    const g = fakeGrafana({ 'GET /api/datasources': list() });
    try {
      const error = await failure(sql('SELECT 1', { datasource: 'no-such-ds' }));
      expect(error.code).toBe('not_found');
      expect(error.message).toContain(
        '"no-such-ds" was not found. Visible datasources: m1 (name "mysql"'
      );
      expect(error.message).not.toContain('Closest match');
      expect(error.detail).not.toHaveProperty('closest');
    } finally {
      g.restore();
    }
  });

  it('lists the visible datasources and the closest name when nothing matches', async () => {
    const g = fakeGrafana({ 'GET /api/datasources': list() });
    try {
      const error = await failure(sql('SELECT 1', { datasource: 'my-sql' }));
      expect(error.code).toBe('not_found');
      expect(error.message).toContain('"my-sql" was not found');
      expect(error.message).toContain('m1 (name "mysql", type mysql)');
      expect(error.message).toContain('vm1 (name "VictoriaMetrics", type prometheus)');
      expect(error.message).toContain('Closest match: "mysql"');
      expect(error.detail).toMatchObject({
        datasources: [{ uid: 'm1' }, { uid: 'vm1' }],
        closest: 'm1'
      });
      expect(paths(g)).toEqual([
        'GET /api/datasources/uid/my-sql',
        'GET /api/datasources/name/my-sql',
        'GET /api/datasources'
      ]);
    } finally {
      g.restore();
    }
  });

  it('still queries by UID when the metadata is not readable', async () => {
    const g = fakeGrafana({ [BY_UID]: forbidden(), [POST]: intRows(1) });
    try {
      await invoke(sql('SELECT 1'));
      expect(paths(g)).toEqual([BY_UID, POST]);
      expect(firstQuery(g, 1)?.datasource).toEqual({ uid: 'ds1' });
    } finally {
      g.restore();
    }
  });

  it('says that the list needs datasources:read when it cannot show candidates', async () => {
    const g = fakeGrafana({
      'GET /api/datasources/name/nope': forbidden(),
      'GET /api/datasources': forbidden()
    });
    try {
      const error = await failure(sql('SELECT 1', { datasource: 'nope' }));
      expect(error.code).toBe('not_found');
      expect(error.message).toContain('datasources:read');
      expect(error.message).toContain('UID');
    } finally {
      g.restore();
    }
  });
});
