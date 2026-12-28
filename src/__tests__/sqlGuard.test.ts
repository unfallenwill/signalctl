import { describe, expect, it } from 'vitest';
import { SignalctlError } from '../errors.js';
import { assertReadOnlySql } from '../sqlGuard.js';

function rejection(sql: string): SignalctlError {
  try {
    assertReadOnlySql(sql);
  } catch (e) {
    if (e instanceof SignalctlError) return e;
    throw e;
  }
  throw new Error(`expected the SQL to be rejected: ${sql}`);
}

describe('assertReadOnlySql: statements that must be rejected', () => {
  it.each([
    ['DELETE FROM t', 'first_keyword'],
    ['UPDATE t SET a = 1', 'first_keyword'],
    ['DROP TABLE t', 'first_keyword'],
    ['SET @x = 1', 'first_keyword'],
    ['CALL p()', 'first_keyword'],
    ['CREATE TABLE t (a INT)', 'first_keyword'],
    ['delete from t', 'first_keyword'],
    ['DeScRiBe ANALYZE SELECT 1', 'describe'],
    ['sElEcT * FrOm t FoR uPdAtE', 'locking_read'],
    ['SELECT 1; SELECT 2', 'multiple_statements'],
    ['SELECT 1; DELETE FROM t', 'multiple_statements'],
    ['WITH x AS (SELECT 1) DELETE FROM t', 'cte'],
    ['WITH x AS (SELECT 1) UPDATE t SET a = 1', 'cte'],
    ['WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x', 'cte'],
    ['WITH x AS (SELECT 1), y AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM y', 'cte'],
    ["SELECT 1 INTO OUTFILE '/tmp/x'", 'into'],
    ['SELECT 1 INTO @v', 'into'],
    ['EXPLAIN ANALYZE DELETE FROM t', 'explain'],
    ['EXPLAIN ANALYZE SELECT * FROM t', 'explain'],
    ['EXPLAIN (FORMAT JSON) SELECT * FROM t', 'explain'],
    ['DESC SELECT * FROM t', 'describe'],
    ['DESCRIBE FORMAT=JSON SELECT 1', 'describe'],
    ['DESCRIBE t; DROP TABLE t', 'multiple_statements'],
    ['SELECT * FROM t FOR UPDATE', 'locking_read'],
    ['SELECT * FROM t LOCK IN SHARE MODE', 'locking_read'],
    ['SELECT * FROM t FOR SHARE', 'locking_read'],
    ['SELECT * FROM t FOR NO KEY UPDATE', 'locking_read'],
    ['SELECT * FROM t FOR KEY SHARE', 'locking_read'],
    ['SELECT * FROM t WHERE id IN (SELECT id FROM q FOR UPDATE)', 'locking_read'],
    ['/*!50000 DELETE FROM t */', 'executable_comment'],
    ['/*M! DELETE FROM t */', 'executable_comment'],
    ['SELECT 1 /*!50000 INTO OUTFILE "/tmp/x" */', 'executable_comment'],
    ['/* x */ DELETE FROM t', 'first_keyword'],
    ['-- c\nDELETE FROM t', 'first_keyword'],
    ['-- c\nUPDATE t SET a = 1', 'first_keyword'],
    ['# c\nUPDATE t SET a = 1', 'first_keyword'],
    ['SELECT @a := 1', 'variable_assignment'],
    ['', 'empty'],
    ['   \n ', 'empty'],
    ['-- nothing to run', 'empty'],
    [';', 'empty'],
    ['SELECT 1 ;;', 'multiple_statements']
  ])('rejects %j (%s)', (sql, rule) => {
    const error = rejection(sql);
    expect(error.code).toBe('validation_error');
    expect(error.detail).toEqual({ rule });
    expect(error.message).toContain('read-only guard');
  });

  it('names the statement it refused', () => {
    expect(rejection('/* x */ DELETE FROM t').message).toContain('"DELETE"');
    expect(rejection('SELECT 1 INTO OUTFILE /tmp/x').message).toContain('INTO');
  });

  // Each of these is one harmless statement under one reading of the text and two
  // statements (or a write) under a reading some server uses.
  it.each([
    // MySQL: \' is an escaped quote, so this is one string. Elsewhere the string ends
    // at \' and a DELETE follows.
    ["SELECT 'a\\'; DELETE FROM t WHERE x = \\'b'", 'multiple_statements'],
    // MySQL treats "--x" as two minus signs, so the ";" on the next line is real.
    ['SELECT 1 --x\n; DELETE FROM t', 'multiple_statements'],
    // "#" is a comment only in MySQL; elsewhere #t is a name and the batch continues.
    ['SELECT 1 FROM #t\n; DELETE FROM t', 'multiple_statements'],
    ['SELECT 1 FROM #t\nFOR UPDATE', 'locking_read'],
    // A backslash before the quote only inside a double-quoted identifier.
    ['SELECT "a\\"; DELETE FROM t; -- "', 'multiple_statements'],
    ["SELECT E\\'hmm\\' ; DELETE FROM t", 'multiple_statements']
  ])('rejects the dialect trick %j (%s)', (sql, rule) => {
    expect(rejection(sql).detail).toEqual({ rule });
  });
});

