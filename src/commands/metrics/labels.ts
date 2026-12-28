import { defineCommand } from 'citty';
import { configFromArgs, parseTimeToUnixSeconds } from '../../config.js';
import { resolveDatasourceUid } from '../../discovery.js';
import { flattenVmLabels } from '../../format.js';
import { grafanaRequest } from '../../http.js';
import { fitResult, writeJson } from '../../output.js';
import type { VmLabelsResponse } from '../../types.js';

export default defineCommand({
  meta: {
    name: 'labels',
    description: 'List the label names metrics have in a time span'
  },
  args: {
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
      datasourcePath: 'api/v1/labels',
      query: { start, end }
    });
    writeJson(
      fitResult(flattenVmLabels(raw), {
        maxBytes: args.maxBytes,
        hint: 'Raise --max-bytes to see all of them.',
        empty:
          "'No label names in this span. Widen --start if the metrics reported earlier, or confirm the datasource with --metrics-uid.'"
      })
    );
  }
});
