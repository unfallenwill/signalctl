import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { planArgv } from '../argv.js';
import { cli } from '../cli.js';
import { getDoc, START_HERE } from '../help.js';
import { assertReadOnlySql } from '../sqlGuard.js';

/**
 * The documentation is what agents copy. Every command line it shows has to be accepted by the
 * parser, and every SQL it shows has to pass the read-only guard. No network: parsing and the
 * guard both run before any request.
 */

const root = fileURLToPath(new URL('../../', import.meta.url));

/** Stands in for a placeholder, so that the line can be parsed. */
const STAND_IN: Record<string, string> = {
  promql: 'up',
  logsql: '*',
  selector: 'up',
  label: 'job',
  field: 'severity',
  service: 'svc',
  traceID: 'abc',
  'name-or-uid': 'mysql',
  name: 'mysql',
  uid: 'mysql',
  db: 'x',
  database: 'x',
  table: 't',
  window: '1h',
  'read-only SQL': 'SELECT 1',
  'native query model JSON': '{}',
  'query model': '{}',
  '查询模型 JSON': '{}',
  '只读 SQL': 'SELECT 1',
  名称或UID: 'mysql',
  command: 'version'
};

const HELP_PATHS = [
  'metrics/query',
  'metrics/range',
  'metrics/series',
  'metrics/labels',
  'metrics/label-values',
  'logs/labels',
  'logs/label-values',
  'logs/query',
  'traces/services',
  'traces/get',
  'traces/trace',
  'datasources/list',
  'datasources/query',
  'version'
];

function fill(text: string): string {
  const withoutOptions = text.replace(/\[[^\]]*\]/g, '');
  const filled = Object.entries(STAND_IN)
    .sort(([a], [b]) => b.length - a.length)
    .reduce((line, [name, value]) => line.replaceAll(`<${name}>`, value), withoutOptions);
  return filled.replace(/<[^<>]+>/g, 'x');
}

/** Splits like a shell: single and double quotes group, whitespace separates. */
function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let started = false;
  let quote: string | null = null;
  for (const char of line) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) tokens.push(current);
      current = '';
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) tokens.push(current);
  return tokens;
}

/** Cuts a trailing `# comment`, outside quotes. */
function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote !== null) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '#' && i > 0 && /\s/.test(line[i - 1] ?? ''))
      return line.slice(0, i).trimEnd();
  }
  return line;
}

/** Every `signalctl ...` line of a Markdown file: in code blocks and in inline code. */
function markdownCommands(file: string): string[] {
  const lines = readFileSync(`${root}${file}`, 'utf8').split('\n');
  const found: string[] = [];
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.startsWith('```')) {
      inBlock = !inBlock;
      continue;
    }
    if (inBlock && line.startsWith('signalctl ')) {
      let joined = line.trim();
      while (joined.endsWith('\\') && i + 1 < lines.length) {
        joined = `${joined.slice(0, -1)} ${(lines[i + 1] ?? '').trim()}`;
        i += 1;
      }
      found.push(joined);
      continue;
    }
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      const span = (match[1] ?? '').replace('npx -y signalctl@latest', 'signalctl');
      if (span.startsWith('signalctl ')) found.push(span);
    }
  }
  return found;
}

/** The EXAMPLE block of each help page, as full command lines. */
function helpCommands(): string[] {
  const found: string[] = [];
  for (const path of HELP_PATHS) {
    for (const raw of (getDoc(path)?.example ?? '').split('\n')) {
      const line = raw.trim();
      if (line === '' || line.startsWith('#') || line === '(no args)') continue;
      const code = stripComment(line.replace(/\s{2,}#/, '  #'));
      found.push(`signalctl ${path.replace('/', ' ')} ${code}`);
    }
  }
  return found;
}

function problems(commandLines: string[]): string[] {
  const issues: string[] = [];
  for (const command of commandLines) {
    if (/(^|\s)(--help|--version|-h|-v)(\s|$)/.test(command)) continue; // handled before parsing
    const line = stripComment(command).replace(/\s*<\s*query\.sql\s*$/, '');
    const tokens = tokenize(fill(line)).slice(1);
    if (tokens.length === 0) continue;
    try {
      planArgv(cli, tokens);
    } catch (e) {
      issues.push(`${command}  ->  ${(e as Error).message}`);
    }
    for (const [index, token] of tokens.entries()) {
      const sql =
        token === '--sql'
          ? tokens[index + 1]
          : token.startsWith('--sql=')
            ? token.slice(6)
            : undefined;
      if (sql === undefined || sql === '-') continue;
      try {
        assertReadOnlySql(sql);
      } catch (e) {
        issues.push(`${command}  ->  ${(e as Error).message}`);
      }
    }
  }
  return issues;
}

describe('the documentation shows what the CLI accepts', () => {
  it.each([
    ['skills/signalctl/SKILL.md', 3],
    ['README.md', 40],
    ['README_zh.md', 40]
  ])('%s', (file, atLeast) => {
    const commands = markdownCommands(file);
    // A broken extraction must not pass for a clean document.
    expect(commands.length).toBeGreaterThanOrEqual(atLeast);
    expect(problems(commands)).toEqual([]);
  });

  it('the WHERE TO START list of the root help page', () => {
    const commands = START_HERE.flatMap(([, answer]) => answer.split('  ·  '));
    expect(commands.length).toBeGreaterThanOrEqual(7);
    expect(problems(commands)).toEqual([]);
  });

  it('the EXAMPLE of every help page', () => {
    const commands = helpCommands();
    expect(commands.length).toBeGreaterThanOrEqual(30);
    expect(problems(commands)).toEqual([]);
  });

  it('the extraction really finds command lines', () => {
    // the skill's invocation line, with its placeholder filled
    expect(markdownCommands('skills/signalctl/SKILL.md')).toContain('signalctl version');
    expect(tokenize('\'rate(x[5m])\' --sql="a b"')).toEqual(['rate(x[5m])', '--sql=a b']);
    expect(stripComment('up --stats   # numbers')).toBe('up --stats');
  });
});