describe('assertReadOnlySql: read-only statements that must pass', () => {
  it.each([
    'SELECT 1',
    'select 1',
    'SHOW TABLES',
    'show databases',
    'DESCRIBE t',
    'DESC t',
    'EXPLAIN SELECT * FROM t',
    'WITH x AS (SELECT 1) SELECT * FROM x',
    'SELECT 1;',
    "SELECT * FROM t WHERE note = 'DELETE me'",
    'SELECT 1 -- c',
    "SELECT 'it''s', \"double; quoted\", `back tick; name` FROM t",
    "SELECT * FROM db.users WHERE name = 'O\\'Brien'",
    "SELECT * FROM t WHERE note = 'FOR UPDATE; -- not a comment'",
    'SELECT a.id, b.id FROM a JOIN b ON a.x = b.x -- x; y\nWHERE updated_at > ?',
    'SELECT substring(name, 1 for 10) FROM t',
    "SELECT format('%s; %s', a, b) FROM t",
    'SELECT * FROM t LIMIT 10 OFFSET 5',
    'SELECT 1 # trailing comment',
    'SELECT 1 # note\nFROM dual',
    'SELECT /*+ MAX_EXECUTION_TIME(1000) */ * FROM t',
    'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 10) SELECT sum(n) FROM t',
    'WITH x AS NOT MATERIALIZED (SELECT 1) SELECT * FROM x',
    'WITH a AS (WITH b AS (SELECT 1) SELECT * FROM b) SELECT * FROM a',
    'WITH x (a, b) AS (SELECT 1, 2), y AS (SELECT 3) SELECT * FROM x JOIN y ON true',
    'DESC mysql.user',
    "DESCRIBE t LIKE 'a%'",
    'DESC t col',
    'DESCRIBE t FROM db',
    'SELECT TOP 10 * FROM [dbo].[users] WITH (NOLOCK) ORDER BY 1',
    "SELECT * FROM t WHERE created_at >= now() - interval '7 days'",
    "SELECT id, data->>'key' FROM t",
    'SELECT now(), current_timestamp, count(*) FROM information_schema.tables GROUP BY 1'
  ])('allows %j', (sql) => {
    expect(() => assertReadOnlySql(sql)).not.toThrow();
  });
});

describe('assertReadOnlySql: names with a hyphen', () => {
  it('accepts a quoted name', () => {
    for (const sql of [
      'DESCRIBE `my-db`.users',
      'DESCRIBE "my-db"."users"',
      'SELECT * FROM `my-db`.users LIMIT 5'
    ]) {
      expect(() => assertReadOnlySql(sql)).not.toThrow();
    }
  });

  it('refuses the unquoted form and says how to quote it', () => {
    expect(() => assertReadOnlySql('DESCRIBE my-db.users')).toThrowError(
      expect.objectContaining({
        code: 'validation_error',
        message: expect.stringMatching(
          /A name with a hyphen must be quoted, e\.g\. DESCRIBE `my-db`\.users/
        )
      })
    );
  });
});
