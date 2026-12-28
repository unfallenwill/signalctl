# signalctl

> Grafana metrics, logs, and traces CLI designed for AI agents and humans.

Query a Grafana instance from the terminal and paste the result straight into a prompt. Every response is structured JSON with a stable schema; errors come back as a uniform envelope on stderr that says what to do next.

- **Three telemetry sources, one CLI** — metrics (PromQL via VictoriaMetrics), logs (LogsQL via VictoriaLogs), traces (Jaeger-compatible via VictoriaTraces)
- **Read any datasource** — `datasources query` runs read-only SQL (`--sql`) on MySQL, PostgreSQL and MSSQL datasources, or passes the native query model (`--body`) to any other
- **Works on any Grafana** — metrics, logs and traces commands find a compatible datasource by type; override with a UID when there are several
- **Look before you query** — `logs labels`, `metrics labels` and `traces get --stats` list what exists, so a guessed name does not pass for silence
- **Small enough for an agent's context** — every result is capped at `--max-bytes` (default 25000) and says so when it is cut; `logs query --fields`, `traces get --stats` and `metrics range --stats` return the gist instead of the rows
- **Strict, parseable error envelope** — every failure exits non-zero and prints `{"error": "<code>", "message": "...", "detail": {...}}` on stderr; no stack traces

## Install

```sh
npm install
npm run build
```

The compiled binary is `dist/index.mjs`. Node.js 18+ is required.

```sh
# Run directly
node dist/index.mjs --help

# Or expose globally
npm link   # now `signalctl` is on $PATH
```

## Quick Start

```sh
export GRAFANA_SERVER=https://grafana.example.com
export GRAFANA_TOKEN=glsa_xxx...

# What services are emitting traces?
signalctl traces services
# ["frontend","backend"]

# Which operation of frontend is failing or slow?
signalctl traces get frontend --stats --limit 200
# [{operation:"GET /api/cart", spans:120, traces:118, error_spans:30, error_rate:0.25, p95_us:840000,
#   slowest_trace:"b7377bef6c97e4bebe2cacefe372376c", latest_error_trace:"975c8ef6b81bd6c87dc2f4518eb63450"}, ...]

# The spans of one of those traces: service, operation, timing, errors
signalctl traces trace 975c8ef6b81bd6c87dc2f4518eb63450

# Log field names differ per Grafana: look them up, then ask for three fields per record
signalctl logs labels
signalctl logs query 'severity:ERROR AND _stream:{service.name="frontend"}' --fields _time,severity,_msg --limit 10

# QPS per endpoint, as one row of numbers per series
signalctl metrics range \
  'sum by (http_method, http_target) (rate(http_server_request_size_bytes_count[5m]))' \
  --start 1h --stats
```

## Configuration

Two environment variables are required.

| Variable | Required | Example |
|---|---|---|
| `GRAFANA_SERVER` | yes | `https://grafana.example.com` |
| `GRAFANA_TOKEN` | yes | `glsa_xxx...` (Grafana service-account token) |

Datasource UIDs are discovered: when no UID is configured, each command lists the datasources and uses the only compatible one (the default one if several match).

| Command family | Datasource types | Override |
|---|---|---|
| `metrics` | `prometheus`, `victoriametrics-metrics-datasource` | `GRAFANA_METRICS_UID` / `--metrics-uid` |
| `logs` | `victoriametrics-logs-datasource` | `GRAFANA_LOGS_UID` / `--logs-uid` |
| `traces` | `jaeger` | `GRAFANA_TRACES_UID` / `--traces-uid` |

When the choice is ambiguous or nothing matches, the command exits 1 and lists the datasources it saw instead of guessing. An explicit UID also saves the list request.

The same flags are accepted as `--server`, `--token`, `--metrics-uid`, `--logs-uid`, `--traces-uid`, `--no-color` on every command. Write them as `--flag value` or `--flag=value`, before or after any subcommand; a flag beats the environment. `.env` files are **not** read — export variables directly in your shell.

An unknown flag, an unknown `--format` value, an unknown command or a missing argument stops the command with `validation_error` before any request is sent. Run `signalctl <command> --help` for usage, examples and the return shape.

## Usage

Every command returns JSON on stdout (one line for NDJSON, an array otherwise) and exits 0 on success. Errors go to stderr as a JSON envelope and exit non-zero. A command that returns nothing prints `[]` and puts a hint on stderr naming the command that lists what exists.

### Metrics

