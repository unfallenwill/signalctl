import { defineCommand } from 'citty';
import { configFromArgs, parseTimeToUnixSeconds } from '../../config.js';
import { resolveDatasourceUid } from '../../discovery.js';
import { vlValueHits } from '../../format.js';
import { grafanaRequest } from '../../http.js';
import { fitResult, writeJson } from '../../output.js';

export default defineCommand({
  meta: {
    name: 'label-values',
    description:
      'List the values a log field has, most frequent first, with how many records carry each'
  },
  args: {
    label: {
      type: 'positional',
      required: true,
      description: 'Field name; logs labels lists them'
    },
    query: {
      type: 'string',
      valueHint: 'logsql',
      description: 'Only count the records this matches; default: every record'
    },
    limit: {
      type: 'string',
      default: '1000',
      valueHint: 'N',
      description: 'Max values to return; when the cap is reached, hits comes back as 0'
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
      datasourcePath: 'select/logsql/field_values',
      query: {
        field: args.label,
        query: args.query || '*',
        limit: Number(args.limit),
        start,
        end
      }
    });
    writeJson(
      fitResult(vlValueHits(raw, 'logs label-values'), {
        maxBytes: args.maxBytes,
        hint: 'Raise --max-bytes to see all of them.',
        empty: `No values of "${args.label}" in this span. Widen --start if the logs may be older, loosen --query. Field names: signalctl logs labels.`
      })
    );
  }
});
