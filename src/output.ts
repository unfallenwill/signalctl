import { SignalctlError } from './errors.js';

export function isTty(): boolean {
  return Boolean(process.stdout.isTTY);
}

export function isColorEnabled(noColorFlag = false): boolean {
  if (noColorFlag) return false;
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0') return true;
  return isTty();
}

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m'
};

export function color(text: string, style: keyof typeof ANSI, enabled: boolean): string {
  if (!enabled) return text;
  return `${ANSI[style]}${text}${ANSI.reset}`;
}

export type FormatKind = 'json' | 'ndjson' | 'table';

export function writeJson(payload: unknown, opts: { pretty?: boolean } = {}): void {
  const pretty = opts.pretty ?? (isTty() && JSON.stringify(payload).length < 50_000);
  const text = pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
  process.stdout.write(`${text}\n`);
}

export function writeNdjson<T>(items: T[]): void {
  for (const item of items) {
    process.stdout.write(`${JSON.stringify(item)}\n`);
  }
}

export function writeTable(headers: string[], rows: string[][], colorize = false): void {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const fmt = (cells: string[]) => cells.map((c, i) => (c ?? '').padEnd(widths[i] ?? 0)).join('  ');
  process.stdout.write(`${color(fmt(headers), 'bold', colorize)}\n`);
  if (rows.length > 0) {
    process.stdout.write(
      `${color(
        headers
          .map(() => '')
          .map((_, i) => '-'.repeat(widths[i] ?? 0))
          .join('  '),
        'dim',
        colorize
      )}\n`
    );
    for (const r of rows) process.stdout.write(`${fmt(r)}\n`);
  }
}

export function writeStderr(payload: unknown): void {
  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

/**
 * Default byte budget for one command's output. An agent that reads the output through a shell
 * gets it cut off by its harness somewhere above this, in the middle of the JSON.
 */
export const DEFAULT_MAX_BYTES = 25_000;

/** `--max-bytes`: a whole number of bytes; 0 removes the budget. */
export function maxBytesFrom(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_MAX_BYTES;
  const text = String(value).trim();
  if (!/^(0|[1-9][0-9]*)$/.test(text)) {
    throw new SignalctlError(
      'validation_error',
      `--max-bytes needs a whole number of bytes (0 for no limit), not "${text}"`
    );
  }
  return Number(text);
}

export interface FitOptions {
  /** The `--max-bytes` flag as given; unset means DEFAULT_MAX_BYTES. */
  maxBytes: unknown;
  /** How to see more, told to the caller when the budget leaves results out. */
  hint: string;
  /** What to try instead, told to the caller when there is no result at all. */
  empty?: string;
}

const itemBytes = (item: unknown): number => Buffer.byteLength(JSON.stringify(item)) + 1;

/**
 * The leading items that fit in a budget of bytes.
 *
 * The first item always counts, whatever its size: one oversized item is a different situation
 * from a long list, and the caller reports the two differently.
 */
export function fitBudget(
  items: readonly unknown[],
  maxBytes: number
): { items: unknown[]; bytes: number; dropped: number; oversized: boolean } {
  let bytes = 0;
  let kept = 0;
  for (const item of items) {
    const size = itemBytes(item);
    if (maxBytes > 0 && kept > 0 && bytes + size > maxBytes) break;
    bytes += size;
    kept += 1;
  }
  return {
    items: items.slice(0, kept),
    bytes,
    dropped: items.length - kept,
    oversized: maxBytes > 0 && bytes > maxBytes
  };
}

/**
 * What of a result to print, given the byte budget.
 *
 * Results that fit are returned as they are. When the budget leaves some out, the leading ones are
 * returned and stderr gets a `result_truncated` warning that says how to see more. When a single
 * result is too large to print, nothing is printed and the command fails: an empty array would
 * read as "no data". No result at all earns an `empty_result` hint, so a wrong field name is less
 * likely to pass for silence.
 */
export function fitResult<T extends readonly unknown[]>(items: T, opts: FitOptions): T {
  if (items.length === 0) {
    if (opts.empty) writeStderr({ warning: 'empty_result', hint: opts.empty });
    return items;
  }
  const maxBytes = maxBytesFrom(opts.maxBytes);
  const fitted = fitBudget(items, maxBytes);
  if (fitted.oversized) {
    throw new SignalctlError(
      'result_too_large',
      `One result is ${fitted.bytes} bytes, over the --max-bytes budget of ${maxBytes}, so nothing was printed. ${opts.hint}`,
      { bytes: fitted.bytes, maxBytes }
    );
  }
  if (fitted.dropped > 0) {
    writeStderr({
      warning: 'result_truncated',
      returned: fitted.items.length,
      total: items.length,
      budget_bytes: maxBytes,
      hint: `${opts.hint} (${fitted.items.length} of ${items.length} shown)`
    });
  }
  return fitted.items as unknown as T;
}

export interface GroupFitOptions extends FitOptions {
  /** The most items to print, `--limit`. */
  maxItems: number;
  /** What was left out, in the reader's terms. */
  count: (shown: number, total: number) => string;
}

/**
 * Whole groups that fit the item cap and the byte budget. A group is never cut in the middle:
 * the records around one match make sense together or not at all. As with `fitResult`, leaving
 * groups out is a warning and one group too large to print is a failure.
 */
export function fitGroups<T>(groups: T[][], opts: GroupFitOptions): T[][] {
  if (groups.length === 0) {
    if (opts.empty) writeStderr({ warning: 'empty_result', hint: opts.empty });
    return groups;
  }
  const maxBytes = maxBytesFrom(opts.maxBytes);
  let bytes = 0;
  let items = 0;
  let kept = 0;
  for (const group of groups) {
    const size = group.reduce((total, item) => total + itemBytes(item), 0);
    if (
      kept > 0 &&
      ((maxBytes > 0 && bytes + size > maxBytes) || items + group.length > opts.maxItems)
    ) {
      break;
    }
    bytes += size;
    items += group.length;
    kept += 1;
  }
  if (maxBytes > 0 && bytes > maxBytes) {
    throw new SignalctlError(
      'result_too_large',
      `The records around one match are ${bytes} bytes together, over the --max-bytes budget of ${maxBytes}, so nothing was printed. ${opts.hint}`,
      { bytes, maxBytes }
    );
  }
  const total = groups.reduce((sum, group) => sum + group.length, 0);
  if (kept < groups.length) {
    writeStderr({
      warning: 'result_truncated',
      returned: items,
      total,
      budget_bytes: maxBytes,
      hint: `${opts.hint} (${opts.count(kept, groups.length)})`
    });
  }
  return groups.slice(0, kept);
}