```sh
# Instant PromQL query
signalctl metrics query 'vector(1)' --time now
signalctl metrics query 'up' --time now

# Range query over the last hour
signalctl metrics range 'rate(http_server_request_size_bytes_count[5m])' \
  --start 1h --end now --step 30s

# The same, as one row of numbers per series instead of its points
signalctl metrics range 'up' --start 1h --stats

# Only the 5 series with the highest value
signalctl metrics query 'rate(http_requests_total[5m])' --top 5

# List available metric names (use the `__name__` label)
signalctl metrics label-values __name__

# List all label names in a time range
signalctl metrics labels --start 1h --end now

# List matching series (heavy — narrow the selector)
signalctl metrics series '{http_method="POST",service_name="backend"}' \
  --start 1h --limit 50
```

### Logs

```sh
# The field names this Grafana's logs have, and how many records carry each value of one
signalctl logs labels
signalctl logs label-values severity

# Counts per value of a field among errors only
signalctl logs label-values service.name --query 'severity:ERROR'

# Everything recent (one JSON array; [] when nothing matches)
signalctl logs query '*' --limit 100 --start 1h

# Three fields per record instead of all of them: several times smaller
signalctl logs query '*' --fields _time,severity,_msg --limit 50

# ERROR-level records for one service
signalctl logs query 'severity:ERROR AND _stream:{service.name="frontend"}' --limit 10

# Substring match on the message field
signalctl logs query 'connection' --limit 20

# Counts per value of a field, and the most frequent message patterns: calculated on the server
signalctl logs query '* | stats by (severity) count() as n'
signalctl logs query '* | collapse_nums | top 5 by (_msg)'

# Each of up to 5 matches with up to 3 records before and after it; the match is marked
signalctl logs query 'panic' --around 3 --matches 5

# NDJSON instead of the array: one record per line
signalctl logs query '*' --limit 100 --format ndjson
```

Field names differ between environments. `signalctl logs labels` lists the ones this Grafana has, most common first, and `signalctl logs label-values <field>` each value with the number of records that carry it; `--query` narrows both to matching records. `signalctl logs query --help` has the query syntax.

### Traces

```sh
# List services emitting traces
signalctl traces services

# Per operation of one service: how busy, how error-prone, how slow, and a traceID to open
signalctl traces get frontend --stats --limit 200

# Only the traces with a failed span; only the slow ones. The backend filters, so rare ones show up
signalctl traces get frontend --errors --limit 20
signalctl traces get frontend --min-duration 2s --limit 50

# Recent traces for one service (summary — small payload)
signalctl traces get frontend --lookback 1h --limit 20

# One trace as a compact span list: service, operation, timing, errors
signalctl traces trace 975c8ef6b81bd6c87dc2f4518eb63450

# Why it failed: the failed span and the path to it, healthy siblings left out
signalctl traces trace 975c8ef6b81bd6c87dc2f4518eb63450 --errors

# Every span ID, tag and process (hundreds of KB: the output budget has to go)
signalctl traces trace 975c8ef6b81bd6c87dc2f4518eb63450 --raw --max-bytes 0
```

`traces get` without `--raw` returns a summary per trace, and `traces trace` a compact span list; both are small enough for any prompt. `--errors` and `--min-duration` are sent to the backend, which filters before it counts, so `--limit` is a number of matching traces. A span counts as failed when its `error` tag is true or its `otel.status_code` is `ERROR`. `--raw` returns the full Jaeger JSON, which for a single trace usually exceeds the output budget (see below).

### Datasources

```sh
signalctl datasources list                    # JSON to stdout
signalctl datasources list --format table     # human-readable table

# Read-only SQL against a MySQL, PostgreSQL or MSSQL datasource, by name or UID
signalctl datasources query mysql --sql 'SELECT 1 AS one'

# Find what there is to query: the databases, then the tables and columns
signalctl datasources query mysql --sql 'SHOW DATABASES'
signalctl datasources query mysql --sql "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema = 'my-db'"
signalctl datasources query mysql --sql 'DESCRIBE `my-db`.users'

signalctl datasources query mysql --sql 'SELECT id, name FROM `my-db`.users LIMIT 5'

# Native query model for any other datasource
signalctl datasources query VictoriaMetrics --body '{"expr":"vector(1)","instant":true}'

# Long statements skip shell escaping
signalctl datasources query mysql --sql - < query.sql
```

`--sql` and `--body` are mutually exclusive. `--sql` is refused unless the datasource is of type `mysql`, `postgres` or `mssql`, and the statement must start with `SELECT`, `WITH`, `SHOW`, `DESCRIBE`, `DESC` or `EXPLAIN`; be a single statement; and contain no `INTO`, `FOR UPDATE`, `FOR SHARE` or `LOCK IN SHARE MODE`. `EXPLAIN` may only be followed by `SELECT`. There is no override; a refused statement is never sent. A `rawSql` inside `--body` gets the same check.

