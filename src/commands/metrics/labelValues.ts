import { defineCommand } from 'citty';
import { configFromArgs, parseTimeToUnixSeconds } from '../../config.js';
import { resolveDatasourceUid } from '../../discovery.js';
import { flattenVmLabels } from '../../format.js';
import { grafanaRequest } from '../../http.js';
import { fitResult, writeJson } from '../../output.js';
import type { VmLabelsResponse } from '../../types.js';

export default defineCommand({
  meta: {
    name: 'label-values',
    description: 'List the values of a label (__name__ gives the metric names)'
  },
  args: {
    label: {
      type: 'positional',
      required: true,
      description: 'Label name; metrics labels lists them. __name__ selects metric names.'
    },
    start: {
      type: 'string',
      default: '1h',
      description: 'Start of the span; relative means "ago"'
    },
    end: { type: 'string', default: 'now', description: 'End of the span' }
  },
  async run({ args }) {
    const cfg = configFromArgs(args);
    const start = parseTimeToUnixSeconds(args.start);
    const end = parseTimeToUnixSeconds(args.end);
    const raw = await grafanaRequest<VmLabelsResponse>(cfg, {
      proxyUid: await resolveDatasourceUid(cfg, 'metrics'),
      datasourcePath: `api/v1/label/${encodeURIComponent(args.label)}/values`,
      query: { start, end }
    });
    writeJson(
      fitResult(flattenVmLabels(raw), {
        maxBytes: args.maxBytes,
        hint: 'Raise --max-bytes to see all of them.',
        empty: `No values of "${args.label}" in this span. Widen --start if the metrics reported earlier. Label names: signalctl metrics labels.`
      })
    );
  }
});
