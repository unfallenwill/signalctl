import { defineCommand } from 'citty';
import { configFromArgs } from '../../config.js';
import { grafanaRequest } from '../../http.js';
import { fitResult, isColorEnabled, writeJson, writeTable } from '../../output.js';
import type { GrafanaDatasourcesResponse } from '../../types.js';

export default defineCommand({
  meta: {
    name: 'list',
    description:
      'List Grafana datasources (UIDs, names, types); JSON by default, --format table for a human view'
  },
  args: {
    format: {
      type: 'enum',
      options: ['json', 'table'],
      default: 'json',
      description: 'Output format'
    }
  },
  async run({ args }) {
    const cfg = configFromArgs(args);
    const list = await grafanaRequest<GrafanaDatasourcesResponse[]>(cfg, {
      extraPath: '/api/datasources'
    });
    // Grafana sends every setting of every datasource; the reader needs these five.
    const brief = list.map((d) => ({
      uid: d.uid,
      name: d.name,
      type: d.type,
      isDefault: Boolean(d.isDefault),
      url: d.url ?? ''
    }));
    const shown = fitResult(brief, {
      maxBytes: args.maxBytes,
      hint: 'Raise --max-bytes, or use --format table.',
      empty: 'This token sees no datasources. Listing them needs the "datasources:read" permission.'
    });
    if (args.format === 'table') {
      writeTable(
        ['UID', 'NAME', 'TYPE', 'DEFAULT', 'URL'],
        shown.map((d) => [d.uid, d.name, d.type, d.isDefault ? 'yes' : '', d.url ?? '']),
        isColorEnabled(args.noColor === true)
      );
    } else {
      writeJson(shown);
    }
  }
});
