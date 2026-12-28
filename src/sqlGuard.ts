import { SignalctlError } from './errors.js';

export type SqlGuardRule =
  | 'empty'
  | 'executable_comment'
  | 'multiple_statements'
  | 'first_keyword'
  | 'explain'
  | 'describe'
  | 'cte'
  | 'into'
  | 'locking_read'
  | 'variable_assignment';

interface Violation {
  rule: SqlGuardRule;
  reason: string;
}

type TokenKind = 'word' | 'quoted' | 'sym';

interface Token {
  kind: TokenKind;
  /** Upper-cased text for words, one character for symbols, empty for quoted tokens. */
  text: string;
}

/**
 * Lexical rules the SQL dialects disagree on. A statement is accepted only when every
 * combination reads as read-only: text that is a comment in one dialect can be code in
 * another, so checking a single reading would let the others carry a hidden statement.
 */
interface Dialect {
  /** `'` and `"` literals treat `\` as an escape (MySQL default; off in PostgreSQL and MSSQL). */
  backslashEscapes: boolean;
  /** `--` opens a comment only when followed by whitespace or a control character (MySQL). */
  dashNeedsSpace: boolean;
  /** `#` opens a line comment (MySQL, MariaDB). */
  hashComment: boolean;
}

const DIALECTS: readonly Dialect[] = [
  { backslashEscapes: true, dashNeedsSpace: true, hashComment: true },
  { backslashEscapes: false, dashNeedsSpace: true, hashComment: true },
  { backslashEscapes: true, dashNeedsSpace: false, hashComment: true },
  { backslashEscapes: false, dashNeedsSpace: false, hashComment: true },
  { backslashEscapes: true, dashNeedsSpace: false, hashComment: false },
  { backslashEscapes: false, dashNeedsSpace: false, hashComment: false },
  { backslashEscapes: true, dashNeedsSpace: true, hashComment: false },
  { backslashEscapes: false, dashNeedsSpace: true, hashComment: false }
];

const FIRST_KEYWORDS = new Set(['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN']);
const CTE_BODY_KEYWORDS = new Set(['SELECT', 'VALUES', 'WITH']);

/** Words that start a statement, so they cannot be the table name after DESCRIBE / DESC. */
const STATEMENT_KEYWORDS = new Set([
  'ALTER',
  'ANALYZE',
  'BEGIN',
  'CALL',
  'COMMENT',
  'COMMIT',
  'COPY',
  'CREATE',
  'DELETE',
  'DENY',
  'DESC',
  'DESCRIBE',
  'DO',
  'DROP',
  'EXEC',
  'EXECUTE',
  'EXPLAIN',
  'EXTENDED',
  'FLUSH',
  'FORMAT',
  'GRANT',
  'HANDLER',
  'HELP',
  'INSERT',
  'INTO',
  'KILL',
  'LOAD',
  'LOCK',
  'MERGE',
  'PARTITIONS',
  'PREPARE',
  'PURGE',
  'RELEASE',
  'RENAME',
  'REPLACE',
  'REVOKE',
  'ROLLBACK',
  'SAVEPOINT',
  'SELECT',
  'SET',
  'SHOW',
  'SHUTDOWN',
  'START',
  'STOP',
  'TABLE',
  'TRUNCATE',
  'UNLOCK',
  'UPDATE',
  'USE',
  'VALUES',
  'VACUUM',
  'WAITFOR',
  'WITH'
]);

const WORD_CHARS = /[A-Za-z0-9_$\u0080-\uffff]/;
const WHITESPACE = /[\s\u200b-\u200d\u2060]/;
const EXECUTABLE_COMMENT = /^[mM]?!/;
const MAX_NESTING = 32;

/** Index just past the closing quote; an unterminated literal runs to the end of the input. */
function skipQuoted(sql: string, open: number, backslashEscapes: boolean): number {
  const quote = sql[open];
  let i = open + 1;
  while (i < sql.length) {
    const c = sql[i];
    if (backslashEscapes && c === '\\') {
      i += 2;
    } else if (c === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
      } else {
        return i + 1;
      }
    } else {
      i += 1;
    }
  }
  return sql.length;
}

/** Index of the first character of the next line. Only LF and CR end a comment everywhere. */
function endOfLine(sql: string, from: number): number {
  const lf = sql.indexOf('\n', from);
  const cr = sql.indexOf('\r', from);
  if (lf === -1 && cr === -1) return sql.length;
  if (lf === -1) return cr + 1;
  if (cr === -1) return lf + 1;
  return Math.min(lf, cr) + 1;
}

