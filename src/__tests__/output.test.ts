import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  color,
  fitBudget,
  fitResult,
  isColorEnabled,
  isTty,
  maxBytesFrom,
  writeJson,
  writeNdjson,
  writeStderr,
  writeTable
} from '../output.js';

const stdoutChunks: string[] = [];
const stderrChunks: string[] = [];
const origStdoutWrite = process.stdout.write.bind(process.stdout);
const origStderrWrite = process.stderr.write.bind(process.stderr);

beforeEach(() => {
  stdoutChunks.length = 0;
  stderrChunks.length = 0;
  process.stdout.write = ((chunk: unknown) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
});

afterEach(() => {
  process.stdout.write = origStdoutWrite;
  process.stderr.write = origStderrWrite;
});

describe('writeJson', () => {
  it('emits JSON on stdout with newline', () => {
    writeJson({ a: 1 });
    expect(stdoutChunks).toHaveLength(1);
    expect(stdoutChunks[0]?.endsWith('\n')).toBe(true);
    expect(JSON.parse(stdoutChunks[0] ?? '{}')).toEqual({ a: 1 });
  });

  it('honors explicit pretty=false', () => {
    writeJson({ a: 1 }, { pretty: false });
    expect(stdoutChunks[0]).toBe('{"a":1}\n');
  });

  it('honors explicit pretty=true', () => {
    writeJson({ a: 1 }, { pretty: true });
    expect(stdoutChunks[0] ?? '').toContain('\n');
  });
});

describe('writeNdjson', () => {
  it('emits one JSON object per line', () => {
    writeNdjson([{ a: 1 }, { a: 2 }]);
    expect(stdoutChunks).toEqual(['{"a":1}\n', '{"a":2}\n']);
  });

  it('handles empty array', () => {
    writeNdjson([]);
    expect(stdoutChunks).toHaveLength(0);
  });
});

describe('writeTable', () => {
  it('emits header, separator, and rows', () => {
    writeTable(['A', 'B'], [['x', 'y']], false);
    expect(stdoutChunks.length).toBe(3);
    expect(stdoutChunks[0] ?? '').toContain('A');
    expect(stdoutChunks[0] ?? '').toContain('B');
    expect(stdoutChunks[2] ?? '').toContain('x');
  });

  it('emits header only when rows empty', () => {
    writeTable(['A'], [], false);
    expect(stdoutChunks.length).toBe(1);
  });

  it('applies ANSI color when enabled', () => {
    writeTable(['A'], [['x']], true);
    expect(stdoutChunks[0] ?? '').toContain('\x1b[1m');
  });

  it('skips ANSI color when disabled', () => {
    writeTable(['A'], [['x']], false);
    expect(stdoutChunks[0] ?? '').not.toContain('\x1b[');
  });
});

describe('writeStderr', () => {
  it('writes JSON to stderr', () => {
    writeStderr({ error: 'auth_error' });
    expect(stderrChunks.length).toBe(1);
    expect(JSON.parse(stderrChunks[0] ?? '{}')).toEqual({ error: 'auth_error' });
  });
});

describe('isTty / isColorEnabled / color', () => {
  it('isTty returns boolean', () => {
    expect(typeof isTty()).toBe('boolean');
  });

  it('isColorEnabled returns false when noColor flag set', () => {
    expect(isColorEnabled(true)).toBe(false);
  });

  it('isColorEnabled honors NO_COLOR env', () => {
    const orig = process.env.NO_COLOR;
    process.env.NO_COLOR = '1';
    try {
      expect(isColorEnabled(false)).toBe(false);
    } finally {
      if (orig === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = orig;
    }
  });

  it('isColorEnabled honors FORCE_COLOR env', () => {
    const orig = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = '1';
    try {
      expect(isColorEnabled(false)).toBe(true);
    } finally {
      if (orig === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = orig;
    }
  });

  it('color wraps text when enabled', () => {
    expect(color('x', 'red', true)).toContain('\x1b[31m');
    expect(color('x', 'red', false)).toBe('x');
  });
});

describe('byte budget', () => {
  it('maxBytesFrom takes a whole number, defaults, and refuses everything else', () => {
    expect(maxBytesFrom(undefined)).toBe(25_000);
    expect(maxBytesFrom('')).toBe(25_000);
    expect(maxBytesFrom('1200')).toBe(1200);
    expect(maxBytesFrom(0)).toBe(0);
    for (const bad of ['-5', '1.5', 'abc', '1e3']) {
      expect(() => maxBytesFrom(bad)).toThrowError(
        expect.objectContaining({
          code: 'validation_error',
          message: expect.stringContaining('--max-bytes')
        })
      );
    }
  });

  it('fitBudget keeps the leading items that fit, and always the first', () => {
    const items = [{ a: 1 }, { b: 2 }, { c: 3 }, { d: 4 }];
    const size = JSON.stringify(items[0]).length + 1;
    const fitted = fitBudget(items, size * 2 + 1);
    expect(fitted.items).toEqual([{ a: 1 }, { b: 2 }]);
    expect(fitted.dropped).toBe(2);
    expect(fitted.oversized).toBe(false);
    const alone = fitBudget([{ a: 'x'.repeat(500) }], 10);
    expect(alone.items).toHaveLength(1);
    expect(alone.oversized).toBe(true);
  });

  it('a budget of 0 is no budget', () => {
    const items = [{ a: 'x'.repeat(500) }, { b: 'y'.repeat(500) }];
    expect(fitBudget(items, 0)).toMatchObject({ dropped: 0, oversized: false });
  });

  it('fitResult returns everything that fits without a word', () => {
    const items = [{ a: 1 }, { b: 2 }];
    expect(fitResult(items, { maxBytes: 500, hint: 'more' })).toEqual(items);
    expect(stderrChunks).toHaveLength(0);
  });

  it('fitResult warns with returned and total when it leaves items out', () => {
    const items = [{ a: 1 }, { b: 2 }, { c: 3 }];
    const shown = fitResult(items, {
      maxBytes: JSON.stringify(items[0]).length * 2 + 3,
      hint: 'narrow it'
    });
    expect(shown).toEqual([{ a: 1 }, { b: 2 }]);
    expect(JSON.parse(stderrChunks[0] ?? '{}')).toMatchObject({
      warning: 'result_truncated',
      returned: 2,
      total: 3,
      budget_bytes: expect.any(Number),
      hint: 'narrow it (2 of 3 shown)'
    });
  });

  it('fitResult fails when one result is too large to print, and prints nothing', () => {
    expect(() =>
      fitResult([{ a: 'x'.repeat(500) }], { maxBytes: 100, hint: 'drop --raw' })
    ).toThrowError(
      expect.objectContaining({
        code: 'result_too_large',
        message: expect.stringMatching(/over the --max-bytes budget of 100.*drop --raw/),
        detail: expect.objectContaining({ maxBytes: 100 })
      })
    );
    expect(stdoutChunks).toHaveLength(0);
  });

  it('fitResult hints when there is nothing', () => {
    expect(fitResult([], { maxBytes: 100, hint: 'more', empty: 'try logs labels' })).toEqual([]);
    expect(JSON.parse(stderrChunks[0] ?? '{}')).toEqual({
      warning: 'empty_result',
      hint: 'try logs labels'
    });
  });
});
