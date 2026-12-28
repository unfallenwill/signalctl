import { defineCommand } from 'citty';
import { configFromArgs, parseTimeToUnixSeconds, positiveInteger } from '../../config.js';
import { resolveDatasourceUid } from '../../discovery.js';
import { flattenVmVector, topBy } from '../../format.js';
import { grafanaRequest } from '../../http.js';
import { fitResult, isColorEnabled, writeJson, writeNdjson, writeTable } from '../../output.js';
import type { VmQueryResponse } from '../../types.js';

const HINT =
  'Aggregate in PromQL (for example sum by (job)), select fewer series, or raise --max-bytes.';
const EMPTY =
  'No series matched. A series that stopped reporting returns nothing at an instant: move --time back, or use metrics range. Metric names: signalctl metrics label-values __name__. Label names: signalctl metrics labels.';

export default defineCommand({
  meta: {
    name: 'query',
    description: 'Instant PromQL query: the value of each matching series at one moment'
  },
  args: {
    promql: { type: 'positional', required: true, description: 'PromQL expression' },
    time: {
      type: 'string',
      default: 'now',
      valueHint: 'now|5m|ISO|unix',
      description: 'Moment to evaluate'
    },
    top: {
      type: 'string',
      valueHint: 'N',
      description: 'Only the N series with the highest value, highest first'
    },
    format: {
      type: 'enum',
      options: ['json', 'ndjson', 'table'],
      default: 'json',
      description: 'Output format'
    }
  },
  async run({ args }) {
    const cfg = configFromArgs(args);
    const top = positiveInteger('--top', args.top);
    const t = parseTimeToUnixSeconds(args.time);
    const raw = await grafanaRequest<VmQueryResponse>(cfg, {
      proxyUid: await resolveDatasourceUid(cfg, 'metrics'),
      datasourcePath: 'api/v1/query',
      query: { query: args.promql, time: t }
    });
    const vector = flattenVmVector(raw);
    const shown = fitResult(
      top === undefined ? vector : topBy(vector, (row) => Number(row.value[1]), top),
      {
        maxBytes: args.maxBytes,
        hint: HINT,
        empty: EMPTY
      }
    );
    if (args.format === 'ndjson') {
      writeNdjson(shown);
    } else if (args.format === 'table') {
      writeTable(
        ['METRIC', 'TIMESTAMP', 'VALUE'],
        shown.map((r) => [JSON.stringify(r.metric), String(r.value[0]), r.value[1]]),
        isColorEnabled(args.noColor === true)
      );
    } else {
      writeJson(shown);
    }
  }
});