function tokenize(sql: string, dialect: Dialect): { tokens: Token[]; executableComment: boolean } {
  const tokens: Token[] = [];
  let executableComment = false;
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i] ?? '';
    if (WHITESPACE.test(c)) {
      i += 1;
    } else if (WORD_CHARS.test(c)) {
      let j = i + 1;
      while (j < n && WORD_CHARS.test(sql[j] ?? '')) j += 1;
      tokens.push({ kind: 'word', text: sql.slice(i, j).toUpperCase() });
      i = j;
    } else if (c === "'" || c === '"' || c === '`') {
      i = skipQuoted(sql, i, c !== '`' && dialect.backslashEscapes);
      tokens.push({ kind: 'quoted', text: '' });
    } else if (c === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      if (EXECUTABLE_COMMENT.test(sql.slice(i + 2, close === -1 ? n : close))) {
        executableComment = true;
      }
      i = close === -1 ? n : close + 2;
    } else if (c === '-' && sql[i + 1] === '-') {
      const after = sql[i + 2];
      if (!dialect.dashNeedsSpace || after === undefined || after.charCodeAt(0) <= 32) {
        i = endOfLine(sql, i + 2);
      } else {
        tokens.push({ kind: 'sym', text: '-' });
        i += 1;
      }
    } else if (c === '#' && dialect.hashComment) {
      i = endOfLine(sql, i + 1);
    } else {
      tokens.push({ kind: 'sym', text: c });
      i += 1;
    }
  }
  return { tokens, executableComment };
}

function wordAt(tokens: Token[], i: number): string | undefined {
  const token = tokens[i];
  return token?.kind === 'word' ? token.text : undefined;
}

function symAt(tokens: Token[], i: number): string | undefined {
  const token = tokens[i];
  return token?.kind === 'sym' ? token.text : undefined;
}

function show(token: Token | undefined): string {
  if (!token) return 'end of input';
  if (token.kind === 'quoted') return 'a quoted string or identifier';
  return `"${token.text}"`;
}

