export interface CommandReturns {
  type: 'json-array' | 'ndjson' | 'string-array' | 'json-object';
  fields: string;
}

export interface CommandDoc {
  example?: string;
  returns?: CommandReturns;
  notes?: string;
}

/**
 * What each `--help` page adds to the argument list: a command to copy, what comes back, and what
 * you have to know to use it right. Written for a reader who meets the tool for the first time.
 */
const DOCS: Record<string, CommandDoc> = {
  'metrics/query': {
    example: `up                                              # one value per target
'sum by (job) (rate(http_requests_total[5m]))'    # per job: requests per second
--time 10m 'up'                                   # as of ten minutes ago`,
    returns: {
      type: 'json-array',
      fields: '[{metric:{<labels>}, value:[<unix_seconds>,"<value>"]}, ...]'
    },
    notes: `PromQL names a series by its labels; {} is every series (heavy).
Find out what exists first: signalctl metrics label-values __name__ (metric names), signalctl metrics labels.
--top keeps the N highest series, highest first. PromQL's own topk(N, ...) and sort_desc() rank on the
server instead.
--time: now | 5m | 1h | 24h | 7d | ISO 8601 | unix seconds.`
  },
  'metrics/range': {
    example: `'rate(http_requests_total[5m])' --start 1h --step 5m   # points per series
up --stats                                                  # one row of numbers per series
up --stats --format table`,
    returns: {
      type: 'json-array',
      fields:
        '[{metric:{<labels>}, values:[[<unix_seconds>,"<value>"], ...]}, ...]  with --stats: [{metric, points, min, max, avg, last}, ...]'
    },
    notes: `--start/--end: now | 5m | 1h | 24h | 7d | ISO 8601 | unix seconds; a relative value means "ago".
--step is the distance between points (30s, 5m, 1h): fewer points, less to read.
With --stats, --top keeps the N series with the highest maximum.
--stats replaces the points with numbers per series: the short way to answer "how high was it, and is it over".`
  },
  'metrics/series': {
    example: `'{job="api"}' --limit 5`,
    returns: {
      type: 'json-array',
      fields: '[{<label>: "<value>", ...}, ...]'
    },
    notes: `A selector names series by their labels; {} is every series (heavy).
Label names: signalctl metrics labels.`
  },
  'metrics/labels': {
    example: `--start 24h`,
    returns: { type: 'string-array', fields: '["__name__", "job", "instance", ...]' },
    notes: `The first step when you do not know what to query. The values of one label: signalctl metrics label-values <label>.`
  },
  'metrics/label-values': {
    example: `'__name__'   # the metric names
'job'`,
    returns: { type: 'string-array', fields: '["frontend", "backend", ...]' },
    notes: `__name__ is the label that holds the metric name, so label-values __name__ lists the metrics that exist.`
  },
  'logs/labels': {
    example: `--start 24h                       # a longer span also sees fields that only rare records carry
--query 'severity:ERROR'          # the fields that error records carry`,
    returns: { type: 'string-array', fields: '["_time", "_msg", "severity", "service.name", ...]' },
    notes: `The first step before logs query: the field names this environment really uses, stream labels and
parsed fields alike, the most common first. --query looks only at the records it matches.
The values of one field, with how many records carry each: signalctl logs label-values <field>.`
  },
  'logs/label-values': {
    example: `'severity'                        # how many records per level
'service.name' --query 'severity:ERROR'   # which services log errors`,
    returns: { type: 'json-array', fields: '[{value, hits}, ...]' },
    notes: `hits is how many records carry the value in the time span, most frequent first: counts without
reading a record. A field with very many distinct values (request IDs, trace IDs) is capped at
--limit (default 1000), and when that cap is reached hits comes back as 0.
Field names: signalctl logs labels.`
  },
  'logs/query': {
    example: `'*' --limit 5                                     # the latest records, to see their shape
'error' --limit 20 --fields _time,severity,_msg   # small records
'_stream:{service.name="frontend"}'               # one service
'panic' --around 3                                 # each match with up to 3 records before and after it
'* | stats by (severity) count() as n'             # counts per value of a field, calculated on the server
'* | top 7 by (_stream)'                           # the busiest streams; the count is in "hits"
'* | collapse_nums | top 5 by (_msg)'              # the most frequent message patterns`,
    returns: {
      type: 'json-array',
      fields: '[{_time, _msg, _stream, _stream_id, <parsed fields>, ...}, ...]'
    },
    notes: `LogsQL: a bare word matches the message; field:value matches a field; _stream:{...} selects by stream
labels; AND, OR, NOT combine; * is everything.
Field names differ between environments: signalctl logs labels lists them.
--fields keeps only the fields you name. A record with a dozen fields is several times the size of
_time and _msg. If none of the fields you name exists, the command fails and lists the ones that do;
if only some are missing, stderr gets a missing_fields warning. The severity field is called level on
some systems: logs labels tells.
COUNTS WITHOUT THE RECORDS: a | stats pipe returns one row per group of field values, and a | top
pipe the most frequent values with their count in "hits". Both are calculated on the server, so no
record is read; the counts come back as strings. | collapse_nums replaces the numbers in the message,
which makes | top by (_msg) rank message patterns.
--around N shows the --matches (default 5, at most 20) most recent matches, each with up to N records
before and after it from the same log stream, in time order. The match carries _match: true and the
records of one match share a _chunk number. The context is looked for in a one-hour window whatever
--start and --end are. --limit caps the records printed and never cuts into a match. The expression
must be filters only, because --around adds filters and a pipe of its own.
--limit (default 100) caps the records. --start/--end: now | 5m | 1h | 24h | 7d | ISO 8601 | unix
seconds; a relative value means "ago".`
  },
  'traces/services': {
    example: '(no args)',
    returns: { type: 'string-array', fields: '["frontend", "backend"]' },
    notes: 'Service names as the tracer reports them. Use one in traces get.'
  },
  'traces/get': {
    example: `'frontend' --stats --limit 200            # frontend's operations, each with a traceID to open
'frontend' --errors --limit 20                 # traces with a failed span, however rare
'frontend' --min-duration 2s --limit 50        # the slow ones
'frontend' --limit 1 --raw                     # whole traces: large`,
    returns: {
      type: 'json-array',
      fields:
        '[{traceID, rootSpan:{service,operation,duration_us,startTime,status}, spanCount, errorCount}, ...]  with --stats: [{operation, spans, traces, error_spans, error_rate, p50_us, p95_us, max_us, slowest_trace, latest_error_trace}, ...]'
    },
    notes: `--errors and --min-duration go to the backend, which filters before it counts: --limit is a
number of matching traces, so rare failures and rare slow traces still show up. The tool then keeps
its own definitions. Failed means an error tag that is true or otel.status_code ERROR, on any span.
Slow means the root span lasted at least that long; a trace without a root span never passes.
--stats counts the spans of the service in the traces fetched, per operation: how often each one ran
(spans, traces), how often it failed (error_rate is the fraction of its spans that failed, 0 to 1) and
how long it took. slowest_trace and latest_error_trace name the traces to open with traces trace.
Spans of other services in the same traces are not counted.
status is ok | error | unset, read from otel.status_code or the error tag. Multi-root traces report
their first root span as rootSpan.
--raw prints full Jaeger JSON: hundreds of kilobytes per trace, more than the output budget allows
unless --max-bytes is raised. To read one trace, take its traceID from the summary and run
signalctl traces trace <traceID>.`
  },
  'traces/trace': {
    example: `b7377bef6c97e4bebe2cacefe372376c                 # every span
b7377bef6c97e4bebe2cacefe372376c --errors   # only the failed spans and the path to them
b7377bef6c97e4bebe2cacefe372376c --raw     # span IDs, every tag, processes`,
    returns: {
      type: 'json-array',
      fields:
        '[{traceID, startTime, duration_us, spanCount, errorCount, spans_shown, spans:[{depth, service, operation, offset_us, duration_us, status, error?}, ...]}]'
    },
    notes: `spans are in start order. depth is the nesting under the trace's root: 0 for a root, and for a span whose
parent was not returned. offset_us counts from the start of the trace. error is the recorded reason of a
failed span.
The logs of the same request carry the trace ID: traceID is the value to look for there.
--errors lists each failed span and the spans that led to it from the root, leaving healthy siblings
out: the short way to see what went wrong. spanCount and errorCount still count the whole trace, and
spans_shown says how many are listed.`
  },
  'datasources/list': {
    example: '--format table   # a human view; the default is JSON',
    returns: {
      type: 'json-array',
      fields: '[{uid, name, type, isDefault, url}, ...]'
    },
    notes: `metrics, logs and traces commands find a compatible datasource by type on their own: Prometheus or
VictoriaMetrics for metrics, VictoriaLogs for logs, Jaeger for traces. Loki, Tempo and the like are not
among them; signalctl datasources query --body reaches those instead. Pass --metrics-uid, --logs-uid or
--traces-uid to choose one. datasources query takes a name or a UID from here.`
  },
  'datasources/query': {
    example: `mysql --sql 'SELECT 1 AS one'                       # by name or by UID
mysql --sql 'SELECT table_schema, table_name FROM information_schema.tables LIMIT 100'   # what there is
mysql --sql "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'shop' AND table_name = 'users'"
mysql --sql 'DESCRIBE shop.users'                  # MySQL only
mysql --sql 'SELECT id, name FROM shop.users LIMIT 5'
VictoriaMetrics --body '{"expr":"vector(1)","instant":true}'
mysql --sql - < query.sql                            # statement from stdin`,
    returns: {
      type: 'json-array',
      fields: '[{<column>: <value>, labels?: {...}, frame?: <name>}, ...]'
    },
    notes: `READ-ONLY, with no override. --sql is for mysql, postgres and mssql datasources. The statement must
start with SELECT, WITH, SHOW, DESCRIBE, DESC or EXPLAIN, be a single statement, and contain no INTO,
FOR UPDATE, FOR SHARE or LOCK IN SHARE MODE; EXPLAIN may only be followed by SELECT. Anything else is
refused before a request is sent. --body passes the native query model of any datasource (one query,
refId A): Grafana's own query JSON for that datasource type, as its plugin documentation shows. A
rawSql inside it gets the same check. --sql and --body: exactly one.
FINDING TABLES: information_schema.tables lists them on MySQL, PostgreSQL and SQL Server, and
information_schema.columns lists a table's columns. MySQL also has SHOW DATABASES and DESCRIBE
table; the other two do not. A datasource often has no default database: then SHOW TABLES fails and
tables must be written db.table. A name with a hyphen must be quoted: \`my-db\`.users on MySQL,
"my-db" elsewhere.
OUTPUT: rows keyed by column name; time columns are ISO 8601 UTC with milliseconds; integers beyond
9007199254740991 are strings; DECIMAL is already rounded to a float by Grafana; BINARY is lossy.
--limit (default 100) caps the rows printed, not the query: the SQL runs as written, so bound it
with WHERE or LIMIT. When it cuts anything, stderr gets result_truncated and the exit code stays 0. --start/--end (default: the last hour) feed time macros such as $__timeFilter().
WHEN IT FAILS: a syntax error comes back verbatim. "query failed - please inspect Grafana server log
for details" is Grafana hiding the reason: usually a missing table, db.table needed, no permission, or
ORDER BY on a non-aggregated column in a GROUP BY query. Duplicate column names fail: alias them.`
  },
  version: {
    example: '(no args)',
    returns: { type: 'json-object', fields: '{name, version}' }
  }
};

