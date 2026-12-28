export interface FlatMetric {
  metric: Record<string, string>;
  value: [number, string];
}

export interface FlatRangeSeries {
  metric: Record<string, string>;
  values: Array<[number, string]>;
}

export interface FlatLogRecord {
  _time: string;
  _msg: string;
  _stream?: string;
  _stream_id?: string;
  [key: string]: unknown;
}

export interface TraceSummary {
  traceID: string;
  rootSpan: {
    service: string;
    operation: string;
    duration_us: number;
    startTime: string;
    status: 'ok' | 'error' | 'unset';
  } | null;
  spanCount: number;
  errorCount: number;
}

export type SpanStatus = 'ok' | 'error' | 'unset';

/** One trace as a flat waterfall: spans in start order, each with its depth under the root. */
export interface CompactTrace {
  traceID: string;
  startTime: string | null;
  duration_us: number;
  spanCount: number;
  errorCount: number;
  spans: CompactSpan[];
  /** How many spans are listed; fewer than spanCount with traces trace --errors. */
  spans_shown: number;
}

export interface CompactSpan {
  depth: number;
  service: string;
  operation: string;
  /** Microseconds after the start of the trace. */
  offset_us: number;
  duration_us: number;
  status: SpanStatus;
  /** The error message when the span failed and the backend recorded one. */
  error?: string;
}

/** The spans of one service in the fetched traces, grouped by operation. */
export interface TraceStat {
  operation: string;
  /** How many times the operation ran in the fetched traces. */
  spans: number;
  /** In how many of those traces. */
  traces: number;
  error_spans: number;
  /** Fraction of the operation's spans that failed, 0 to 1. */
  error_rate: number;
  p50_us: number;
  p95_us: number;
  max_us: number;
  /** The trace holding the operation's slowest span: the one to open next. */
  slowest_trace: string;
  /** The trace holding its most recent failed span; null when none failed. */
  latest_error_trace: string | null;
}

/** What makes a trace worth opening. */
export interface TraceFilter {
  /** Only traces with a failed span. */
  errors?: boolean;
  /** Only traces whose root span lasted at least this many microseconds. */
  minDurationUs?: number;
}

/** A range query series as numbers instead of points. */
export interface RangeStat {
  metric: Record<string, string>;
  points: number;
  min: number | null;
  max: number | null;
  avg: number | null;
  last: number | null;
}

export interface VmQueryResponse {
  status: 'success' | 'error';
  data: {
    resultType: 'vector' | 'matrix' | 'scalar' | 'string';
    result: Array<{
      metric: Record<string, string>;
      value?: [number, string];
      values?: Array<[number, string]>;
    }>;
  };
  errorType?: string;
  error?: string;
}

export interface VmLabelsResponse {
  status: 'success' | 'error';
  data: string[];
  errorType?: string;
  error?: string;
}

export interface VmSeriesResponse {
  status: 'success' | 'error';
  data: Array<Record<string, string>>;
  errorType?: string;
  error?: string;
}

export interface JaegerServicesResponse {
  data: string[];
  total: number;
  limit: number;
  offset: number;
  errors: unknown;
}

export interface JaegerTracesResponse {
  data: JaegerTrace[];
  total: number;
  limit: number;
  offset: number;
}

export interface JaegerTrace {
  traceID: string;
  spans: JaegerSpan[];
  processes: Record<string, { serviceName: string; tags?: Array<{ key: string; value: unknown }> }>;
  warnings?: unknown;
}

export interface JaegerSpan {
  traceID: string;
  spanID: string;
  operationName: string;
  references: Array<{ refType: 'CHILD_OF' | 'FOLLOWS_FROM'; traceID: string; spanID: string }>;
  startTime: number;
  duration: number;
  tags: Array<{ key: string; type?: string; value: unknown }>;
  logs?: Array<{
    timestamp: number;
    fields: Array<{ key: string; type?: string; value: unknown }>;
  }>;
  processID: string;
  warnings?: unknown;
}

export interface DatasourceSummary {
  id: number;
  uid: string;
  name: string;
  type: string;
  url?: string;
  access?: string;
  isDefault?: boolean;
}

export interface GrafanaDatasourcesResponse {
  id: number;
  uid: string;
  name: string;
  type: string;
  url?: string;
  access?: string;
  isDefault?: boolean;
  database?: string;
}
