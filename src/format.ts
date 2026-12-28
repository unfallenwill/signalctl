import { SignalctlError } from './errors.js';
import type {
  CompactSpan,
  CompactTrace,
  FlatLogRecord,
  FlatMetric,
  FlatRangeSeries,
  JaegerServicesResponse,
  JaegerSpan,
  JaegerTrace,
  RangeStat,
  TraceFilter,
  TraceStat,
  TraceSummary,
  VmLabelsResponse,
  VmQueryResponse,
  VmSeriesResponse
} from './types.js';

/** `errorType` values that mean the query itself is wrong, not the server. */
const QUERY_FAULTS = ['bad_data', 'invalid_arguments', '422'];

/** An HTTP 200 whose body says the query failed. The body stays whole in `detail`. */
function vmError(raw: { error?: string; errorType?: string }, what: string): SignalctlError {
  const queryFault = QUERY_FAULTS.includes(raw.errorType ?? '');
  return new SignalctlError(
    queryFault ? 'validation_error' : 'server_error',
    `${what} failed (${raw.errorType ?? 'error'}): ${raw.error ?? 'the datasource gave no reason'}`,
    raw
  );
}

export function flattenVmVector(raw: VmQueryResponse): FlatMetric[] {
  if (raw.status !== 'success') {
    throw vmError(raw, 'metrics query');
  }
  if (raw.data.resultType !== 'vector' && raw.data.resultType !== 'scalar') {
    throw new SignalctlError(
      'parse_error',
      `unexpected resultType ${raw.data.resultType} for instant query`,
      raw.data
    );
  }
  const out: FlatMetric[] = [];
  for (const r of raw.data.result) {
    if (r.value) out.push({ metric: r.metric, value: r.value });
  }
  return out;
}

export function flattenVmRange(raw: VmQueryResponse): FlatRangeSeries[] {
  if (raw.status !== 'success') {
    throw vmError(raw, 'metrics range query');
  }
  if (raw.data.resultType !== 'matrix') {
    throw new SignalctlError(
      'parse_error',
      `unexpected resultType ${raw.data.resultType} for range query`,
      raw.data
    );
  }
  return raw.data.result.map((r) => ({ metric: r.metric, values: r.values ?? [] }));
}

export function flattenVmLabels(raw: VmLabelsResponse): string[] {
  if (raw.status !== 'success') {
    throw vmError(raw, 'metrics labels');
  }
  if (!Array.isArray(raw.data)) {
    throw new SignalctlError(
      'parse_error',
      'unexpected metrics labels response: expected an array',
      raw
    );
  }
  return raw.data;
}

export function flattenVmSeries(raw: VmSeriesResponse): Array<Record<string, string>> {
  if (raw.status !== 'success') {
    throw vmError(raw, 'metrics series');
  }
  if (!Array.isArray(raw.data)) {
    throw new SignalctlError(
      'parse_error',
      'unexpected metrics series response: expected an array',
      raw
    );
  }
  return raw.data;
}

export function flattenVlStream(ndjson: string): FlatLogRecord[] {
  const out: FlatLogRecord[] = [];
  for (const line of ndjson.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t) as FlatLogRecord;
      if (obj && typeof obj === 'object') out.push(obj);
    } catch {
      // tolerate broken lines
    }
  }
  return out;
}

export function flattenJaegerServices(raw: JaegerServicesResponse): string[] {
  if (!Array.isArray(raw?.data)) {
    throw new SignalctlError('parse_error', 'unexpected jaeger services response', raw);
  }
  return raw.data;
}

function isRoot(span: JaegerSpan): boolean {
  return !span.references || span.references.length === 0;
}

function startTimeIso(span: JaegerSpan): string {
  // jaeger startTime is microseconds since epoch
  return new Date(Math.floor(span.startTime / 1000)).toISOString();
}

// OTel StatusCode spec: UNSET=0, OK=1, ERROR=2
function findErrorStatus(span: JaegerSpan): 'ok' | 'error' | 'unset' {
  for (const t of span.tags ?? []) {
    if (t.key === 'otel.status_code' || t.key === 'status.code') {
      const v = String(t.value).toLowerCase();
      if (v === '2' || v === 'error') return 'error';
      if (v === '1' || v === 'ok') return 'ok';
      if (v === '0' || v === 'unset') return 'unset';
    }
    // VictoriaTraces reports the outcome as a string tag error="true" | "false"; other backends
    // as a boolean. Any other value says nothing.
    if (t.key === 'error') {
      const v = String(t.value).toLowerCase();
      if (v === 'true') return 'error';
      if (v === 'false') return 'ok';
    }
    if (t.key === 'status' && typeof t.value === 'boolean') {
      return t.value ? 'ok' : 'error';
    }
  }
  return 'unset';
}