A datasource often has no default database. Then `SHOW TABLES` fails with a reason Grafana hides, and tables must be written `db.table`. The way forward that works on MySQL, PostgreSQL and SQL Server alike is `information_schema.tables`, then `information_schema.columns`; MySQL also has `SHOW DATABASES` and `DESCRIBE`. A name with a hyphen must be quoted, as in `` `my-db`.users ``.

Rows are capped by `--limit` (default 100). The cap applies to the rows printed; the SQL runs as written, so bound the query itself with `WHERE` or `LIMIT`. When the cap cuts anything, stderr gets `{"warning":"result_truncated","returned":N,"total":T,"hint":"..."}` and the exit code stays 0.

## Commands

```sh
signalctl version

signalctl metrics query <promql>           [--time now|5m|ISO|unix] [--top N] [--format json|ndjson|table]
signalctl metrics range <promql>           [--start 1h] [--end now] [--step 30s] [--stats] [--top N] [--format json|table]
signalctl metrics series <selector>        [--start 1h] [--end now] [--limit N]
signalctl metrics labels                   [--start 1h] [--end now]
signalctl metrics label-values <label>     [--start 1h] [--end now]

signalctl logs labels                      [--query <logsql>] [--start 1h] [--end now]
signalctl logs label-values <field>        [--query <logsql>] [--limit 1000] [--start 1h] [--end now]
signalctl logs query <logsql>              [--limit N] [--start 1h] [--end now] [--fields a,b,c] [--around N --matches M] [--format json|ndjson]

signalctl traces services
signalctl traces get <service>             [--lookback 1h] [--limit N] [--errors] [--min-duration 500ms] [--stats | --raw]
signalctl traces trace <traceID>           [--errors | --raw]

signalctl datasources list                 [--format json|table]
signalctl datasources query <name-or-uid> --sql '<read-only SQL>'   # exactly one of --sql / --body
signalctl datasources query <name-or-uid> --body '<query model>'    # both take the options on the next line
                                           [--start 1h] [--end now] [--limit N] [--format json|ndjson|table] [--timeout ms]
```

`datasources` also answers to `datasource` and `ds`. Global flags accepted by every subcommand, at any position: `--server`, `--token`, `--metrics-uid`, `--logs-uid`, `--traces-uid`, `--max-bytes`, `--no-color`. `signalctl --version` prints the same object as `signalctl version`.

Every command accepts `--help`; each `--help` page carries an example, its return shape, and what you have to know to use it right. `signalctl --help` maps each question to the command that answers it.

## Output Schemas

All return shapes are stable; treat them as the public API. Durations are microseconds (`*_us`); a span or trace `status` is `ok | error | unset`.

**Metrics (instant)** — `[{metric: Record<string,string>, value: [unix_seconds, string]}, ...]`

**Metrics (range)** — `[{metric, values: [[unix_seconds, string], ...]}, ...]`; with `--stats`: `[{metric, points, min, max, avg, last}, ...]` (numbers; `null` for a series without a numeric sample)

**Metrics (labels / label-values / series)** — `string[]` / `string[]` / `[{label:value, ...}, ...]`

**Logs (labels)** — `string[]`, most common field first

**Logs (label-values)** — `[{value, hits}, ...]`, most frequent first; `hits` is `0` when the field has more distinct values than `--limit` allows

**Logs (default)** — `[{_time, _msg, _stream, _stream_id, <fields>, ...}, ...]`; with `--fields`, only the named fields a record has; with `--around N`, the match carries `"_match":true` and each record carries `_chunk`, the number of the match it belongs to:

```json
[{"_time":"2025-01-01T00:00:00Z","_msg":"...","_stream":"{...}","_stream_id":"...","service.name":"...","severity":"..."}]
```

**Traces (summary)** — `[{traceID, rootSpan, spanCount, errorCount}, ...]`:

```json
[{
  "traceID":"975c8ef6b81bd6c87dc2f4518eb63450",
  "rootSpan":{
    "service":"frontend",
    "operation":"db.transaction.rollback",
    "duration_us":1166,
    "startTime":"2026-09-03T03:38:51.622Z",
    "status":"unset"
  },
  "spanCount":2,
  "errorCount":0
}]
```

`status` is derived from OTel `otel.status_code` (`UNSET=0`, `OK=1`, `ERROR=2`) or the boolean `error` tag. Multi-root traces report their first root span as `rootSpan`.

**Traces (`traces get --stats`)** — one row per operation of the service, most runs first:

