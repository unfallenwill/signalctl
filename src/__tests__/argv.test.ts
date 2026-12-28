import { describe, expect, it } from 'vitest';
import { planArgv } from '../argv.js';
import { cli } from '../cli.js';
import { SignalctlError } from '../errors.js';

const raw = (argv: string[]) => planArgv(cli, argv).rawArgs;
const path = (argv: string[]) => planArgv(cli, argv).path.join(' ');

function failure(argv: string[]): SignalctlError {
  try {
    planArgv(cli, argv);
  } catch (e) {
    expect(e).toBeInstanceOf(SignalctlError);
    return e as SignalctlError;
  }
  throw new Error(`expected "${argv.join(' ')}" to be rejected`);
}

describe('planArgv: rewriting the command line for citty', () => {
  it('keeps the leaf arguments and drops the command names', () => {
    expect(raw(['metrics', 'query', 'up', '--time', '5m', '--format=table'])).toEqual([
      'up',
      '--time=5m',
      '--format=table'
    ]);
    expect(path(['metrics', 'query', 'up'])).toBe('metrics query');
  });

  it.each([
    ['after the root', 'space', ['--server', 'http://a', 'metrics', 'labels']],
    ['after the group', 'space', ['metrics', '--server', 'http://a', 'labels']],
    ['after the leaf', 'space', ['metrics', 'labels', '--server', 'http://a']],
    ['after the root', 'equals', ['--server=http://a', 'metrics', 'labels']],
    ['after the group', 'equals', ['metrics', '--server=http://a', 'labels']],
    ['after the leaf', 'equals', ['metrics', 'labels', '--server=http://a']]
  ])('accepts a global flag %s (%s)', (_where, _form, argv) => {
    expect(raw(argv)).toEqual(['--server=http://a']);
  });

  it.each(['--metrics-uid', '--metricsUid'])('accepts %s in either spelling', (flag) => {
    expect(raw([flag, 'm1', 'metrics', 'query', 'up'])).toEqual(['up', '--metrics-uid=m1']);
  });

  it('never turns a flag value into a positional', () => {
    expect(raw(['metrics', 'query', '--server', 'http://wrong', 'up'])).toEqual([
      'up',
      '--server=http://wrong'
    ]);
  });

  it('lets a leaf flag come before the leaf name', () => {
    expect(raw(['metrics', '--limit', '5', 'series', '{job="api"}'])).toEqual([
      '--limit=5',
      '{job="api"}'
    ]);
  });

  it('passes booleans, including an explicit false', () => {
    expect(raw(['traces', 'get', 'svc', '--raw'])).toEqual(['svc', '--raw']);
    expect(raw(['traces', 'get', 'svc', '--raw=false'])).toEqual(['svc', '--raw=false']);
    // citty reads any "--no-…" as the negation of a boolean, so this one travels by camel case.
    expect(raw(['--no-color', 'version'])).toEqual(['--noColor']);
  });

  it('keeps everything after -- as a positional', () => {
    expect(raw(['metrics', 'query', '--', '--up'])).toEqual(['--', '--up']);
  });

  it('resolves group aliases to the canonical path', () => {
    expect(path(['ds', 'list'])).toBe('datasources list');
  });
});

describe('planArgv: rejecting what citty would silently drop', () => {
  it('an unknown flag names itself and the closest valid one', () => {
    const e = failure(['datasources', 'list', '--formt', 'table']);
    expect(e.code).toBe('validation_error');
    expect(e.message).toContain('--formt');
    expect(e.message).toContain('did you mean --format?');
    expect(e.message).toContain('--server');
    expect(e.detail).toMatchObject({ argument: '--formt', suggestion: '--format' });
  });

  it('a flag nothing like any other gets no guess', () => {
    const e = failure(['datasources', 'list', '--zzzzzzzz']);
    expect(e.message).toContain('unknown argument --zzzzzzzz');
    expect(e.message).not.toContain('did you mean');
  });

  it('an unknown short option', () => {
    expect(failure(['metrics', 'labels', '-x']).message).toContain('-x');
  });

  it('an invalid value lists the valid ones', () => {
    const e = failure(['metrics', 'query', 'up', '--format', 'yaml']);
    expect(e.message).toContain('"yaml"');
    for (const value of ['json', 'ndjson', 'table']) expect(e.message).toContain(value);
  });

  it('a flag without a value', () => {
    expect(failure(['metrics', 'query', 'up', '--time']).message).toContain('--time');
  });

  it.each([
    ['--server=', []],
    ['--server', ['', 'datasources', 'list']]
  ])('an empty global value (%s) is refused instead of falling back', (flag, rest) => {
    const e = failure(
      flag === '--server' ? ['--server', ...rest] : ['--server=', 'datasources', 'list']
    );
    expect(e.code).toBe('validation_error');
    expect(e.message).toContain('--server');
    expect(e.message).toMatch(/empty/);
  });

  it('a boolean flag with a non-boolean value', () => {
    expect(failure(['traces', 'get', 'svc', '--raw=maybe']).message).toContain('"maybe"');
  });

  it('an unknown command lists the commands and suggests one', () => {
    const e = failure(['metric']);
    expect(e.message).toContain('unknown command "metric"');
    expect(e.message).toContain('did you mean "metrics"?');
    expect(e.message).toContain('logs');
    expect(e.detail).toMatchObject({ suggestion: 'metrics' });
  });

  it('a group without a subcommand lists them', () => {
    const e = failure(['datasources']);
    expect(e.message).toMatch(/needs a subcommand.*list, query/);
    expect(e.message).toContain('--help');
  });

  it('a missing positional is named and described', () => {
    const e = failure(['metrics', 'query']);
    expect(e.message).toContain('<PROMQL>');
    expect(e.message).toContain('PromQL expression');
  });

  it('an extra positional', () => {
    expect(failure(['version', 'extra']).message).toContain('unexpected argument "extra"');
  });
});