export function summarizeJaegerTraces(traces: JaegerTrace[]): TraceSummary[] {
  return traces.map((trace) => {
    const spans = trace.spans ?? [];
    const errorCount = spans.filter((s) => findErrorStatus(s) === 'error').length;
    const rootSpans = spans.filter(isRoot);
    const root = rootSpans[0] ?? null;
    const process = root ? trace.processes?.[root.processID] : undefined;
    return {
      traceID: trace.traceID,
      rootSpan: root
        ? {
            service: process?.serviceName ?? 'unknown',
            operation: root.operationName,
            duration_us: root.duration,
            startTime: startTimeIso(root),
            status: findErrorStatus(root)
          }
        : null,
      spanCount: spans.length,
      errorCount
    };
  });
}

export function flattenJaegerTraces(traces: JaegerTrace[]): JaegerTrace[] {
  return traces;
}

/** Tags that hold the reason a span failed, in the order worth reporting. */
const ERROR_TEXT = [
  'error.message',
  'exception.message',
  'otel.status_description',
  'status.description',
  'error.msg',
  'error.reason'
];

function errorText(span: JaegerSpan): string | undefined {
  for (const key of ERROR_TEXT) {
    const value = span.tags?.find((tag) => tag.key === key)?.value;
    if (typeof value === 'string' && value.trim() !== '') return value.slice(0, 200);
  }
  return undefined;
}

/**
 * A trace as an agent reads it: one line per span in start order, indented by depth.
 * Span IDs and every other tag are left out; `--raw` has them.
 */
/** For each span, the span it hangs under: the first reference to a span of this trace. */
function parentIds(spans: JaegerSpan[]): Map<string, string> {
  const known = new Set(spans.map((span) => span.spanID));
  const parentOf = new Map<string, string>();
  for (const span of spans) {
    const parent = (span.references ?? []).find(
      (ref) => ref.spanID !== span.spanID && known.has(ref.spanID)
    );
    if (parent) parentOf.set(span.spanID, parent.spanID);
  }
  return parentOf;
}

/**
 * A trace as an agent reads it: one line per span in start order, indented by depth.
 * Span IDs and every other tag are left out; `--raw` has them. `pick` says which spans are
 * listed; spanCount and errorCount always count the whole trace, spans_shown what is listed.
 */
export function compactTrace(
  trace: JaegerTrace,
  pick: (span: JaegerSpan) => boolean = () => true
): CompactTrace {
  const spans = [...(trace.spans ?? [])].sort((a, b) => a.startTime - b.startTime);
  // A reference to a span the backend did not return, or a loop in broken data, leaves the span
  // at the depth reached so far.
  const parentOf = parentIds(spans);
  const depthOf = (span: JaegerSpan): number => {
    let depth = 0;
    const walked = new Set<string>([span.spanID]);
    let current: string | undefined = span.spanID;
    while (current !== undefined) {
      current = parentOf.get(current);
      if (current === undefined || walked.has(current)) break;
      walked.add(current);
      depth += 1;
    }
    return depth;
  };

  const first = spans[0];
  const start = first?.startTime ?? 0;
  const rows = spans.filter(pick).map((span): CompactSpan => {
    const status = findErrorStatus(span);
    const row: CompactSpan = {
      depth: depthOf(span),
      service: trace.processes?.[span.processID]?.serviceName ?? 'unknown',
      operation: span.operationName,
      offset_us: span.startTime - start,
      duration_us: span.duration,
      status
    };
    const text = status === 'error' ? errorText(span) : undefined;
    if (text !== undefined) row.error = text;
    return row;
  });
  const end = spans.reduce(
    (latest, span) => Math.max(latest, span.startTime + span.duration),
    start
  );
  return {
    traceID: trace.traceID,
    startTime: first === undefined ? null : startTimeIso(first),
    duration_us: end - start,
    spanCount: spans.length,
    errorCount: spans.filter((span) => findErrorStatus(span) === 'error').length,
    spans: rows,
    spans_shown: rows.length
  };
}

/**
 * The part of a trace that explains a failure: every failed span and the spans that led to it,
 * from the root down. Healthy siblings are left out.
 */