/** Index of the parenthesis closing the one at `open`, or -1 when unbalanced. */
function matchParen(tokens: Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    const sym = symAt(tokens, i);
    if (sym === '(') {
      depth += 1;
    } else if (sym === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** A bare word may name a table only when it is not a reserved statement keyword. */
function isName(token: Token | undefined): boolean {
  return (
    token?.kind === 'quoted' || (token?.kind === 'word' && !STATEMENT_KEYWORDS.has(token.text))
  );
}

function isLockingRead(tokens: Token[], i: number): boolean {
  const word = wordAt(tokens, i);
  // FOR UPDATE, FOR SHARE, FOR NO KEY UPDATE, FOR KEY SHARE, LOCK IN SHARE MODE
  const locks =
    word === 'LOCK' &&
    wordAt(tokens, i + 1) === 'IN' &&
    wordAt(tokens, i + 2) === 'SHARE' &&
    wordAt(tokens, i + 3) === 'MODE';
  if (locks) return true;
  if (word !== 'FOR') return false;
  let j = i + 1;
  if (wordAt(tokens, j) === 'NO') j += 1;
  if (wordAt(tokens, j) === 'KEY') j += 1;
  const next = wordAt(tokens, j);
  return next === 'UPDATE' || next === 'SHARE';
}

/** Clauses that write, wherever they appear in a SELECT: statement level or inside a subquery. */
function scanSelectTail(tokens: Token[], from: number): Violation | undefined {
  for (let i = from; i < tokens.length; i += 1) {
    if (symAt(tokens, i) === ':' && symAt(tokens, i + 1) === '=') {
      return {
        rule: 'variable_assignment',
        reason: 'assigning a variable with ":=" is a write; remove the assignment'
      };
    }
    if (wordAt(tokens, i) === 'INTO') {
      return {
        rule: 'into',
        reason: 'SELECT ... INTO writes a table, a file or a variable; remove the INTO clause'
      };
    }
    if (isLockingRead(tokens, i)) {
      return {
        rule: 'locking_read',
        reason:
          'locking reads (FOR UPDATE, FOR SHARE, LOCK IN SHARE MODE) take write locks; remove the clause'
      };
    }
  }
  return undefined;
}

function unparsable(what: string, got: Token | undefined): Violation {
  return {
    rule: 'cte',
    reason: `could not parse the WITH clause: expected ${what}, got ${show(got)}`
  };
}

/** `WITH [RECURSIVE] name [(cols)] AS [NOT] MATERIALIZED (body), ... SELECT ...` */
function checkWith(tokens: Token[], depth: number): Violation | undefined {
  let i = 1;
  if (wordAt(tokens, i) === 'RECURSIVE') i += 1;
  for (;;) {
    if (depth >= MAX_NESTING) {
      return { rule: 'cte', reason: 'WITH clauses are nested too deeply' };
    }
    const name = tokens[i];
    if (!name || name.kind === 'sym') return unparsable('a CTE name', name);
    i += 1;
    if (symAt(tokens, i) === '(') {
      const end = matchParen(tokens, i);
      if (end === -1) return unparsable('closing ")"', tokens[i]);
      i = end + 1;
    }
    if (wordAt(tokens, i) !== 'AS') return unparsable('AS', tokens[i]);
    i += 1;
    if (wordAt(tokens, i) === 'NOT' && wordAt(tokens, i + 1) === 'MATERIALIZED') i += 2;
    else if (wordAt(tokens, i) === 'MATERIALIZED') i += 1;
    const open = i;
    if (symAt(tokens, open) !== '(') return unparsable('"("', tokens[open]);
    const end = matchParen(tokens, open);
    if (end === -1) return unparsable('closing ")"', tokens[open]);
    // A CTE body is a statement of its own: INSERT/UPDATE/DELETE ... RETURNING modify data.
    const body = check(tokens.slice(open + 1, end), true, depth + 1);
    if (body) return body;
    i = end + 1;
    if (symAt(tokens, i) !== ',') break;
    i += 1;
  }
  if (wordAt(tokens, i) !== 'SELECT') {
    return {
      rule: 'cte',
      reason: `the statement after a WITH clause must be SELECT, not ${show(tokens[i])}`
    };
  }
  return scanSelectTail(tokens, i + 1);
}

/** MySQL `DESCRIBE|DESC table[.table] [column | 'pattern' | LIKE 'pattern' | FROM database]`. */
function checkDescribe(tokens: Token[]): Violation | undefined {
  const keyword = tokens[0]?.text ?? 'DESCRIBE';
  const table = tokens[1];
  if (!isName(table)) {
    return {
      rule: 'describe',
      reason: `only a table name may follow ${keyword}, not ${show(table)}`
    };
  }
  let i = 2;
  if (symAt(tokens, i) === '.') {
    const object = tokens[i + 1];
    if (!object || object.kind === 'sym') {
      return { rule: 'describe', reason: `expected a table name after ".", got ${show(object)}` };
    }
    i += 2;
  }
  const next = tokens[i];
  if (wordAt(tokens, i) === 'LIKE' || wordAt(tokens, i) === 'FROM' || wordAt(tokens, i) === 'IN') {
    if (tokens[i + 1]?.kind === 'sym' || tokens[i + 1] === undefined) {
      return {
        rule: 'describe',
        reason: `expected a name or pattern after ${wordAt(tokens, i)}, got ${show(tokens[i + 1])}`
      };
    }
    i += 2;
  } else if (isName(next)) {
    i += 1;
  }
  if (tokens[i]) {
    return {
      rule: 'describe',
      reason: `unexpected ${show(tokens[i])} after the table name; ${keyword} takes a table name and an optional column${
        tokens[i]?.kind === 'sym' && tokens[i]?.text === '-'
          ? `. A name with a hyphen must be quoted, e.g. ${keyword} \`my-db\`.users`
          : ''
      }`
    };
  }
  return undefined;
}

function check(tokens: Token[], nested: boolean, depth: number): Violation | undefined {
  if (tokens.length === 0) return { rule: 'empty', reason: 'the statement is empty' };
  const last = tokens.at(-1);
  const body = last?.kind === 'sym' && last.text === ';' ? tokens.slice(0, -1) : tokens;
  if (body.length === 0) return { rule: 'empty', reason: 'only a ";" was given' };
  if (body.some((token) => token.kind === 'sym' && token.text === ';')) {
    return {
      rule: 'multiple_statements',
      reason: 'only one statement is allowed, but another one follows the ";"'
    };
  }
  const first = body[0];
  const keyword = first?.kind === 'word' ? first.text : undefined;
  const allowed = nested ? CTE_BODY_KEYWORDS : FIRST_KEYWORDS;
  if (!keyword || !allowed.has(keyword)) {
    const list = nested
      ? 'SELECT, VALUES or WITH'
      : 'SELECT, WITH, SHOW, DESCRIBE, DESC or EXPLAIN';
    return {
      rule: nested ? 'cte' : 'first_keyword',
      reason: `${nested ? 'a CTE body' : 'the statement'} must start with ${list}, not ${show(first)}`
    };
  }
  switch (keyword) {
    case 'SELECT':
      return scanSelectTail(body, 1);
    case 'VALUES':
      return undefined;
    case 'WITH':
      return checkWith(body, depth);
    case 'SHOW':
      return undefined;
    case 'DESCRIBE':
    case 'DESC':
      return checkDescribe(body);
    default: {
      const next = body[1];
      if (wordAt(body, 1) !== 'SELECT') {
        return {
          rule: 'explain',
          reason: `EXPLAIN can only be followed by SELECT; ${show(next)} would run or change the statement (EXPLAIN ANALYZE executes it)`
        };
      }
      return scanSelectTail(body, 2);
    }
  }
}

/**
 * Reject any SQL that is not a single read-only statement. Throws `validation_error` with the
 * violated rule in `detail`; the caller must call it before sending anything to the server.
 */
export function assertReadOnlySql(sql: string): void {
  const rejected = (violation: Violation): void => {
    throw new SignalctlError(
      'validation_error',
      `SQL rejected by the read-only guard: ${violation.reason}. Nothing was sent to the datasource.`,
      { rule: violation.rule }
    );
  };
  for (const dialect of DIALECTS) {
    const { tokens, executableComment } = tokenize(sql, dialect);
    if (executableComment) {
      rejected({
        rule: 'executable_comment',
        reason: 'executable comments (/*! ... */) run the SQL inside them'
      });
    }
    const violation = check(tokens, false, 0);
    if (violation) rejected(violation);
  }
}