```json
[{"operation":"GET /api/cart","spans":120,"traces":118,"error_spans":30,"error_rate":0.25,"p50_us":12000,"p95_us":840000,"max_us":1800000,"slowest_trace":"b7377bef6c97e4bebe2cacefe372376c","latest_error_trace":"975c8ef6b81bd6c87dc2f4518eb63450"}]
```

`spans` is how often the operation ran in the fetched traces and `traces` in how many of them; `error_rate` is the fraction of its spans that failed (0 to 1). Spans of other services in the same traces are not counted, so the rows describe the service asked about, not whoever called it. `slowest_trace` and `latest_error_trace` are the traces to open next with `traces trace`; the second is `null` when the operation did not fail. The figures cover the traces fetched, so `--limit` is the sample size.

**Traces (`traces trace`)** — one trace as a flat waterfall:

```json
[{
  "traceID":"975c8ef6b81bd6c87dc2f4518eb63450",
  "startTime":"2026-09-03T03:38:51.622Z",
  "duration_us":1166,
  "spanCount":2,
  "errorCount":1,
  "spans_shown":2,
  "spans":[
    {"depth":0,"service":"frontend","operation":"GET /cart","offset_us":0,"duration_us":1166,"status":"error"},
    {"depth":1,"service":"cart","operation":"SELECT cart","offset_us":80,"duration_us":900,"status":"error","error":"connection refused"}
  ]
}]
```

`spans` are in start order. `depth` is the nesting under the trace's root: `0` for a root, and for a span whose parent was not returned. `offset_us` counts from the trace start. `error` holds the recorded reason of a failed span. Span IDs and every other tag are in `--raw`. With `--errors`, `spans` holds only the failed spans and the path to each of them; `spanCount` and `errorCount` still count the whole trace and `spans_shown` says how many are listed.

**Traces (`--raw`)** — pass-through Jaeger JSON: `[{traceID, spans:[...], processes:{...}}, ...]`.

**Datasources list** — `[{uid, name, type, isDefault, url}, ...]`: what the other commands need, not every setting.

