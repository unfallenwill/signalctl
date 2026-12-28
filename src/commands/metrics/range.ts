import { defineCommand } from 'citty';
import {
  configFromArgs,
  parseDurationSeconds,
  parseTimeToUnixSeconds,
  positiveInteger
} from '../../config.js';
import { resolveDatasourceUid } from '../../discovery.js';
import { SignalctlError } from '../../errors.js';
import { flattenVmRange, rangeStats, topBy } from '../../format.js';
import { grafanaRequest } from '../../http.js';
import { fitResult, isColorEnabled, writeJson, writeTable } from '../../output.js';
import type { VmQueryResponse } from '../../types.js';

const HINT =
  'Raise --step for fewer points, use --stats, aggregate in PromQL, or raise --max-bytes.';
const EMPTY =
  'No series returned in this span. Widen --start if the series may have stopped reporting. Metric names: signalctl metrics label-values __name__.';

export default defineCommand({
  meta: {
    name: 'range',
    description:
      'Range PromQL query: each series over a time span, as points or as statistics with --stats'
  },
  args: {
    promql: { type: 'positional', required: true, description: 'PromQL expression' },
    start: {
      type: 'string',
      default: '1h',
      valueHint: '1h|now|ISO|unix',
      description: 'Start of the span; relative means "ago"'
    },
    end: {
      type: 'string',
      default: 'now',
      valueHint: '1h|now|ISO|unix',
      description: 'End of the span'
    },
    step: {
      type: 'string',
      default: '30s',
      valueHint: '30s|5m|1h',
      description: 'Distance between points'
    },
    stats: {
      type: 'boolean',
      default: false,
      description: 'One row per series (points, min, max, avg, last) instead of its points'
    },
    top: {
      type: 'string',
      valueHint: 'N',
      description: 'With --stats: only the N series with the highest maximum, highest first'
    },
    format: {
      type: 'enum',
      options: ['json', 'table'],
      default: 'json',
      description: 'Output format'
    }
  },
  async run({ args }) {
    const top = positiveInteger('--top', args.top);
    if (top !== undefined && !args.stats) {
      throw new SignalctlError(
        'validation_error',
        '--top ranks series by one number, so it needs --stats; to rank on the server, use topk() in PromQL'
      );
    }
    const cfg = configFromArgs(args);
    const start = parseTimeToUnixSeconds(args.start);
    const end = parseTimeToUnixSeconds(args.end);
    const step = parseDurationSeconds(args.step);
    const raw = await grafanaRequest<VmQueryResponse>(cfg, {
      proxyUid: await resolveDatasourceUid(cfg, 'metrics'),
      datasourcePath: 'api/v1/query_range',
      query: { query: args.promql, start, end, step }
    });
    const withinBudget = <T extends readonly unknown[]>(rows: T) =>
      fitResult(rows, { maxBytes: args.maxBytes, hint: HINT, empty: EMPTY });
    const color = isColorEnabled(args.noColor === true);
    const series = flattenVmRange(raw);
    if (args.stats) {
      const stats = rangeStats(series);
      const shown = withinBudget(top === undefined ? stats : topBy(stats, (row) => row.max, top));
      if (args.format === 'table') {
        writeTable(
          ['METRIC', 'POINTS', 'MIN', 'MAX', 'AVG', 'LAST'],
          shown.map((row) => [
            JSON.stringify(row.metric),
            String(row.points),
            String(row.min),
            String(row.max),
            String(row.avg),
            String(row.last)
          ]),
          color
        );
      } else {
        writeJson(shown);
      }
      return;
    }
    const shown = withinBudget(series);
    if (args.format === 'table') {
      writeTable(
        ['METRIC', 'POINTS'],
        shown.map((row) => [JSON.stringify(row.metric), String(row.values.length)]),
        color
      );
    } else {
      writeJson(shown);
    }
  }
});
