import { defineCommand } from 'citty';
import { configFromArgs, parseTimeToUnixSeconds } from '../../config.js';
import { resolveDatasourceUid } from '../../discovery.js';
import { vlValueHits } from '../../format.js';
import { grafanaRequest } from '../../http.js';
import { fitResult, writeJson } from '../../output.js';

export default defineCommand({
  meta: {
    name: 'labels',
    description: 'List the field names logs have in a time span, the most common first'
  },
  args: {
    query: {
      type: 'string',
      valueHint: 'logsql',
      description: 'Only look at the records this matches; default: every record'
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
    const raw = await grafanaRequest<unknown>(cfg, {
      proxyUid: await resolveDatasourceUid(cfg, 'logs'),
      datasourcePath: 'select/logsql/field_names',
      // VictoriaLogs refuses the request without a query.
      query: { query: args.query || '*', start, end }
    });
    writeJson(
      fitResult(
        vlValueHits(raw, 'logs labels').map((entry) => entry.value),
        {
          maxBytes: args.maxBytes,
          hint: 'Raise --max-bytes to see all of them.',
          empty:
            'No log fields in this span. Widen --start if the logs may be older, loosen --query, or confirm the datasource with --logs-uid.'
        }
      )
    );
  }
});
