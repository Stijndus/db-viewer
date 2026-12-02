/**
 * Searching a whole database for a value: one query per table that counts, per column, the rows
 * whose value matches, ignoring case. Only SELECTs; the term is always a quoted literal, never pasted SQL.
 */
import { asText, likePattern } from './column-filter';
import { qualifiedName, quoteIdent } from './dialect';
import type { DbType } from './models';

export type SearchMatch = 'contains' | 'equals' | 'startsWith';

export const SEARCH_MATCHES: { match: SearchMatch; label: string }[] = [
  { match: 'contains', label: 'bevat' },
  { match: 'equals', label: 'is gelijk aan' },
  { match: 'startsWith', label: 'begint met' },
];

/** Text, JSON, enums, UUIDs, XML: where people look for a value. */
const TEXT =
  /char|text|clob|json|enum|\bset\b|uuid|xml|citext|string|name|varchar|sysname|inet|cidr|macaddr/i;
/** Never searched: binary data and geometry would only match by accident, and are slow. */
const NEVER =
  /blob|binary|bytea|image|geometry|geography|point|polygon|linestring|hierarchyid|rowversion|timestamp\s*$|sql_variant|vector|tsvector/i;

/**
 * Whether a column takes part. `all` adds numbers and dates (compared as text); SQLite columns
 * without a declared type hold anything, so they count as text.
 */
export function isSearchable(type: string, dialect: DbType, all: boolean): boolean {
  const t = type.trim();
  // SQL Server's TIMESTAMP is a row version (binary), elsewhere a date.
  if (dialect === 'mssql' ? NEVER.test(t) : NEVER.test(t.replace(/timestamp/i, 'ts'))) return false;
  if (dialect === 'sqlite' && t === '') return true;
  return all || TEXT.test(t);
}

/** The condition for one column. */
export function searchCondition(
  column: string,
  term: string,
  match: SearchMatch,
  dialect: DbType,
): string {
  const text = asText(quoteIdent(column, dialect), dialect);
  // LIKE for all three, so case never matters (a whole value = a pattern without wildcards).
  const op = dialect === 'postgres' ? 'ILIKE' : 'LIKE';
  const before = match === 'contains' ? '%' : '';
  const after = match === 'equals' ? '' : '%';
  return `${text} ${op} ${likePattern(term, before, after, dialect)}`;
}

/**
 * One SELECT for a table: the number of matching rows, then a count per column (aliases n, c0,
 * c1, … in the order given), over the rows where any column matches.
 */
export function tableSearchSql(
  dialect: DbType,
  database: string,
  table: string,
  columns: string[],
  term: string,
  match: SearchMatch,
): string {
  const conds = columns.map((c) => searchCondition(c, term, match, dialect));
  const counts = conds.map(
    (cond, i) => `SUM(CASE WHEN ${cond} THEN 1 ELSE 0 END) AS ${quoteIdent(`c${i}`, dialect)}`,
  );
  const rows = `COUNT(*) AS ${quoteIdent('n', dialect)}`;
  return `SELECT ${[rows, ...counts].join(', ')} FROM ${qualifiedName(database, table, dialect)} WHERE ${conds.join(' OR ')}`;
}

/** The rows that matched, and the count per column (columns without a match left out). */
export function parseSearchCounts(
  columns: string[],
  row: readonly unknown[] | undefined,
): { rows: number; columns: { column: string; count: number }[] } {
  if (!row) return { rows: 0, columns: [] };
  return {
    rows: Number(row[0] ?? 0) || 0,
    columns: columns
      .map((column, i) => ({ column, count: Number(row[i + 1] ?? 0) || 0 }))
      .filter((c) => c.count > 0),
  };
}

/** The rows where any of these columns matches, as a WHERE condition. */
export function anyColumnCondition(
  columns: string[],
  term: string,
  match: SearchMatch,
  dialect: DbType,
): string {
  const conds = columns.map((c) => searchCondition(c, term, match, dialect));
  return conds.length === 1 ? conds[0]! : conds.map((c) => `(${c})`).join(' OR ');
}
