import { defineCommand } from 'citty';
import { configFromArgs } from '../../config.js';
import { resolveDatasourceUid } from '../../discovery.js';
import { flattenJaegerServices } from '../../format.js';
import { grafanaRequest } from '../../http.js';
import { fitResult, writeJson } from '../../output.js';
import type { JaegerServicesResponse } from '../../types.js';

export default defineCommand({
  meta: {
    name: 'services',
    description: 'List the services that emitted traces'
  },
  async run({ args }) {
    const cfg = configFromArgs(args);
    const res = await grafanaRequest<JaegerServicesResponse>(cfg, {
      proxyUid: await resolveDatasourceUid(cfg, 'traces'),
      datasourcePath: 'api/services'
    });
    writeJson(
      fitResult(flattenJaegerServices(res), {
        maxBytes: args.maxBytes,
        hint: 'Raise --max-bytes to see all of them.',
        empty: "'No services here. Confirm the traces datasource with signalctl datasources list.'"
      })
    );
  }
});
