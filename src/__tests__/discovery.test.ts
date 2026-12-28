import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { pickDatasource, resolveDatasourceUid } from '../discovery.js';
import { SignalctlError } from '../errors.js';
import { fakeGrafana, forbidden, ok } from './_fakeGrafana.js';

const ds = (uid: string, type: string, extra: object = {}) => ({
  uid,
  name: uid.toUpperCase(),
  type,
  ...extra
});

async function rejection(p: Promise<unknown>): Promise<SignalctlError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(SignalctlError);
    return e as SignalctlError;
  }
  throw new Error('expected a rejection');
}

describe('pickDatasource', () => {
  it('uses the only compatible datasource', () => {
    expect(
      pickDatasource([ds('l1', 'victoriametrics-logs-datasource'), ds('p', 'prometheus')], 'logs')
    ).toBe('l1');
    expect(pickDatasource([ds('p', 'prometheus')], 'metrics')).toBe('p');
    expect(pickDatasource([ds('v', 'victoriametrics-metrics-datasource')], 'metrics')).toBe('v');
    expect(pickDatasource([ds('j', 'jaeger')], 'traces')).toBe('j');
  });

  it('prefers the default among several', () => {
    const list = [ds('a', 'prometheus'), ds('b', 'prometheus', { isDefault: true })];
    expect(pickDatasource(list, 'metrics')).toBe('b');
  });

  it('refuses to choose between several without a default', () => {
    const e = pickDatasourceError(
      [ds('a', 'prometheus'), ds('b', 'victoriametrics-metrics-datasource')],
      'metrics'
    );
    expect(e.code).toBe('validation_error');
    expect(e.message).toContain('GRAFANA_METRICS_UID');
    expect(e.message).toContain('A (a,');
    expect(e.detail).toMatchObject({ candidates: [{ uid: 'a' }, { uid: 'b' }] });
  });

  it('two defaults are ambiguous as well', () => {
    const e = pickDatasourceError(
      [ds('a', 'prometheus', { isDefault: true }), ds('b', 'prometheus', { isDefault: true })],
      'metrics'
    );
    expect(e.code).toBe('validation_error');
  });

  it('reports what it saw when nothing matches', () => {
    const e = pickDatasourceError(
      [ds('p', 'prometheus'), ds('l', 'victoriametrics-logs-datasource')],
      'traces'
    );
    expect(e.code).toBe('not_found');
    expect(e.message).toContain('jaeger');
    expect(e.detail).toMatchObject({
      wantedTypes: ['jaeger'],
      datasources: [{ uid: 'p' }, { uid: 'l' }]
    });
  });

  it('says so when the token sees no datasources', () => {
    expect(pickDatasourceError([], 'logs').message).toContain('no datasources at all');
  });
});

function pickDatasourceError(
  list: ReturnType<typeof ds>[],
  purpose: 'metrics' | 'logs' | 'traces'
) {
  try {
    pickDatasource(list, purpose);
  } catch (e) {
    return e as SignalctlError;
  }
  throw new Error('expected pickDatasource to throw');
}

describe('resolveDatasourceUid', () => {
  const env = { GRAFANA_SERVER: 'https://g', GRAFANA_TOKEN: 't' };

  it('an explicit uid costs no request', async () => {
    const g = fakeGrafana({});
    try {
      const uid = await resolveDatasourceUid(
        loadConfig({ ...env, GRAFANA_METRICS_UID: 'm' }),
        'metrics'
      );
      expect(uid).toBe('m');
      expect(g.requests).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  it('lists the datasources only when nothing was configured', async () => {
    const g = fakeGrafana({ 'GET /api/datasources': ok([ds('x', 'prometheus')]) });
    try {
      expect(await resolveDatasourceUid(loadConfig(env), 'metrics')).toBe('x');
      expect(g.requests.map((r) => r.path)).toEqual(['/api/datasources']);
    } finally {
      g.restore();
    }
  });

  it('a forbidden list points at the explicit setting', async () => {
    const g = fakeGrafana({ 'GET /api/datasources': forbidden() });
    try {
      const e = await rejection(resolveDatasourceUid(loadConfig(env), 'traces'));
      expect(e.code).toBe('auth_error');
      expect(e.message).toContain('GRAFANA_TRACES_UID');
    } finally {
      g.restore();
    }
  });

  it('other list failures pass through unchanged', async () => {
    const g = fakeGrafana({ 'GET /api/datasources': { status: 500, json: { message: 'boom' } } });
    try {
      const e = await rejection(resolveDatasourceUid(loadConfig(env), 'logs'));
      expect(e.code).toBe('server_error');
    } finally {
      g.restore();
    }
  });
});
