import { describe, expect, it } from 'vitest';
import {
  anyColumnCondition,
  isSearchable,
  parseSearchCounts,
  searchCondition,
  tableSearchSql,
} from './db-search';

describe('db search', () => {
  it('searches text columns, and numbers and dates only when asked', () => {
    expect(isSearchable('varchar(255)', 'mysql', false)).toBe(true);
    expect(isSearchable('nvarchar(max)', 'mssql', false)).toBe(true);
    expect(isSearchable('jsonb', 'postgres', false)).toBe(true);
    expect(isSearchable("enum('a','b')", 'mysql', false)).toBe(true);
    expect(isSearchable('int', 'mysql', false)).toBe(false);
    expect(isSearchable('int', 'mysql', true)).toBe(true);
    expect(isSearchable('timestamp', 'postgres', true)).toBe(true);
    expect(isSearchable('', 'sqlite', false)).toBe(true);
  });

  it('never searches binary data', () => {
    expect(isSearchable('longblob', 'mysql', true)).toBe(false);
    expect(isSearchable('bytea', 'postgres', true)).toBe(false);
    expect(isSearchable('varbinary(16)', 'mssql', true)).toBe(false);
    expect(isSearchable('timestamp', 'mssql', true)).toBe(false);
  });

  it('builds one counting query per table', () => {
    expect(tableSearchSql('mysql', 'app', 'klant', ['naam', 'mail'], "o'k", 'contains')).toBe(
      "SELECT COUNT(*) AS `n`, SUM(CASE WHEN `naam` LIKE '%o''k%' ESCAPE '\\\\' THEN 1 ELSE 0 END) AS `c0`, " +
        "SUM(CASE WHEN `mail` LIKE '%o''k%' ESCAPE '\\\\' THEN 1 ELSE 0 END) AS `c1` " +
        "FROM `app`.`klant` WHERE `naam` LIKE '%o''k%' ESCAPE '\\\\' OR `mail` LIKE '%o''k%' ESCAPE '\\\\'",
    );
  });

  it('ignores case on PostgreSQL and compares as text', () => {
    expect(searchCondition('id', '4', 'startsWith', 'postgres')).toBe(
      `CAST("id" AS TEXT) ILIKE '4%' ESCAPE '\\'`,
    );
    expect(searchCondition('naam', 'x', 'equals', 'mssql')).toBe(
      "CAST([naam] AS NVARCHAR(MAX)) LIKE N'x' ESCAPE N'\\'",
    );
  });

  it('reads the counts', () => {
    expect(parseSearchCounts(['a', 'b', 'c'], ['3', '2', null, '0'])).toEqual({
      rows: 3,
      columns: [{ column: 'a', count: 2 }],
    });
    expect(parseSearchCounts(['a'], undefined)).toEqual({ rows: 0, columns: [] });
  });

  it('opens the rows of several columns at once', () => {
    expect(anyColumnCondition(['a', 'b'], 'x', 'equals', 'sqlite')).toBe(
      `("a" LIKE 'x' ESCAPE '\\') OR ("b" LIKE 'x' ESCAPE '\\')`,
    );
    expect(anyColumnCondition(['a'], 'x', 'equals', 'sqlite')).toBe(`"a" LIKE 'x' ESCAPE '\\'`);
  });
});
