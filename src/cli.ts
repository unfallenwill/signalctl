import type { ArgsDef, CommandDef, SubCommandsDef } from 'citty';
import { defineCommand } from 'citty';
import datasourcesListCmd from './commands/datasources/list.js';
import datasourcesQueryCmd from './commands/datasources/query.js';
import logsLabelsCmd from './commands/logs/labels.js';
import logsLabelValuesCmd from './commands/logs/labelValues.js';
import logsQueryCmd from './commands/logs/query.js';
import metricsLabelsCmd from './commands/metrics/labels.js';
import metricsLabelValuesCmd from './commands/metrics/labelValues.js';
import metricsCmd from './commands/metrics/query.js';
import metricsRangeCmd from './commands/metrics/range.js';
import metricsSeriesCmd from './commands/metrics/series.js';
import tracesGetCmd from './commands/traces/get.js';
import tracesServicesCmd from './commands/traces/services.js';
import tracesTraceCmd from './commands/traces/trace.js';
import versionCmd from './commands/version.js';

type Command = CommandDef<ArgsDef>;
type Leaves = SubCommandsDef;

/** Flags valid anywhere on the command line. Every command below also declares them. */
export const GLOBAL_ARGS = {
  server: {
    type: 'string',
    valueHint: 'url',
    description: 'Grafana base URL (overrides GRAFANA_SERVER)'
  },
  token: {
    type: 'string',
    valueHint: 'token',
    description: 'Grafana service-account token (overrides GRAFANA_TOKEN)'
  },
  'metrics-uid': {
    type: 'string',
    valueHint: 'uid',
    description: 'Metrics datasource UID (overrides GRAFANA_METRICS_UID; default: auto-discover)'
  },
  'logs-uid': {
    type: 'string',
    valueHint: 'uid',
    description: 'Logs datasource UID (overrides GRAFANA_LOGS_UID; default: auto-discover)'
  },
  'traces-uid': {
    type: 'string',
    valueHint: 'uid',
    description: 'Traces datasource UID (overrides GRAFANA_TRACES_UID; default: auto-discover)'
  },
  'max-bytes': {
    type: 'string',
    valueHint: 'bytes',
    description:
      'Byte budget for the output (default 25000, 0 for no limit). Results it leaves out are reported on stderr'
  },
  'no-color': { type: 'boolean', default: false, description: 'No colors in table output' }
} as const satisfies ArgsDef;

/** citty shows a command only its own arguments, so each leaf carries the global flags too. */
function leaf<T extends ArgsDef>(def: CommandDef<T>): CommandDef<T> {
  const args = typeof def.args === 'function' ? {} : (def.args ?? {});
  return { ...def, args: { ...args, ...GLOBAL_ARGS } } as unknown as CommandDef<T>;
}

function group(
  meta: { name: string; description: string; alias?: string[] },
  subCommands: Leaves
): Command {
  const leaves = Object.fromEntries(
    Object.entries(subCommands).map(([name, sub]) => [
      name,
      leaf((typeof sub === 'function' ? (sub as () => Command)() : sub) as unknown as Command)
    ])
  );
  return { meta, args: GLOBAL_ARGS, subCommands: leaves };
}

const metricsGroup = group(
  { name: 'metrics', description: 'Query Prometheus / VictoriaMetrics' },
  {
    query: metricsCmd,
    range: metricsRangeCmd,
    series: metricsSeriesCmd,
    labels: metricsLabelsCmd,
    'label-values': metricsLabelValuesCmd
  }
);

const logsGroup = group(
  { name: 'logs', description: 'Query LogsQL / VictoriaLogs' },
  { query: logsQueryCmd, labels: logsLabelsCmd, 'label-values': logsLabelValuesCmd }
);

const tracesGroup = group(
  { name: 'traces', description: 'Query Jaeger-compatible traces' },
  {
    services: tracesServicesCmd,
    get: tracesGetCmd,
    trace: tracesTraceCmd
  }
);

const datasourcesGroup = group(
  {
    name: 'datasources',
    description: 'Inspect and query Grafana datasources',
    alias: ['datasource', 'ds']
  },
  { list: datasourcesListCmd, query: datasourcesQueryCmd }
);

export const cli: Command = defineCommand({
  meta: {
    name: 'signalctl',
    description: 'Grafana metrics, logs, traces and datasource CLI for AI agents'
  },
  args: GLOBAL_ARGS,
  subCommands: {
    metrics: metricsGroup,
    logs: logsGroup,
    traces: tracesGroup,
    datasources: datasourcesGroup,
    version: leaf(versionCmd)
  }
}) as unknown as Command;