/**
 * The root help page: the question a reader arrives with, and the command that answers it.
 * Several commands in one answer are separated by " · ".
 */
export const START_HERE: Array<[string, string]> = [
  [
    'What exists: metric names, labels, log fields, services?',
    'signalctl metrics label-values __name__  ·  signalctl logs labels  ·  signalctl traces services'
  ],
  [
    'Which datasources are there, and what is in a table?',
    "signalctl datasources list  ·  signalctl datasources query <name> --sql '<read-only SQL>'"
  ],
  [
    'Which operation of a service is failing or slow?',
    'signalctl traces get <service> --stats --limit 200'
  ],
  [
    'Which requests failed, or took long?',
    'signalctl traces get <service> --errors --min-duration 500ms --limit 200'
  ],
  ['Why did a request fail?', 'signalctl traces trace <traceID> --errors'],
  ['What happened inside one request?', 'signalctl traces trace <traceID>'],
  ['What did a service log?', 'signalctl logs query <logsql> --fields _time,_msg'],
  ['A log line with the lines around it?', 'signalctl logs query <logsql> --around 3'],
  ['How many records per value of a log field?', 'signalctl logs label-values <field>'],
  ['Which series are highest?', 'signalctl metrics query <promql> --top 5'],
  ['Did a metric move?', 'signalctl metrics range <promql> --stats']
];

