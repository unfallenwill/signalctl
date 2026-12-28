import { defineCommand } from 'citty';
import { configFromArgs, parseTimeToUnixSeconds } from '../../config.js';
import { resolveDatasourceUid } from '../../discovery.js';
import { flattenVmSeries } from '../../format.js';
import { grafanaRequest } from '../../http.js';
import { fitResult, writeJson } from '../../output.js';
import type { VmSeriesResponse } from '../../types.js';

export default defineCommand({
  meta: {
    name: 'series',
    description: 'List the series a selector matches, as their label sets'
  },
  args: {
    selector: {
      type: 'positional',
      required: true,
      description: 'PromQL series selector, e.g. {job="api"} or up'
    },
    start: {
      type: 'string',
      default: '1h',
      description: 'Start of the span; relative means "ago"'
    },
    end: { type: 'string', default: 'now', description: 'End of the span' },
    limit: { type: 'string', default: '1000', valueHint: 'N', description: 'Max series to return' }
  },
  async run({ args }) {
    const cfg = configFromArgs(args);
    const start = parseTimeToUnixSeconds(args.start);
    const end = parseTimeToUnixSeconds(args.end);
    const raw = await grafanaRequest<VmSeriesResponse>(cfg, {
      proxyUid: await resolveDatasourceUid(cfg, 'metrics'),
      datasourcePath: 'api/v1/series',
      query: {
        'match[]': args.selector,
        start,
        end,
        limit: Number(args.limit)
      }
    });
    writeJson(
      fitResult(flattenVmSeries(raw), {
        maxBytes: args.maxBytes,
        hint: 'Narrow the selector, lower --limit, or raise --max-bytes.',
        empty:
          'No series matched in this span. Widen --start if the series reported earlier. Label names: signalctl metrics labels. Values of a label: signalctl metrics label-values <label>.'
      })
    );
  }
});
