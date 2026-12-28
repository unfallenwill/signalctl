import { defineCommand } from 'citty';
import type { SignalctlConfig } from '../../config.js';
import { loadConfig, parseTimeToUnixSeconds, positiveInteger } from '../../config.js';
import { isSignalctlError, SignalctlError } from '../../errors.js';
import type { Row } from '../../frames.js';
import {
  asArray,
  asRecord,
  classifyQueryError,
  framesToRows,
  parseJsonLossless,
  resultFromErrorDetail
} from '../../frames.js';
import { grafanaRequest, grafanaRequestText } from '../../http.js';
import {
  fitBudget,
  isColorEnabled,
  maxBytesFrom,
  writeJson,
  writeNdjson,
  writeStderr,
  writeTable
} from '../../output.js';
import { assertReadOnlySql } from '../../sqlGuard.js';
import { editDistance, isCloseEnough } from '../../suggest.js';

/** Datasource types whose query model is `rawSql`; everything else goes through `--body`. */
const SQL_TYPES = new Set(['mysql', 'postgres', 'mssql']);
const DEFAULT_LIMIT = 100;
const STDIN = '-';
const QUERY_PATH = '/api/ds/query';

interface Datasource {
  uid: string;
  name: string;
  type: string;
}

type Entry = { kind: 'sql'; text: string } | { kind: 'body'; model: Row };

const usageError = (message: string): SignalctlError =>
  new SignalctlError('validation_error', message);

function stringField(value: unknown, key: string): string | undefined {
  const field = asRecord(value)?.[key];
  return typeof field === 'string' ? field : undefined;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw usageError('"-" reads the query from stdin, but stdin is a terminal');
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin as AsyncIterable<Buffer | string>) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readText(flag: string, text: string): Promise<string> {
  if (text !== STDIN) return text;
  const input = await readStdin();
  if (input.trim() === '') {
    throw usageError(
      `${flag} - read an empty stdin. Pipe the query in, for example: echo 'SELECT 1' | signalctl datasources query mysql --sql -`
    );
  }
  return input;
}

/** Exactly one of `--sql` / `--body`, checked before anything is sent. */
async function readEntry(sql: string | undefined, body: string | undefined): Promise<Entry> {
  if (sql !== undefined && body !== undefined) {
    throw usageError('Pass either --sql or --body, not both.');
  }
  if (sql !== undefined) {
    const text = await readText('--sql', sql);
    assertReadOnlySql(text);
    return { kind: 'sql', text };
  }
  if (body !== undefined) {
    const text = await readText('--body', body);
    let model: Row | undefined;
    try {
      model = asRecord(parseJsonLossless(text));
      if (!model) throw new SyntaxError('the query model must be a JSON object');
    } catch (e) {
      throw new SignalctlError(
        'validation_error',
        `--body is not a JSON object: ${(e as Error).message}. Pass the datasource's query model, for example '{"expr":"up","instant":true}'.`,
        { parseError: (e as Error).message }
      );
    }
    // A SQL datasource reached through --body gets the same read-only check as --sql.
    const rawSql = model.rawSql;
    if (typeof rawSql === 'string') assertReadOnlySql(rawSql);
    return { kind: 'body', model };
  }
  throw usageError(
    "Pass a query: --sql for SQL datasources (mysql, postgres, mssql), or --body with the datasource's query model JSON."
  );
}

function toMillis(raw: string): string {
  return String(parseTimeToUnixSeconds(raw) * 1000);
}

/** The datasource whose uid or name looks like a typo of `token`; nothing when none is close. */
function closestMatch(token: string, list: Datasource[]): Datasource | undefined {
  let best: { datasource: Datasource; label: string } | undefined;
  for (const datasource of list) {
    for (const label of [datasource.uid, datasource.name]) {
      if (!best || editDistance(token, label) < editDistance(token, best.label)) {
        best = { datasource, label };
      }
    }
  }
  // "Closest match: mysql" for an unrelated name would send an agent to query the wrong datasource.
  return best && isCloseEnough(best.label, editDistance(token, best.label))
    ? best.datasource
    : undefined;
}

function describeList(list: Datasource[]): string {
  return list.map((ds) => `${ds.uid} (name "${ds.name}", type ${ds.type || 'unknown'})`).join(', ');
}

function toDatasource(value: unknown, fallback: string): Datasource {
  return {
    uid: stringField(value, 'uid') ?? fallback,
    name: stringField(value, 'name') ?? fallback,
    type: stringField(value, 'type') ?? ''
  };
}