export function failedPath(trace: JaegerTrace): CompactTrace {
  const spans = [...(trace.spans ?? [])].sort((a, b) => a.startTime - b.startTime);
  const parentOf = parentIds(spans);
  const byId = new Map(spans.map((span) => [span.spanID, span]));
  const keep = new Set<string>();
  for (const span of spans) {
    if (findErrorStatus(span) !== 'error') continue;
    const walked = new Set<string>();
    for (
      let current: JaegerSpan | undefined = span;
      current !== undefined && !walked.has(current.spanID);
      current = byId.get(parentOf.get(current.spanID) ?? '')
    ) {
      walked.add(current.spanID);
      keep.add(current.spanID);
    }
  }
  return compactTrace(trace, (span) => keep.has(span.spanID));
}

/** Nearest-rank percentile of an already sorted list; 0 for an empty one. */
function percentile(sorted: number[], fraction: number): number {
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] ?? 0;
}

const roundRate = (part: number, whole: number): number => Math.round((part / whole) * 1000) / 1000;

/**
 * The spans of one service in the fetched traces, grouped by operation: how often each operation
 * ran, how often it failed and how long it took. Spans of other services in the same traces are
 * left out, so the rows describe the service that was asked about, not whoever called it.
 */
export function traceStats(traces: JaegerTrace[], service: string): TraceStat[] {
  interface Mark {
    start: number;
    duration: number;
    traceID: string;
  }
  interface Group {
    spans: number;
    traces: Set<string>;
    errors: number;
    durations: number[];
    slowest?: Mark;
    latestError?: Mark;
  }
  const groups = new Map<string, Group>();
  for (const trace of traces) {
    for (const span of trace.spans ?? []) {
      if ((trace.processes?.[span.processID]?.serviceName ?? 'unknown') !== service) continue;
      const group: Group = groups.get(span.operationName) ?? {
        spans: 0,
        traces: new Set(),
        errors: 0,
        durations: []
      };
      const mark: Mark = { start: span.startTime, duration: span.duration, traceID: trace.traceID };
      group.spans += 1;
      group.traces.add(trace.traceID);
      group.durations.push(span.duration);
      if (group.slowest === undefined || mark.duration > group.slowest.duration)
        group.slowest = mark;
      if (findErrorStatus(span) === 'error') {
        group.errors += 1;
        if (group.latestError === undefined || mark.start >= group.latestError.start) {
          group.latestError = mark;
        }
      }
      groups.set(span.operationName, group);
    }
  }
  return [...groups.entries()]
    .map(([operation, group]): TraceStat => {
      const durations = [...group.durations].sort((a, b) => a - b);
      return {
        operation,
        spans: group.spans,
        traces: group.traces.size,
        error_spans: group.errors,
        error_rate: roundRate(group.errors, group.spans),
        p50_us: percentile(durations, 0.5),
        p95_us: percentile(durations, 0.95),
        max_us: durations.at(-1) ?? 0,
        slowest_trace: group.slowest?.traceID ?? '',
        latest_error_trace: group.latestError?.traceID ?? null
      };
    })
    .sort((a, b) => b.spans - a.spans || a.operation.localeCompare(b.operation));
}

const rootSpanOf = (trace: JaegerTrace): JaegerSpan | undefined => (trace.spans ?? []).find(isRoot);

/**
 * The traces worth opening, picked by the tool instead of by reading every summary: the ones with
 * a failed span, the ones that took long, or both. It picks from the traces it is given, so what
 * was fetched is the sample.
 */
export function selectTraces(traces: JaegerTrace[], filter: TraceFilter): JaegerTrace[] {
  return traces.filter((trace) => {
    const root = rootSpanOf(trace);
    if (filter.errors && !(trace.spans ?? []).some((span) => findErrorStatus(span) === 'error')) {
      return false;
    }
    if (
      filter.minDurationUs !== undefined &&
      (root === undefined || root.duration < filter.minDurationUs)
    ) {
      return false;
    }
    return true;
  });
}

/** Each series as count, min, max, avg and last of its numeric samples. */
export function rangeStats(series: FlatRangeSeries[]): RangeStat[] {
  return series.map((serie): RangeStat => {
    const values: number[] = [];
    for (const [, sample] of serie.values ?? []) {
      const value = Number(sample);
      if (Number.isFinite(value)) values.push(value);
    }
    const first = values[0];
    const none = first === undefined;
    const sum = values.reduce((total, value) => total + value, 0);
    const average = none ? null : Number((sum / values.length).toPrecision(6));
    return {
      metric: serie.metric,
      points: values.length,
      min: none ? null : values.reduce((low, value) => Math.min(low, value), first),
      max: none ? null : values.reduce((high, value) => Math.max(high, value), first),
      avg: average,
      last: values.at(-1) ?? null
    };
  });
}

