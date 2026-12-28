import type { SignalctlErrorCode } from './errors.js';

export type Row = Record<string, unknown>;

export function asRecord(value: unknown): Row | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Row)
    : undefined;
}

export function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

const MAX_SAFE_INTEGER = 9007199254740991n;
const INTEGER_LITERAL = /^-?(0|[1-9]\d*)$/;
const NUMBER_CHARS = /[-+0-9.eE]/;
const MAX_DEPTH = 256;

function setKey(target: Row, key: string, value: unknown): void {
  // Plain assignment would turn a "__proto__" key into a prototype change.
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

/**
 * `JSON.parse`, except that integers beyond ±(2^53-1) come back as their digit string
 * instead of a rounded number. Everything else is a plain JavaScript value.
 */
export function parseJsonLossless(text: string): unknown {
  const n = text.length;
  let i = 0;

  function fail(what: string): never {
    const line = text.slice(0, i).split('\n').length;
    const column = i - text.lastIndexOf('\n', Math.max(i - 1, 0));
    throw new SyntaxError(`${what} at position ${i} (line ${line}, column ${column})`);
  }
  function skipWhitespace(): void {
    while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) {
      i += 1;
    }
  }
  function parseString(): string {
    const start = i;
    let firstEscape = -1;
    i += 1;
    while (i < n) {
      const code = text.charCodeAt(i);
      if (code === 0x5c) {
        if (firstEscape === -1) firstEscape = i;
        i += 2;
      } else if (code === 0x22) {
        const literal = text.slice(start, i + 1);
        i += 1;
        try {
          return JSON.parse(literal) as string;
        } catch {
          i = firstEscape;
          return fail('invalid escape in a string');
        }
      } else {
        if (code < 0x20) fail('unescaped control character in a string');
        i += 1;
      }
    }
    return fail('unterminated string');
  }
  function parseNumber(): number | string {
    const start = i;
    while (i < n && NUMBER_CHARS.test(text[i] ?? '')) i += 1;
    const raw = text.slice(start, i);
    if (raw === '') return fail(`unexpected character ${JSON.stringify(text[i])}`);
    if (INTEGER_LITERAL.test(raw)) {
      const big = BigInt(raw);
      return big > MAX_SAFE_INTEGER || big < -MAX_SAFE_INTEGER ? raw : Number(raw);
    }
    let value: number;
    try {
      value = JSON.parse(raw) as number;
    } catch {
      return fail('invalid number');
    }
    // A literal such as 1e400 is not representable; keep its text rather than null.
    return Number.isFinite(value) ? value : raw;
  }
  function parseLiteral(word: string): void {
    if (!text.startsWith(word, i)) fail(`invalid literal, expected "${word}"`);
    i += word.length;
  }
  function parseValue(depth: number): unknown {
    if (depth > MAX_DEPTH) fail('document is nested too deeply');
    skipWhitespace();
    switch (text[i]) {
      case undefined:
        return fail('unexpected end of input');
      case '{':
        return parseObject(depth);
      case '[':
        return parseArray(depth);
      case '"':
        return parseString();
      case 't':
        parseLiteral('true');
        return true;
      case 'f':
        parseLiteral('false');
        return false;
      case 'n':
        parseLiteral('null');
        return null;
      default:
        return parseNumber();
    }
  }
  function parseObject(depth: number): Row {
    const out: Row = Object.create(null) as Row;
    i += 1;
    skipWhitespace();
    if (text[i] === '}') {
      i += 1;
      return out;
    }
    for (;;) {
      skipWhitespace();
      if (text[i] !== '"') fail('expected a quoted object key');
      const key = parseString();
      skipWhitespace();
      if (text[i] !== ':') fail("expected ':' after an object key");
      i += 1;
      setKey(out, key, parseValue(depth + 1));
      skipWhitespace();
      const c = text[i];
      if (c === ',') {
        i += 1;
      } else if (c === '}') {
        i += 1;
        return out;
      } else {
        fail("expected ',' or '}' in an object");
      }
    }
  }
  function parseArray(depth: number): unknown[] {
    const out: unknown[] = [];
    i += 1;
    skipWhitespace();
    if (text[i] === ']') {
      i += 1;
      return out;
    }
    for (;;) {
      out.push(parseValue(depth + 1));
      skipWhitespace();
      const c = text[i];
      if (c === ',') {
        i += 1;
      } else if (c === ']') {
        i += 1;
        return out;
      } else {
        fail("expected ',' or ']' in an array");
      }
    }
  }

  const value = parseValue(0);
  skipWhitespace();
  if (i !== n) fail('unexpected trailing characters');
  return value;
}