async function lookup(
  cfg: SignalctlConfig,
  by: 'uid' | 'name',
  token: string
): Promise<Datasource> {
  const found = await grafanaRequest<unknown>(cfg, {
    extraPath: `/api/datasources/${by}/${encodeURIComponent(token)}`
  });
  return toDatasource(found, token);
}

/** A datasource is not reachable by this token: list what is, so the next try can be right. */
async function notFoundError(cfg: SignalctlConfig, token: string): Promise<SignalctlError> {
  let list: Datasource[] | undefined;
  try {
    const raw = await grafanaRequest<unknown>(cfg, { extraPath: '/api/datasources' });
    list = (asArray(raw) ?? []).map((ds) => toDatasource(ds, '')).filter((ds) => ds.uid !== '');
  } catch (e) {
    if (!isSignalctlError(e) || e.code !== 'auth_error') throw e;
  }
  if (!list) {
    return new SignalctlError(
      'not_found',
      `Datasource "${token}" was not found, and the datasource list could not be read to suggest candidates (it needs datasources:read). Pass the datasource UID; a UID can be queried without that permission.`,
      { datasource: token }
    );
  }
  const closest = closestMatch(token, list);
  const visible =
    list.length === 0
      ? 'This Grafana exposes no datasources to this token.'
      : `Visible datasources: ${describeList(list)}.${closest ? ` Closest match: "${closest.name}".` : ''}`;
  return new SignalctlError(
    'not_found',
    `Datasource "${token}" was not found. ${visible} Pass the datasource UID or its exact name.`,
    closest
      ? { datasource: token, datasources: list, closest: closest.uid }
      : { datasource: token, datasources: list }
  );
}

/**
 * UID first, then exact name. Without `datasources:read` the metadata is unreadable, so the
 * token is used as a UID as it is: a UID still answers `/api/ds/query`.
 */
async function resolveDatasource(cfg: SignalctlConfig, token: string): Promise<Datasource> {
  try {
    return await lookup(cfg, 'uid', token);
  } catch (e) {
    if (!isSignalctlError(e)) throw e;
    if (e.code === 'auth_error') return { uid: token, name: token, type: '' };
    if (e.code !== 'not_found') throw e;
  }
  try {
    return await lookup(cfg, 'name', token);
  } catch (e) {
    if (!isSignalctlError(e)) throw e;
    throw await notFoundError(cfg, token);
  }
}

function requestBody(ds: Datasource, entry: Entry, fromMs: string, toMs: string): Row {
  const query: Row =
    entry.kind === 'sql'
      ? { refId: 'A', datasource: { uid: ds.uid }, rawSql: entry.text, format: 'table' }
      : { ...entry.model, refId: 'A', datasource: { uid: ds.uid } };
  return { queries: [query], from: fromMs, to: toMs };
}

async function sendQuery(
  cfg: SignalctlConfig,
  ds: Datasource,
  body: Row,
  timeoutMs: number | undefined
): Promise<string> {
  try {
    return await grafanaRequestText(cfg, {
      method: 'POST',
      extraPath: QUERY_PATH,
      body,
      accept: 'application/json',
      ...(timeoutMs === undefined ? {} : { timeoutMs })
    });
  } catch (e) {
    if (!isSignalctlError(e)) throw e;
    if (e.code === 'not_found') throw await notFoundError(cfg, ds.uid);
    // Grafana answers a failed query with HTTP 400 and the usual results envelope.
    const failed = resultFromErrorDetail(e.detail);
    if (failed) {
      const failure = classifyQueryError(failed);
      throw new SignalctlError(failure.code, failure.message, {
        datasource: ds.uid,
        ...failure.detail
      });
    }
    throw e;
  }
}

function parseResponse(text: string): Row {
  let parsed: unknown;
  try {
    parsed = parseJsonLossless(text);
  } catch (e) {
    throw new SignalctlError('parse_error', 'failed to parse the /api/ds/query response as JSON', {
      parseError: (e as Error).message,
      snippet: text.slice(0, 500)
    });
  }
  const result = asRecord(asRecord(asRecord(parsed)?.results)?.A);
  if (!result) {
    throw new SignalctlError('parse_error', 'unexpected /api/ds/query response: no results.A', {
      snippet: text.slice(0, 500)
    });
  }
  return result;
}

