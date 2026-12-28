import { defineCommand } from 'citty';
import type { SignalctlConfig } from '../../config.js';
import { configFromArgs, parseTimeToUnixSeconds, positiveInteger } from '../../config.js';
import { resolveDatasourceUid } from '../../discovery.js';
import { SignalctlError } from '../../errors.js';
import {
  absentFields,
  contextChunk,
  flattenVlStream,
  hasPipe,
  parseFields,
  pickFields,
  presentFields
} from '../../format.js';
import { grafanaRequestText } from '../../http.js';
import { fitGroups, fitResult, writeJson, writeNdjson, writeStderr } from '../../output.js';
import type { FlatLogRecord } from '../../types.js';

/** Matches shown around `--around` when `--matches` is not given, and the most it may be. */
const DEFAULT_MATCHES = 5;
const MAX_MATCHES = 20;
/** Context requests sent at once. */
const AT_A_TIME = 4;

const HINT =
  'Use --fields _time,severity,_msg to keep fewer fields, lower --limit, narrow --start/--end, or raise --max-bytes.';
const EMPTY =
  'No records matched. The default window is the last hour: widen --start if the records may be older. Field names differ between environments: signalctl logs labels lists them, and a query of "*" returns the latest records whatever its shape.';

export default defineCommand({
  meta: {
    name: 'query',
    description: 'LogsQL query against VictoriaLogs'
  },
  args: {
    logsql: {
      type: 'positional',
      required: true,
      description: 'LogsQL expression; logs labels lists the field names to filter on'
    },
    limit: {
      type: 'string',
      default: '100',
      valueHint: 'N',
      description: 'Max log records to print'
    },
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
    fields: {
      type: 'string',
      valueHint: 'a,b,c',
      description: 'Keep only these fields of each record, e.g. --fields _time,severity,_msg'
    },
    around: {
      type: 'string',
      valueHint: 'N',
      description:
        'Up to N records before and after each match, from the same log stream. The match carries _match: true; the records of one match share a _chunk number'
    },
    matches: {
      type: 'string',
      valueHint: 'M',
      description: `With --around: how many matching records to show (default ${DEFAULT_MATCHES}, at most ${MAX_MATCHES})`
    },
    format: {
      type: 'enum',
      options: ['json', 'ndjson'],
      default: 'json',
      description: 'Output format; ndjson prints one record per line'
    }
  },
  async run({ args }) {
    const cfg = configFromArgs(args);
    const fields = args.fields === undefined ? undefined : parseFields(args.fields);
    const around = positiveInteger('--around', args.around);
    const matches = positiveInteger('--matches', args.matches);
    if (around === undefined && matches !== undefined) {
      throw new SignalctlError(
        'validation_error',
        '--matches says how many matches --around shows; it needs --around'
      );
    }
    if (matches !== undefined && matches > MAX_MATCHES) {
      throw new SignalctlError(
        'validation_error',
        `--matches cannot be more than ${MAX_MATCHES}: each match costs a request of its own`
      );
    }
    if (around !== undefined && hasPipe(args.logsql)) {
      throw new SignalctlError(
        'validation_error',
        `--around adds filters and a pipe of its own to the expression, so the expression must be filters only. This one already has a pipe: ${args.logsql}`
      );
    }
    const start = parseTimeToUnixSeconds(args.start);
    const end = parseTimeToUnixSeconds(args.end);
    const logsUid = await resolveDatasourceUid(cfg, 'logs');
    const text = await grafanaRequestText(cfg, {
      proxyUid: logsUid,
      datasourcePath: 'select/logsql/query',
      query: {
        query: args.logsql,
        limit: around === undefined ? Number(args.limit) : (matches ?? DEFAULT_MATCHES),
        start,
        end
      },
      accept: 'application/x-ndjson'
    });
    const records = flattenVlStream(text);
    const keep = fields
      ? (record: FlatLogRecord) => pickFields([record], fields)[0] ?? {}
      : (record: FlatLogRecord) => record;
    if (fields) {
      const absent = absentFields(records, fields);
      if (records.length > 0 && absent.length === fields.length) {
        const present = presentFields(records, 200);
        throw new SignalctlError(
          'validation_error',
          `None of the fields [${fields.join(', ')}] exists on these records. Fields present: ${present.join(', ')}. Field names differ between environments: signalctl logs labels lists the ones here.`,
          { fields, present }
        );
      }
      if (absent.length > 0) {
        writeStderr({
          warning: 'missing_fields',
          fields: absent,
          hint: 'No record has these fields. signalctl logs labels lists the field names of this environment.'
        });
      }
    }

    if (around === undefined) {
      const shown = fitResult(records.map(keep), {
        maxBytes: args.maxBytes,
        hint: HINT,
        empty: EMPTY
      });
      write(shown, args.format);
      return;
    }
    // One request per match. Asked for all matches at once, stream_context merges the context of
    // neighbouring matches into groups that no longer say which record matched, and refuses
    // more than a thousand matches in one stream.
    const chunks: Array<Array<Record<string, unknown>>> = [];
    for (let i = 0; i < records.length; i += AT_A_TIME) {
      const batch = await Promise.all(
        records
          .slice(i, i + AT_A_TIME)
          .map((match, at) =>
            contextAround(
              cfg,
              logsUid,
              { logsql: args.logsql, around, start, end, keep },
              match,
              i + at + 1
            )
          )
      );
      chunks.push(...batch);
    }
    const shown = fitGroups(chunks, {
      maxBytes: args.maxBytes,
      maxItems: Number(args.limit),
      hint: 'Use --fields _time,_msg to keep fewer fields, lower --around or --matches, or raise --limit or --max-bytes.',
      count: (kept, total) => `${kept} of ${total} matches shown`,
      empty: EMPTY
    });
    write(shown.flat(), args.format);
  }
});

/** The records around one match, numbered as the `chunk`-th match. */
async function contextAround(
  cfg: SignalctlConfig,
  logsUid: string,
  scope: {
    logsql: string;
    around: number;
    start: number;
    end: number;
    keep: (record: FlatLogRecord) => Record<string, unknown>;
  },
  match: FlatLogRecord,
  chunk: number
): Promise<Array<Record<string, unknown>>> {
  let records: FlatLogRecord[] = [match];
  if (typeof match._stream_id === 'string' && typeof match._time === 'string') {
    // These two filters select the one record, so the context is its own.
    const text = await grafanaRequestText(cfg, {
      proxyUid: logsUid,
      datasourcePath: 'select/logsql/query',
      query: {
        query: `${scope.logsql} _stream_id:"${match._stream_id}" _time:"${match._time}" | stream_context before ${scope.around} after ${scope.around}`,
        limit: 2 * scope.around + 2,
        start: scope.start,
        end: scope.end
      },
      accept: 'application/x-ndjson'
    });
    records = flattenVlStream(text);
  }
  return contextChunk(match, records, scope.keep).map((record) => ({ ...record, _chunk: chunk }));
}

function write(shown: Array<Record<string, unknown>>, format: string): void {
  if (format === 'ndjson') {
    writeNdjson(shown);
  } else {
    writeJson(shown);
  }
}
