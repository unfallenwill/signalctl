import { defineCommand } from 'citty';
import { configFromArgs, parseDurationMicros, parseDurationSeconds } from '../../config.js';
import { resolveDatasourceUid } from '../../discovery.js';
import { SignalctlError } from '../../errors.js';
import {
  flattenJaegerTraces,
  selectTraces,
  summarizeJaegerTraces,
  traceStats
} from '../../format.js';
import { grafanaRequest } from '../../http.js';
import { fitResult, writeJson } from '../../output.js';
import type { JaegerTracesResponse, TraceFilter } from '../../types.js';

const HINT =
  'Lower --limit, drop --raw (a summary is far smaller than a whole trace), or raise --max-bytes.';

const DEFAULT_LOOKBACK = '1h';

export default defineCommand({
  meta: {
    name: 'get',
    description:
      'Traces of one service: the ones that failed or were slow (--errors, --min-duration), statistics per operation with --stats, or the full Jaeger JSON with --raw'
  },
  args: {
    service: {
      type: 'positional',
      required: true,
      description: 'Service name; traces services lists them'
    },
    lookback: {
      type: 'string',
      default: DEFAULT_LOOKBACK,
      valueHint: '1h|24h',
      description: 'How far back to search'
    },
    limit: {
      type: 'string',
      default: '20',
      valueHint: 'N',
      description: 'Max traces to fetch. Filters pick from these: raise it for a wider sample'
    },
    errors: {
      type: 'boolean',
      default: false,
      description: 'Only traces with a failed span'
    },
    'min-duration': {
      type: 'string',
      valueHint: '500ms|2s',
      description: 'Only traces whose root span lasted at least this long'
    },
    raw: {
      type: 'boolean',
      default: false,
      description: 'Full Jaeger JSON for each trace instead of a summary'
    },
    stats: {
      type: 'boolean',
      default: false,
      description:
        'One row per operation of the service: spans, traces, error_rate, p50_us, p95_us, max_us, and a traceID to open'
    }
  },
  async run({ args }) {
    if (args.raw && args.stats) {
      throw new SignalctlError(
        'validation_error',
        '--raw and --stats cannot be combined: --raw prints whole traces, --stats prints aggregates of them'
      );
    }
    const minDuration =
      args.minDuration === undefined
        ? undefined
        : parseDurationMicros(String(args.minDuration), '--min-duration');
    const errors = args.errors === true;
    const lookback = args.lookback === undefined ? DEFAULT_LOOKBACK : String(args.lookback);
    // Checked before any request: a window that is not a positive duration would otherwise reach
    // the backend as a silently wrong range.
    const lookbackSeconds = lookbackToSeconds(lookback);
    // One reading of the clock for both ends, so the window is exactly --lookback long.
    const nowMicros = Date.now() * 1000;
    const cfg = configFromArgs(args);
    const raw = await grafanaRequest<JaegerTracesResponse>(cfg, {
      proxyUid: await resolveDatasourceUid(cfg, 'traces'),
      datasourcePath: 'api/traces',
      query: {
        service: args.service,
        // VictoriaTraces reads the window from start/end (Unix microseconds) and ignores lookback,
        // so lookback alone searched its default range. lookback stays for backends that only know
        // it; both describe the same window.
        lookback,
        start: nowMicros - lookbackSeconds * 1_000_000,
        end: nowMicros,
        limit: Number(args.limit),
        // The backend filters before it counts, so --limit is a sample of matching traces rather
        // than of all traces: rare failures and rare slow traces still show up.
        ...(errors ? { tags: '{"error":"true"}' } : {}),
        ...(minDuration === undefined ? {} : { minDuration: String(args.minDuration).trim() })
      }
    });
    const fetched = raw.data ?? [];
    // The tool keeps the last word on what counts as failed or slow.
    const filter: TraceFilter = {};
    if (errors) filter.errors = true;
    if (minDuration !== undefined) filter.minDurationUs = minDuration;
    const picked = selectTraces(fetched, filter);
    const rows = args.stats
      ? traceStats(picked, args.service)
      : args.raw
        ? flattenJaegerTraces(picked)
        : summarizeJaegerTraces(picked);
    const shown = fitResult(rows, {
      maxBytes: args.maxBytes,
      hint: HINT,
      empty: emptyMessage(
        fetched.length,
        args.service,
        lookback,
        filter.errors === true,
        minDuration === undefined ? undefined : String(args.minDuration)
      )
    });
    writeJson(shown);
  }
});

/** How far back to search, in seconds: a whole number of s, m, h or d, and more than none of them. */
function lookbackToSeconds(raw: string): number {
  const value = raw.trim();
  let seconds: number;
  try {
    seconds = parseDurationSeconds(value);
  } catch {
    throw new SignalctlError(
      'validation_error',
      `--lookback needs a duration such as 30m, 1h or 24h, not "${raw}"`
    );
  }
  if (seconds <= 0) {
    throw new SignalctlError(
      'validation_error',
      `--lookback needs a duration longer than zero, not "${raw}"`
    );
  }
  return seconds;
}

/** Why nothing is left to print: nothing was fetched, the filters kept none, or the service has no span here. */
function emptyMessage(
  fetched: number,
  service: string,
  lookback: string,
  errors: boolean,
  minDuration: string | undefined
): string {
  if (fetched === 0) {
    return `No traces of "${service}" in the last ${lookback}. Widen --lookback if they may be older. Service names: signalctl traces services.`;
  }
  const filters = [
    errors ? '--errors' : undefined,
    minDuration === undefined ? undefined : `--min-duration ${minDuration}`
  ]
    .filter((filter) => filter !== undefined)
    .join(' and ');
  if (filters !== '') {
    return `None of the ${fetched} traces fetched passed ${filters}. Raise --limit for a wider sample, or loosen the filter.`;
  }
  return `No span of "${service}" in the ${fetched} traces fetched. Service names: signalctl traces services.`;
}