function tableText(value: unknown): string {
  if (value === undefined || value === null) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function emit(
  rows: Row[],
  format: 'json' | 'ndjson' | 'table',
  limit: number,
  hint: string,
  noColor: boolean,
  maxBytesFlag: unknown
): void {
  const capped = rows.length > limit ? rows.slice(0, limit) : rows;
  const maxBytes = maxBytesFrom(maxBytesFlag);
  const fitted = fitBudget(capped, maxBytes);
  const shown = fitted.items as Row[];
  if (fitted.oversized) {
    throw new SignalctlError(
      'result_too_large',
      `One row is ${fitted.bytes} bytes, over the --max-bytes budget of ${maxBytes}, so nothing was printed. Narrow the SQL or the query, or raise --max-bytes.`,
      { bytes: fitted.bytes, maxBytes }
    );
  }
  if (format === 'table') {
    const headers = [...new Set(shown.flatMap((row) => Object.keys(row)))];
    writeTable(
      headers,
      shown.map((row) => headers.map((header) => tableText(row[header]))),
      isColorEnabled(noColor)
    );
  } else if (format === 'ndjson') {
    writeNdjson(shown);
  } else {
    writeJson(shown);
  }
  if (rows.length === 0) {
    writeStderr({
      warning: 'empty_result',
      hint: 'No rows matched. Check the names in the statement against what exists: information_schema.tables for a table, signalctl metrics label-values __name__ for a metric.'
    });
  }
  if (shown.length < rows.length) {
    // One warning whether the row cap, the byte budget or both left rows out.
    const byBudget = fitted.dropped > 0;
    writeStderr({
      warning: 'result_truncated',
      returned: shown.length,
      total: rows.length,
      ...(byBudget ? { budget_bytes: maxBytes } : {}),
      hint: byBudget
        ? `Narrow the SQL or the query, or raise --max-bytes (${shown.length} of ${rows.length} shown).`
        : `${hint} to see more than the first ${shown.length} of ${rows.length} rows.`
    });
  }
}

export default defineCommand({
  meta: {
    name: 'query',
    description:
      'Query any datasource read-only: --sql for SQL datasources, --body for the native query model'
  },
  args: {
    datasource: {
      type: 'positional',
      required: true,
      valueHint: 'uid-or-name',
      description: 'Datasource UID or exact name'
    },
    sql: {
      type: 'string',
      description: 'Read-only SQL (mysql, postgres, mssql). "-" reads it from stdin'
    },
    body: {
      type: 'string',
      description: "The datasource's query model as one JSON object. '-' reads it from stdin"
    },
    start: {
      type: 'string',
      default: '1h',
      description: 'Start of the time range: now | 5m | ISO | unix'
    },
    end: {
      type: 'string',
      default: 'now',
      description: 'End of the time range: now | 5m | ISO | unix'
    },
    limit: {
      type: 'string',
      default: String(DEFAULT_LIMIT),
      description:
        'Max rows to print. The SQL itself runs without a LIMIT, so bound it with WHERE or LIMIT. More rows trigger a result_truncated warning on stderr'
    },
    format: {
      type: 'enum',
      options: ['json', 'ndjson', 'table'],
      default: 'json',
      description: 'json: array of row objects (default); ndjson: one row per line; table'
    },
    timeout: {
      type: 'string',
      valueHint: 'ms',
      description: 'Request timeout in milliseconds (default 30000)'
    }
  },
  async run({ args }) {
    const entry = await readEntry(args.sql, args.body);
    const limit = positiveInteger('--limit', args.limit) ?? DEFAULT_LIMIT;
    const timeoutMs = positiveInteger('--timeout', args.timeout);
    const fromMs = toMillis(args.start);
    const toMs = toMillis(args.end);
    const cfg = loadConfig(process.env, {
      server: args.server || undefined,
      token: args.token || undefined
    });
    const ds = await resolveDatasource(cfg, args.datasource);
    if (entry.kind === 'sql' && ds.type !== '' && !SQL_TYPES.has(ds.type)) {
      throw new SignalctlError(
        'validation_error',
        `Datasource "${ds.name}" (uid "${ds.uid}") has type "${ds.type}", which is not a SQL datasource; --sql applies to mysql, postgres and mssql only. Pass the datasource's native query model with --body instead.`,
        { datasource: ds.uid, type: ds.type }
      );
    }
    const text = await sendQuery(cfg, ds, requestBody(ds, entry, fromMs, toMs), timeoutMs);
    const result = parseResponse(text);
    if (result.error !== undefined && result.error !== null && result.error !== '') {
      const failure = classifyQueryError(result);
      throw new SignalctlError(failure.code, failure.message, {
        datasource: ds.uid,
        ...failure.detail
      });
    }
    const hint =
      entry.kind === 'sql'
        ? 'Narrow the SQL with a WHERE clause or LIMIT, or raise --limit,'
        : 'Narrow the query (a shorter --start/--end range, a stricter filter or aggregation), or raise --limit,';
    emit(
      framesToRows(asArray(result.frames) ?? []),
      args.format,
      limit,
      hint,
      args.noColor === true,
      args.maxBytes
    );
  }
});
