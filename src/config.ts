import { SignalctlError } from './errors.js';

export interface SignalctlConfig {
  server: string;
  token: string;
  /** UIDs given explicitly. An unset one is discovered from the datasource list on first use. */
  uids: {
    metrics: string | undefined;
    logs: string | undefined;
    traces: string | undefined;
  };
  timeoutMs: number;
}

export interface ConfigOverrides {
  server?: unknown;
  token?: unknown;
  metricsUid?: unknown;
  logsUid?: unknown;
  tracesUid?: unknown;
  timeoutMs?: number;
}

function pickString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: ConfigOverrides = {}
): SignalctlConfig {
  const server = (pickString(overrides.server) ?? env.GRAFANA_SERVER ?? '').replace(/\/+$/, '');
  const token = pickString(overrides.token) ?? env.GRAFANA_TOKEN ?? '';
  if (!server) {
    throw new SignalctlError(
      'auth_error',
      'GRAFANA_SERVER is not set (export it or pass --server)'
    );
  }
  if (!token) {
    throw new SignalctlError('auth_error', 'GRAFANA_TOKEN is not set (export it or pass --token)');
  }
  return {
    server,
    token,
    uids: {
      metrics: pickString(overrides.metricsUid) ?? env.GRAFANA_METRICS_UID,
      logs: pickString(overrides.logsUid) ?? env.GRAFANA_LOGS_UID,
      traces: pickString(overrides.tracesUid) ?? env.GRAFANA_TRACES_UID
    },
    timeoutMs: overrides.timeoutMs ?? 30_000
  };
}

/** `loadConfig` for a command's parsed arguments: a flag wins, the environment comes second. */
export function configFromArgs(
  args: object,
  env: NodeJS.ProcessEnv = process.env
): SignalctlConfig {
  const flags = args as Record<string, unknown>;
  return loadConfig(env, {
    server: flags.server,
    token: flags.token,
    metricsUid: flags.metricsUid,
    logsUid: flags.logsUid,
    tracesUid: flags.tracesUid
  });
}

const RELATIVE_RE = /^(-?\d+)\s*(s|m|h|d)$/;

export function parseTimeToUnixSeconds(input: string | undefined, fallback = 'now'): number {
  const v = (input ?? fallback).trim();
  if (!v) {
    throw new SignalctlError('validation_error', 'time value is empty');
  }
  if (v === 'now') return Math.floor(Date.now() / 1000);
  const rel = v.match(RELATIVE_RE);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2];
    const mult = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400;
    return Math.floor(Date.now() / 1000) - n * mult;
  }
  if (/^\d{10,13}$/.test(v)) {
    const ms = v.length === 13 ? Number(v) : Number(v) * 1000;
    return Math.floor(ms / 1000);
  }
  const ms = Date.parse(v);
  if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  throw new SignalctlError('validation_error', `unrecognized time value: ${input}`);
}

export function parseDurationSeconds(input: string): number {
  const m = input.trim().match(RELATIVE_RE);
  if (!m) {
    throw new SignalctlError('validation_error', `unrecognized duration: ${input}`);
  }
  const n = Number(m[1]);
  const unit = m[2];
  return unit === 's' ? n : unit === 'm' ? n * 60 : unit === 'h' ? n * 3600 : n * 86400;
}

export function parseDurationString(input: string | undefined, fallback: string): string {
  if (!input) return fallback;
  parseDurationSeconds(input);
  return input;
}

const DURATION_US_RE = /^(\d+(?:\.\d+)?)(us|µs|ms|s|m|h)$/;
const US_PER = { us: 1, µs: 1, ms: 1000, s: 1_000_000, m: 60_000_000, h: 3_600_000_000 };

/** A span duration such as 500ms, 2s or 1.5m, in microseconds. A bare number has no unit and is refused. */
export function parseDurationMicros(input: string, flag: string): number {
  const m = input.trim().match(DURATION_US_RE);
  if (!m || m[2] === undefined) {
    throw new SignalctlError(
      'validation_error',
      `${flag} needs a duration like 500ms, 2s or 1.5m, not "${input}"`
    );
  }
  return Math.round(Number(m[1]) * (US_PER[m[2] as keyof typeof US_PER] ?? 0));
}

/** The value of a flag that counts something: absent, or a whole number from 1 up. */
export function positiveInteger(flag: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new SignalctlError(
      'validation_error',
      `${flag} must be a positive integer, not "${raw}"`
    );
  }
  return Number(raw);
}
