import type { SignalctlConfig } from './config.js';
import { SignalctlError } from './errors.js';
import { grafanaRequest } from './http.js';

export type Purpose = 'metrics' | 'logs' | 'traces';

interface Signal {
  /** Datasource types confirmed to serve the API the commands call. */
  types: string[];
  api: string;
  env: string;
  flag: string;
}

const SIGNALS: Record<Purpose, Signal> = {
  metrics: {
    types: ['prometheus', 'victoriametrics-metrics-datasource'],
    api: 'Prometheus HTTP API (/api/v1/*)',
    env: 'GRAFANA_METRICS_UID',
    flag: '--metrics-uid'
  },
  logs: {
    types: ['victoriametrics-logs-datasource'],
    api: 'VictoriaLogs LogsQL API (/select/logsql/query)',
    env: 'GRAFANA_LOGS_UID',
    flag: '--logs-uid'
  },
  traces: {
    types: ['jaeger'],
    api: 'Jaeger HTTP API (/api/traces, /api/services)',
    env: 'GRAFANA_TRACES_UID',
    flag: '--traces-uid'
  }
};

export interface DatasourceBrief {
  uid: string;
  name: string;
  type: string;
  isDefault?: boolean;
}

const describe = (list: DatasourceBrief[]) =>
  list.map((ds) => ({ uid: ds.uid, name: ds.name, type: ds.type }));

/**
 * Chooses the datasource a command should talk to. One compatible datasource is used;
 * among several, the one marked default. Anything else is refused rather than guessed.
 */
export function pickDatasource(list: DatasourceBrief[], purpose: Purpose): string {
  const signal = SIGNALS[purpose];
  const candidates = list.filter((ds) => signal.types.includes(ds.type));
  if (candidates.length === 1) return candidates[0]?.uid ?? '';
  const defaults = candidates.filter((ds) => ds.isDefault);
  if (defaults.length === 1) return defaults[0]?.uid ?? '';
  const choose = `set ${signal.env} or pass ${signal.flag}`;
  if (candidates.length === 0) {
    const seen =
      list.length === 0
        ? 'This token sees no datasources at all.'
        : `None of the ${list.length} datasource(s) it can see has that type.`;
    throw new SignalctlError(
      'not_found',
      `No ${purpose} datasource found: the commands need ${signal.api}, i.e. a datasource of type ${signal.types.join(' or ')}. ${seen} To use one anyway, ${choose}.`,
      { purpose, wantedTypes: signal.types, datasources: describe(list) }
    );
  }
  throw new SignalctlError(
    'validation_error',
    `${candidates.length} ${purpose} datasources match and none stands out as the default, so refusing to pick one. To choose, ${choose}. Candidates: ${candidates
      .map((ds) => `${ds.name} (${ds.uid}, ${ds.type})`)
      .join(', ')}`,
    { purpose, candidates: describe(candidates) }
  );
}

/**
 * The UID a command should use: its flag, then its environment variable, then discovery.
 * Listing costs a request, so it only happens when nothing was configured.
 */
export async function resolveDatasourceUid(
  cfg: SignalctlConfig,
  purpose: Purpose
): Promise<string> {
  const explicit = cfg.uids[purpose];
  if (explicit) return explicit;
  let list: DatasourceBrief[];
  try {
    list = await grafanaRequest<DatasourceBrief[]>(cfg, { extraPath: '/api/datasources' });
  } catch (e) {
    if (e instanceof SignalctlError && e.code === 'auth_error') {
      throw new SignalctlError(
        'auth_error',
        `${e.message} Without the datasource list the ${purpose} datasource cannot be found, so set ${SIGNALS[purpose].env} or pass ${SIGNALS[purpose].flag} to name it.`,
        e.detail
      );
    }
    throw e;
  }
  return pickDatasource(list, purpose);
}