**Datasources query** — `[{<column>: <value>, ...}, ...]`, zero rows `[]`:
  - a value field that carries labels adds a `labels` object to each of its rows;
  - with several frames in the response, each row carries a `frame` key (the frame's name, or its index);
  - `time` columns are ISO 8601 UTC strings with milliseconds; integers beyond `9007199254740991` are strings with their digits intact; `DECIMAL` values arrive already rounded to a float and `BINARY` values are lossy.

Grafana hides most database errors behind `query failed - please inspect Grafana server log for details`: think of a missing table, a datasource without a default database (write `db.table`), no permission, or `ORDER BY` on a non-aggregated column in a `GROUP BY` query. Duplicate column names fail the query; alias them.

## The output budget

An agent's context is the scarce resource, so every command keeps its output within `--max-bytes` (default 25000; `0` removes the budget), and an agent harness would cut a longer output off in the middle of the JSON without saying so.

| Situation | stdout | stderr | exit |
|---|---|---|---|
| Everything fits | the whole result | nothing | 0 |
| Results left out | the leading ones that fit | `{"warning":"result_truncated","returned":N,"total":T,"budget_bytes":B,"hint":"..."}` | 0 |
| One result too large to print | nothing | `{"error":"result_too_large",...}` with what to do | 1 |
| No result at all | `[]` | `{"warning":"empty_result","hint":"..."}` naming the command that lists what exists | 0 |

The hints say how to get a smaller answer: `logs query --fields _time,severity,_msg`, `metrics range --stats` or a larger `--step`, a lower `--limit`, a narrower time range, or a larger `--max-bytes`. A log field you asked for that no record has is reported as `{"warning":"missing_fields","fields":[...],...}` without failing the command.

## Error Handling

Every failure prints a single JSON object to stderr and exits non-zero. `message` says what to do next; `detail` keeps the cause — for an upstream error the HTTP status, the request path and the response body, for a query the datasource refused the whole response. Stack traces are never emitted.

```jsonc
{"error":"auth_error","message":"GRAFANA_TOKEN is not set (export it or pass --token)"}
{"error":"validation_error","message":"unknown argument --formt for \"signalctl datasources list\"; did you mean --format?. Valid arguments: --server, ... (see --help)","detail":{"argument":"--formt","suggestion":"--format","valid":[...]}}
{"error":"validation_error","message":"grafana rejected the request (HTTP 422, GET /api/datasources/proxy/uid/abc/api/v1/query?query=%28...): error when executing query=\"(\" ...: singleExpr: unexpected token \"\"","detail":{"status":422,"method":"GET","path":"/api/datasources/proxy/uid/abc/api/v1/query?query=%28&time=...","body":{"status":"error","errorType":"422","error":"..."}}}
{"error":"auth_error","message":"grafana rejected the request (HTTP 403, GET /api/datasources): Forbidden. Check the token (GRAFANA_TOKEN / --token); listing and inspecting datasources needs the \"datasources:read\" permission","detail":{...}}
{"error":"not_found","message":"grafana has nothing at GET /api/datasources/proxy/uid/abc/api/v1/query (HTTP 404). No datasource has uid \"abc\": run \"signalctl datasources list\" and select one with --metrics-uid, --logs-uid or --traces-uid.","detail":{...}}
{"error":"result_too_large","message":"One result is 312004 bytes, over the --max-bytes budget of 25000, so nothing was printed. Drop --raw for the compact span list, or raise --max-bytes.","detail":{"bytes":312004,"maxBytes":25000}}
{"error":"timeout","message":"request timed out after 30000ms (GET ...). Narrow the time range (--start / --end), raise --step or lower --limit"}
{"error":"network_error","message":"network error calling GET https://grafana.example.com/api/health: fetch failed"}
{"error":"server_error","message":"grafana upstream error (HTTP 500, GET ...)","detail":{...}}
{"error":"parse_error","message":"failed to parse JSON response from GET ...","detail":{"snippet":"..."}}
{"error":"internal_error","message":"..."}
```

Exit codes are stable: `0` on success, `1` on any error. Successful commands may put a `warning` object on stderr (see the output budget above); it never mixes with stdout.

## Design Decisions

A few choices that shape how this CLI behaves:

- **Server-side filtering by default.** `--start/--end/--limit/--lookback` are pushed into the upstream URL as query parameters. The datasource does the heavy lifting; the CLI never downloads more data than needed.
- **Small answers over complete ones.** The caller is usually an agent with a limited context. Every result is capped at `--max-bytes`, and when that leaves something out the warning says how to get a smaller answer. Traces are summarized or listed compactly unless `--raw` is asked for. `--stats` returns aggregates instead of rows.
- **The tool picks; the reader does not search.** `traces get --errors --min-duration` has the backend select the traces worth opening, a `--stats` row names the trace to open next, `traces trace --errors` shows only the path to the failure, `logs label-values` and `| stats` count without reading records, and `--top` keeps the highest series.
- **List what exists.** Each family has a discovery command (`metrics labels`, `logs labels`, `traces get --stats`), and an empty result comes with a pointer to it: a guessed name would otherwise pass for silence.
- **Single-error envelope on stderr.** No mixed stdout/stderr output, no stack traces. Agents can pipe stdout to JSON parsers without worrying about interleaving.
- **No `.env` file loading.** Forces explicit configuration; sidesteps ambiguity about which env file wins.
- **No write operations.** Logs v1 is read-only; we deliberately do not surface the `/insert/logsql/stream` endpoint even though VictoriaLogs has it. `datasources query` checks every statement before sending it and offers no way around that. The datasource's own database user remains the real boundary: the guard is a safety net against agent mistakes, not a sandbox against a deliberate attacker.
- **No built-in datasource UIDs.** Each command discovers a datasource by type, and refuses to pick when the choice is not obvious.

## Development

```sh
npm run dev          # tsdown --watch
npm run typecheck    # tsc --noEmit
npm run lint         # biome check
npm run lint:fix     # biome check --write
npm run format       # biome format --write
npm test             # vitest run (unit tests plus a layer that drives real command lines)
npm run coverage     # vitest run --coverage
INTEGRATION=1 npm test   # also run the live checks in src/__tests__/e2e.test.ts against the Grafana
                        # named by GRAFANA_SERVER + GRAFANA_TOKEN. Read-only, but real traffic: the datasource
                        # list, label and service names, one log record, and SELECT 1 style statements on a
                        # SQL datasource. Plain `npm test` never loads that file.
```

The toolchain is intentionally minimal: `tsdown` for bundling (TypeScript is not involved in build, only type-checking), `vitest` for tests, `biome` for formatting and lint.

## Limitations & Roadmap

**Out of scope:**
- `traces operations` endpoint — unsupported on VictoriaTraces. `traces get --stats` derives a service's operations from its recent traces instead.
- Write operations — no log or metric inserts. SQL is checked before it is sent and there is no override, but side-effecting functions such as `pg_sleep` or `LOAD_FILE` are not filtered; the datasource's database user is the boundary there.
- Statistics are client-side — `traces get --stats` and `metrics range --stats` describe the rows the command fetched, not everything the backend holds.
- Multi-profile credentials — single Grafana instance per invocation.

## License

MIT