interface Column {
  name: string;
  values: unknown[];
  time: boolean;
  /** An int64/uint64 column holding a value beyond 2^53-1: the whole column becomes text. */
  bigInt: boolean;
}

function cell(column: Column, row: number): unknown {
  const value = column.values[row];
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && column.time) {
    return Number.isFinite(value) ? new Date(value).toISOString() : value;
  }
  if (column.bigInt && typeof value === 'number') return String(value);
  return value;
}

function frameRows(frame: unknown, index: number, multiFrame: boolean): Row[] {
  const schema = asRecord(asRecord(frame)?.schema);
  const fields = asArray(schema?.fields) ?? [];
  const values = asArray(asRecord(asRecord(frame)?.data)?.values) ?? [];
  if (fields.length === 0) return [];

  let rowCount = 0;
  let hasLabels = false;
  const labels: Row = {};
  const columns: Column[] = fields.map((raw, i) => {
    const field = asRecord(raw);
    const typeInfo = asRecord(field?.typeInfo);
    const frameType = typeInfo?.frame;
    const column: Column = {
      name: '',
      values: asArray(values[i]) ?? [],
      time: field?.type === 'time',
      bigInt: false
    };
    rowCount = Math.max(rowCount, column.values.length);
    column.bigInt =
      (frameType === 'int64' || frameType === 'uint64') &&
      column.values.some((value) => typeof value === 'string');
    const fieldLabels = asRecord(field?.labels);
    // Grafana puts `labels: {}` on every value field that has none. An empty object says nothing,
    // so only real labels earn a key on each row.
    if (fieldLabels && Object.keys(fieldLabels).length > 0) {
      hasLabels = true;
      Object.assign(labels, fieldLabels);
    }
    return column;
  });
  if (rowCount === 0) return [];

  // "frame" and "labels" are reserved for the envelope keys, so a column cannot shadow them.
  const used = new Set<string>(multiFrame ? ['frame', 'labels'] : hasLabels ? ['labels'] : []);
  columns.forEach((column, i) => {
    const name = asRecord(fields[i])?.name;
    const base =
      (typeof name === 'string' || typeof name === 'number') && String(name) !== ''
        ? String(name)
        : `column_${i + 1}`;
    let candidate = base;
    for (let suffix = 2; used.has(candidate); suffix += 1) candidate = `${base}_${suffix}`;
    used.add(candidate);
    column.name = candidate;
  });

  const rows: Row[] = [];
  for (let r = 0; r < rowCount; r += 1) {
    const row: Row = {};
    if (multiFrame) {
      const name = schema?.name;
      setKey(row, 'frame', typeof name === 'string' && name !== '' ? name : index);
    }
    for (const column of columns) setKey(row, column.name, cell(column, r));
    if (hasLabels) setKey(row, 'labels', { ...labels });
    rows.push(row);
  }
  return rows;
}

/**
 * Columnar Grafana data frames (`/api/ds/query`) as an array of row objects.
 *
 * - Keys are `schema.fields[].name` (duplicates get a `_2` suffix), values come from `data.values`.
 * - `time` fields become ISO 8601 UTC strings; int64/uint64 fields holding a value beyond
 *   2^53-1 are returned as digit strings for the whole column.
 * - A `labels` key appears when a value field carries labels; an empty `labels: {}` does not count.
 * - A `frame` key (`schema.name`, else the 0-based index) appears when there are several frames.
 */
export function framesToRows(frames: readonly unknown[]): Row[] {
  const multiFrame = frames.length > 1;
  return frames.flatMap((frame, index) => frameRows(frame, index, multiFrame));
}

export interface QueryFailure {
  code: SignalctlErrorCode;
  message: string;
  detail: Row;
}

