import { describe, expect, it } from 'vitest';
import {
  asArray,
  asRecord,
  classifyQueryError,
  framesToRows,
  parseJsonLossless,
  resultFromErrorDetail
} from '../frames.js';

describe('parseJsonLossless', () => {
  it('keeps integers beyond the safe range as their digits', () => {
    const parsed = parseJsonLossless(
      '{"a":9007199254740993,"b":-9007199254740993,"c":12345678901234567890}'
    );
    expect(JSON.stringify(parsed)).toBe(
      '{"a":"9007199254740993","b":"-9007199254740993","c":"12345678901234567890"}'
    );
  });

  it('returns safe integers, floats and every other JSON value unchanged', () => {
    const text =
      '{"max":9007199254740991,"min":-9007199254740991,"price":19.99,"exp":1e3,"neg":0,"s":"a\\"b\\u00e9\\n","t":true,"f":false,"n":null,"arr":[1,[2,{}]],"obj":{}}';
    const parsed = parseJsonLossless(text);
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(JSON.parse(text)));
    expect(asRecord(parsed)?.max).toBe(9007199254740991);
    expect(asRecord(parsed)?.price).toBe(19.99);
    expect(asRecord(parsed)?.s).toBe('a"bé\n');
  });

  it('keeps the text of a number that is not representable', () => {
    expect(JSON.stringify(parseJsonLossless('{"x":1e400}'))).toBe('{"x":"1e400"}');
  });

  it('stores a __proto__ key as an ordinary property', () => {
    const parsed = parseJsonLossless('{"__proto__":{"polluted":1}}') as object;
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(Object.hasOwn(parsed, '__proto__')).toBe(true);
    expect(Object.hasOwn({}, 'polluted')).toBe(false);
  });

  it.each([
    ['{"a":1', "expected ',' or '}' in an object at position 6 (line 1, column 7)"],
    ['{"a":1,}', 'expected a quoted object key at position 7 (line 1, column 8)'],
    ['{\n "a": tru}', 'invalid literal, expected "true" at position 8 (line 2, column 7)'],
    ['{"a":nope}', 'invalid literal, expected "null" at position 5 (line 1, column 6)'],
    ['{"a":"unterminated', 'unterminated string at position 18 (line 1, column 19)'],
    ['{"a":1} trailing', 'unexpected trailing characters at position 8 (line 1, column 9)'],
    ['{"a":"bad \\q escape"}', 'invalid escape in a string at position 10 (line 1, column 11)'],
    [
      '{"a":"raw\ttab"}',
      'unescaped control character in a string at position 9 (line 1, column 10)'
    ],
    ['[1,]', 'unexpected character "]" at position 3 (line 1, column 4)']
  ])('reports where %j goes wrong', (text, message) => {
    expect(() => parseJsonLossless(text)).toThrow(SyntaxError);
    expect(() => parseJsonLossless(text)).toThrow(message);
  });
});

const field = (name: string, type: string, frame: string, extra?: object): object => ({
  name,
  type,
  typeInfo: { frame, nullable: true },
  ...extra
});
const frame = (fields: object[], values: unknown[][], name = 'A'): object => ({
  schema: { name, fields, meta: { type: 'array' } },
  data: { values }
});
const resultFrames = (text: string): unknown[] => {
  const parsed = parseJsonLossless(text);
  const result = asRecord(asRecord(asRecord(parsed)?.results)?.A);
  return asArray(result?.frames) ?? [];
};
const text = (value: unknown): string => JSON.stringify(value);

