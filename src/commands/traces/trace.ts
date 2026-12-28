import { defineCommand } from 'citty';
import { configFromArgs } from '../../config.js';
import { resolveDatasourceUid } from '../../discovery.js';
import { SignalctlError } from '../../errors.js';
import { compactTrace, failedPath, flattenJaegerTraces } from '../../format.js';
import { grafanaRequest } from '../../http.js';
import { fitResult, writeJson } from '../../output.js';
import type { CompactTrace, JaegerTrace, JaegerTracesResponse } from '../../types.js';

export default defineCommand({
  meta: {
    name: 'trace',
    description:
      'One trace by ID: every span as a compact list, only the path to the failure with --errors, or the full Jaeger JSON with --raw'
  },
  args: {
    traceID: {
      type: 'positional',
      required: true,
      description: 'Trace ID; traces get prints the traceID of each trace it finds'
    },
    errors: {
      type: 'boolean',
      default: false,
      description:
        'Only the failed spans and the spans that led to them; healthy siblings are left out'
    },
    raw: {
      type: 'boolean',
      default: false,
      description:
        'Full Jaeger JSON, with span IDs, tags and processes, instead of the compact list'
    }
  },
  async run({ args }) {
    if (args.raw && args.errors === true) {
      throw new SignalctlError(
        'validation_error',
        '--raw and --errors cannot be combined: --raw prints the whole trace'
      );
    }
    const cfg = configFromArgs(args);
    const raw = await grafanaRequest<JaegerTracesResponse>(cfg, {
      proxyUid: await resolveDatasourceUid(cfg, 'traces'),
      datasourcePath: `api/traces/${encodeURIComponent(args.traceID)}`
    });
    const traces = raw.data ?? [];
    const onlyFailures = args.errors === true;
    let listed: Array<CompactTrace | JaegerTrace>;
    if (args.raw) {
      listed = flattenJaegerTraces(traces);
    } else if (onlyFailures) {
      listed = traces.map(failedPath).filter((trace) => trace.spans_shown > 0);
    } else {
      listed = traces.map((trace) => compactTrace(trace));
    }
    const shown = fitResult(listed, {
      maxBytes: args.maxBytes,
      hint: 'Drop --raw for the compact span list, use --errors for the path to the failure, or raise --max-bytes.',
      empty:
        traces.length === 0
          ? `No trace has the ID "${args.traceID}". traces get prints the traceID of each trace it finds.`
          : `No span of this trace failed, so --errors leaves nothing: drop --errors to see its ${(traces[0]?.spans ?? []).length} spans.`
    });
    writeJson(shown);
  }
});