/** `--fields`: a comma-separated list of field names, deduplicated. */
export function parseFields(value: unknown): string[] {
  const text = String(value ?? '').trim();
  if (!text) {
    throw new SignalctlError(
      'validation_error',
      '--fields needs a comma-separated list of field names, e.g. --fields _time,severity,_msg'
    );
  }
  return [
    ...new Set(
      text
        .split(',')
        .map((field) => field.trim())
        .filter(Boolean)
    )
  ];
}

/** Each record reduced to the requested fields it actually has. */
export function pickFields(
  records: FlatLogRecord[],
  fields: string[]
): Array<Record<string, unknown>> {
  return records.map((record) =>
    Object.fromEntries(
      fields.filter((field) => Object.hasOwn(record, field)).map((field) => [field, record[field]])
    )
  );
}

/** Requested fields that no record has. */
export function absentFields(records: FlatLogRecord[], fields: string[]): string[] {
  return fields.filter(
    (field) => records.length > 0 && !records.some((record) => Object.hasOwn(record, field))
  );
}

/** The field names seen on these records, for a message that says what does exist. */
export function presentFields(records: FlatLogRecord[], limit = 40): string[] {
  const names = new Set<string>();
  for (const record of records) for (const key of Object.keys(record)) names.add(key);
  return [...names].sort().slice(0, limit);
}

/** `{values: [{value, hits}]}`: the shape in which VictoriaLogs answers field_names and field_values. */
export function vlValueHits(raw: unknown, what: string): Array<{ value: string; hits: number }> {
  const values = (raw as { values?: unknown } | null)?.values;
  if (!Array.isArray(values)) {
    throw new SignalctlError(
      'parse_error',
      `unexpected ${what} response: expected an object with a "values" array`,
      raw
    );
  }
  return values.map((entry: unknown) => {
    const value = (entry as { value?: unknown } | null)?.value;
    const hits = (entry as { hits?: unknown } | null)?.hits;
    if (typeof value !== 'string' || typeof hits !== 'number') {
      throw new SignalctlError(
        'parse_error',
        `unexpected ${what} response: expected {value, hits} entries`,
        raw
      );
    }
    return { value, hits };
  });
}

/** Whether a LogsQL expression already has a pipe of its own. A pipe inside quotes is not one. */
export function hasPipe(query: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < query.length; i++) {
    const char = query[i];
    if (quote !== null) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if (char === '|') {
      return true;
    }
  }
  return false;
}

const sameRecord = (a: FlatLogRecord, b: FlatLogRecord): boolean =>
  a._time === b._time && (a._stream_id ?? '') === (b._stream_id ?? '');

/** The record VictoriaLogs prints after a group of context records. */
export const isContextSeparator = (record: FlatLogRecord): boolean =>
  typeof record._msg === 'string' && record._msg.trim() === '---';

/**
 * What `| stream_context` returned for one match, as the reader wants it: the records in time
 * order, without the separator, the match itself marked with `_match: true`. A record is the
 * match when stream and time are the same. `keep` says what of a record to print.
 */
export function contextChunk(
  match: FlatLogRecord,
  records: FlatLogRecord[],
  keep: (record: FlatLogRecord) => Record<string, unknown> = (record) => record
): Array<Record<string, unknown>> {
  const around = records.filter((record) => !isContextSeparator(record));
  if (!around.some((record) => sameRecord(record, match))) around.push(match);
  const byTime = (a: FlatLogRecord, b: FlatLogRecord) =>
    String(a._time ?? '').localeCompare(String(b._time ?? ''));
  return around.sort(byTime).map((record) => ({
    ...keep(record),
    ...(sameRecord(record, match) ? { _match: true } : {})
  }));
}

/**
 * The `count` rows with the highest value, highest first. A row without a finite number ranks
 * last and keeps its place among those.
 */
export function topBy<T>(
  rows: T[],
  valueOfRow: (row: T) => number | null | undefined,
  count: number
): T[] {
  const ranked = rows.map((row, index) => {
    const value = valueOfRow(row);
    return {
      row,
      index,
      value: typeof value === 'number' && Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY
    };
  });
  return ranked
    .sort((a, b) => b.value - a.value || a.index - b.index)
    .slice(0, count)
    .map((entry) => entry.row);
}