const HIDDEN_CAUSE = /query failed - please inspect grafana server log for details/i;
const DUPLICATE_COLUMNS = /duplicate column names are not allowed/i;
const UNRECOGNIZED_MODEL = /unrecognized query model format/i;
const QUERY_MISTAKE = [
  /\berror \d+ \([0-9a-z]{5}\)/i,
  /you have an error in your sql syntax/i,
  /syntax error at or near/i,
  /\(sqlstate 42[0-9a-z]{3}\)/i,
  /incorrect syntax/i,
  /invalid (object|column) name/i,
  /does not exist/i
];

/** Turn a failed `results.A` into the error an agent can act on. */
export function classifyQueryError(result: Row): QueryFailure {
  const error = typeof result.error === 'string' ? result.error : '';
  const errorSource = typeof result.errorSource === 'string' ? result.errorSource : '';
  const detail: Row = {};
  if (result.status !== undefined) detail.status = result.status;
  if (result.errorSource !== undefined) detail.errorSource = result.errorSource;
  detail.error = error;
  const what = error || `no error text (status ${String(result.status ?? 'unknown')})`;

  if (DUPLICATE_COLUMNS.test(error)) {
    return {
      code: 'validation_error',
      message: `${error}. Give columns with the same name distinct aliases, for example SELECT a.id AS a_id, b.id AS b_id.`,
      detail
    };
  }
  if (HIDDEN_CAUSE.test(error)) {
    return {
      code: 'server_error',
      message: `${error}. Grafana hides the database's reason. Common causes: the table does not exist; the table must be qualified as database.table because the datasource has no default database; the datasource's database user has no permission on it; a GROUP BY query sorts by a column that is neither grouped nor aggregated. To see what there is to query: SELECT table_schema, table_name FROM information_schema.tables LIMIT 100 (MySQL, PostgreSQL and SQL Server all have it). The Grafana server log has the exact reason.`,
      detail
    };
  }
  if (UNRECOGNIZED_MODEL.test(error)) {
    return {
      code: 'validation_error',
      message: `${error}. The query model is missing a field the datasource requires; SQL datasources need "format" — use --sql, or pass {"rawSql": "...", "format": "table"} with --body.`,
      detail
    };
  }
  if (errorSource === 'plugin') {
    return {
      code: 'validation_error',
      message: `${error}. The datasource plugin rejected the query model (errorSource: plugin). Check the --body JSON against the datasource's query model, or use --sql for SQL datasources.`,
      detail
    };
  }
  if (QUERY_MISTAKE.some((pattern) => pattern.test(error))) {
    return {
      code: 'validation_error',
      message: `The database rejected the query: ${error}. Fix the query and retry.`,
      detail
    };
  }
  return { code: 'server_error', message: `The datasource query failed: ${what}.`, detail };
}

function unquote(json: string): string | undefined {
  try {
    return JSON.parse(json) as string;
  } catch {
    return undefined;
  }
}

/**
 * `results.A` of a request that answered with an error status, whatever shape the HTTP
 * layer preserved the body in: parsed JSON, a `body` field, raw text, or truncated text.
 */
export function resultFromErrorDetail(detail: unknown): Row | undefined {
  const record = asRecord(detail);
  const result = asRecord(asRecord(record?.results)?.A);
  if (result) return result;
  if (record?.body !== undefined) return resultFromErrorDetail(record.body);
  if (typeof detail !== 'string') return undefined;
  try {
    return resultFromErrorDetail(parseJsonLossless(detail));
  } catch {
    // The text was cut off before the end: read the leading fields on their own.
  }
  const error = unquote(`"${/"error"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(detail)?.[1] ?? ''}"`);
  if (error === undefined || error === '') return undefined;
  const source = /"errorSource"\s*:\s*"([^"]*)"/.exec(detail)?.[1];
  const status = Number(/"status"\s*:\s*(\d+)/.exec(detail)?.[1]);
  return {
    error,
    ...(source === undefined ? {} : { errorSource: unquote(`"${source}"`) ?? source }),
    ...(Number.isNaN(status) ? {} : { status })
  };
}