describe('framesToRows', () => {
  it('zips each column with its field name', () => {
    const rows = framesToRows([
      frame(
        [field('id', 'number', 'int64'), field('name', 'string', 'string')],
        [
          [1, 2],
          ['a', 'b']
        ]
      )
    ]);
    expect(rows).toEqual([
      { id: 1, name: 'a' },
      { id: 2, name: 'b' }
    ]);
  });

  it('returns integers beyond the safe range with their digits intact', () => {
    // 12345678901234567890 arrives as an unquoted number in a uint64 column.
    const rows = resultFrames(
      '{"results":{"A":{"frames":[{"schema":{"fields":[{"name":"a","type":"string","typeInfo":{"frame":"string"}},{"name":"b","type":"number","typeInfo":{"frame":"int64"}},{"name":"c","type":"string","typeInfo":{"frame":"string"}},{"name":"d","type":"number","typeInfo":{"frame":"uint64"}}]},"data":{"values":[["9007199254740993"],["9007199254740993"],["12345678901234567890"],[12345678901234567890]]}}]}}}'
    );
    expect(text(framesToRows(rows)[0])).toBe(
      '{"a":"9007199254740993","b":"9007199254740993","c":"12345678901234567890","d":"12345678901234567890"}'
    );
  });

  it('turns a whole int64 or uint64 column into strings once one value is too large', () => {
    const rows = resultFrames(
      '{"results":{"A":{"frames":[{"schema":{"fields":[{"name":"big","type":"number","typeInfo":{"frame":"uint64"}},{"name":"small","type":"number","typeInfo":{"frame":"int64"}},{"name":"float","type":"number","typeInfo":{"frame":"float64"}}]},"data":{"values":[[1,9007199254740992],[1,2],[1.5,2.5]]}}]}}}'
    );
    expect(framesToRows(rows)).toEqual([
      { big: '1', small: 1, float: 1.5 },
      { big: '9007199254740992', small: 2, float: 2.5 }
    ]);
  });

  it('prints time columns as ISO 8601 UTC with milliseconds and keeps null', () => {
    const rows = framesToRows([
      frame(
        [field('at', 'time', 'time'), field('v', 'number', 'float64')],
        [
          [1798194030456, null],
          [1, null]
        ]
      )
    ]);
    expect(rows).toEqual([
      { at: new Date(1798194030456).toISOString(), v: 1 },
      { at: null, v: null }
    ]);
    expect(rows[0]?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('adds the labels of value fields to every row', () => {
    const rows = framesToRows([
      frame(
        [
          field('Time', 'time', 'time'),
          field('Value', 'number', 'float64', { labels: { src: 'probe' } })
        ],
        [[1798194030456], [1]]
      )
    ]);
    expect(rows).toEqual([
      { Time: new Date(1798194030456).toISOString(), Value: 1, labels: { src: 'probe' } }
    ]);
  });

  it('adds no labels key for the empty labels Grafana puts on every unlabelled value field', () => {
    // The shape VictoriaMetrics really returns for vector(1), seen during the real-environment check.
    const rows = framesToRows([
      frame(
        [field('Time', 'time', 'time'), field('Value', 'number', 'float64', { labels: {} })],
        [[1798194030456], [1]]
      )
    ]);
    expect(rows).toEqual([{ Time: new Date(1798194030456).toISOString(), Value: 1 }]);
  });

  it('tags each row with its frame only when there are several frames', () => {
    const frames = [
      frame([field('v', 'number', 'float64')], [[1]], 'series one'),
      frame([field('v', 'number', 'float64')], [[2]], ''),
      frame([field('v', 'number', 'float64')], [[3]], 'series three')
    ];
    expect(framesToRows(frames.slice(0, 1))).toEqual([{ v: 1 }]);
    expect(framesToRows(frames)).toEqual([
      { frame: 'series one', v: 1 },
      { frame: 1, v: 2 },
      { frame: 'series three', v: 3 }
    ]);
  });

  it('suffixes duplicate field names instead of overwriting', () => {
    const rows = framesToRows([
      frame([field('id', 'number', 'int64'), field('id', 'string', 'string')], [[1], ['x']])
    ]);
    expect(rows).toEqual([{ id: 1, id_2: 'x' }]);
  });

  it('lets a column neither shadow the frame nor the labels key', () => {
    const rows = framesToRows([
      frame(
        [field('frame', 'string', 'string'), field('labels', 'string', 'string')],
        [['c'], ['d']],
        'F'
      ),
      frame([field('v', 'number', 'float64', { labels: { app: 'web' } })], [[1]], 'G')
    ]);
    expect(rows).toEqual([
      { frame: 'F', frame_2: 'c', labels_2: 'd' },
      { frame: 'G', v: 1, labels: { app: 'web' } }
    ]);
  });

  it('names a nameless column by its position', () => {
    expect(framesToRows([frame([{ type: 'string' }], [['x']])])).toEqual([{ column_1: 'x' }]);
  });

  it.each([
    ['no frames', []],
    ['a frame without fields', [{ schema: { fields: [] }, data: { values: [] } }]],
    ['frames with empty values', [frame([field('a', 'string', 'string')], [[]])]],
    ['frames without data', [{ schema: { fields: [field('a', 'string', 'string')] } }]]
  ])('returns [] for %s', (_name, frames) => {
    expect(framesToRows(frames)).toEqual([]);
  });
});

describe('classifyQueryError', () => {
  const base = { status: 500, errorSource: 'plugin' };

  it('passes a syntax error through as validation_error', () => {
    const error = 'db query error: Error 1064 (42000): You have an error in your SQL syntax';
    const failure = classifyQueryError({ ...base, error });
    expect(failure.code).toBe('validation_error');
    expect(failure.message).toContain(error);
    expect(failure.detail).toEqual({ status: 500, errorSource: 'plugin', error });
  });

  it('explains that Grafana hides the cause of a failed query', () => {
    const error = 'db query error: query failed - please inspect Grafana server log for details';
    const failure = classifyQueryError({ status: 500, errorSource: 'downstream', error });
    expect(failure.code).toBe('server_error');
    expect(failure.message).toContain(error);
    expect(failure.message).toContain('database.table');
    expect(failure.message).toContain('GROUP BY');
  });

  it('suggests aliases for duplicate column names', () => {
    const error =
      'convert frame from rows error: duplicate column names are not allowed, found identical name "id" at column indices 2 and 3';
    const failure = classifyQueryError({ error });
    expect(failure.code).toBe('validation_error');
    expect(failure.message).toContain(error);
    expect(failure.message).toContain('AS a_id');
  });

  it('points at the missing format of an unrecognized query model', () => {
    const failure = classifyQueryError({ ...base, error: 'Unrecognized query model format: ""' });
    expect(failure.code).toBe('validation_error');
    expect(failure.message).toContain('--sql');
    expect(failure.message).toContain('"format"');
  });

  it.each([
    [
      'plugin',
      { status: 500, errorSource: 'plugin', error: 'unknown field xyz' },
      'validation_error'
    ],
    [
      'undefined object',
      {
        status: 500,
        errorSource: 'downstream',
        error: 'ERROR: relation "t" does not exist (SQLSTATE 42P01)'
      },
      'validation_error'
    ],
    ['mssql syntax', { status: 500, error: "Incorrect syntax near 'FORM'." }, 'validation_error'],
    ['other', { status: 500, errorSource: 'downstream', error: 'boom' }, 'server_error'],
    ['missing text', { status: 500, errorSource: 'downstream' }, 'server_error']
  ])('maps %s to %s', (_name, result, code) => {
    const failure = classifyQueryError(result);
    expect(failure.code).toBe(code);
    expect(failure.detail.error).toBe(asRecord(result)?.error ?? '');
  });
});

describe('resultFromErrorDetail', () => {
  const envelope = {
    results: {
      A: { status: 500, error: 'db query error: Error 1064 (42000)', errorSource: 'plugin' }
    }
  };
  const expected = {
    status: 500,
    errorSource: 'plugin',
    error: 'db query error: Error 1064 (42000)'
  };

  it('reads results.A from a parsed body or from a body field', () => {
    expect(resultFromErrorDetail(envelope)).toEqual(expected);
    expect(
      resultFromErrorDetail({ status: 400, method: 'POST', path: '/api/ds/query', body: envelope })
    ).toEqual(expected);
    expect(resultFromErrorDetail({ status: 400, body: JSON.stringify(envelope) })).toEqual(
      expected
    );
    expect(resultFromErrorDetail(JSON.stringify(envelope))).toEqual(expected);
  });

  it('reads the leading fields of a truncated body', () => {
    const long = JSON.stringify(envelope).replace(
      '"errorSource":"plugin"',
      `"errorSource":"plugin","padding":"${'x'.repeat(480)}"`
    );
    expect(long.length).toBeGreaterThan(500);
    expect(resultFromErrorDetail(long.slice(0, 500))).toEqual(expected);
  });

  it('returns undefined when there is no result to read', () => {
    expect(resultFromErrorDetail({ message: 'Data source not found' })).toBeUndefined();
    expect(resultFromErrorDetail('<html>Bad Gateway</html>')).toBeUndefined();
    expect(resultFromErrorDetail(undefined)).toBeUndefined();
  });
});