/** What no single command's page can say: how the pieces connect. */
export const HOW_IT_FITS: string[] = [
  'traces get <service> lists traces with their traceID; traces trace <traceID> shows the spans of one of them.',
  "The logs of the same request usually carry that traceID in a field: signalctl logs query '*' --limit 3 shows which.",
  'traces get takes --lookback; the other commands take --start and --end. All of them default to the last hour.',
  'datasources list gives the names and UIDs that datasources query takes.'
];

export function getDoc(path: string): CommandDoc | undefined {
  return DOCS[path];
}

export function commandPath(parts: string[]): string {
  return parts.filter(Boolean).join('/');
}

/** citty's usage table, followed by what an agent needs to call the command right. */
export function appendDocSection(usage: string, path: string[]): string {
  const doc = getDoc(commandPath(path));
  const out: string[] = [usage];
  if (path.length === 0) {
    out.push('', 'WHERE TO START');
    for (const [question, commands] of START_HERE) out.push(`  ${question}`, `      ${commands}`);
    out.push('', 'HOW IT FITS TOGETHER', ...HOW_IT_FITS.map((line) => `  - ${line}`));
  }
  if (doc?.example) {
    out.push('', 'EXAMPLE', `  ${doc.example.replace(/\n/g, '\n  ')}`);
  }
  if (doc?.returns) {
    out.push('', 'RETURNS', `  ${doc.returns.type}: ${doc.returns.fields}`);
  }
  if (doc?.notes) {
    out.push('', 'NOTES', `  ${doc.notes.replace(/\n/g, '\n  ')}`);
  }
  out.push(
    '',
    'FLAGS',
    '  --flag value and --flag=value are both accepted. Global flags work before or after any subcommand.',
    '  An unknown flag, an unknown value or a missing argument stops the command before any request is sent.',
    '  Put -- before a value that starts with a dash, so that it is read as a value.',
    '',
    'OUTPUT',
    '  Arrays are capped at --max-bytes (default 25000; 0 for no limit). When results are left out, stderr gets',
    '  {"warning":"result_truncated",...} and the exit code stays 0. One result too large to print fails with',
    '  result_too_large. No result at all prints [] with a {"warning":"empty_result"} hint on stderr.',
    ''
  );
  return out.join('\n');
}
