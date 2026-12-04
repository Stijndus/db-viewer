import {
  changeStatements,
  describeKey,
  type ApplyResult,
  type ChangeSet,
  type ChangeStatement,
} from '../../shared/changes';
import { qualifiedName, quoteIdent } from '../../shared/dialect';
import { classify, splitStatements } from '../../shared/sql';
import type {
  Cell,
  ColumnInfo,
  DatabaseModel,
  DbType,
  ForeignKey,
  SortKey,
  StatementResult,
} from '../../shared/models';
import { AppError, toSqlError } from '../ipc/errors';

/** Building blocks every driver shares: value conversion, filter clauses, saving grid edits. */

/** A data query that runs longer is aborted. */
export const QUERY_TIMEOUT_MS = 30_000;
/** Longer strings are cut before they travel to the UI. */
export const MAX_TEXT_LENGTH = 2_000;
const BINARY_PREVIEW_BYTES = 32;
/** Absolute ceiling for "no limit" in the SQL editor, so one runaway SELECT can't exhaust memory. */
export const HARD_ROW_CAP = 100_000;

/** Turns a raw driver value into something small and safe to send over IPC. */
export function toCell(value: unknown): Cell {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) {
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return {
      kind: 'binary',
      bytes: bytes.length,
      hex: bytes.subarray(0, BINARY_PREVIEW_BYTES).toString('hex'),
    };
  }
  let text: string;
  if (typeof value === 'string') text = value;
  else if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean')
    text = String(value);
  else if (value instanceof Date) text = value.toISOString();
  else text = JSON.stringify(value); // JSON columns, spatial types
  return text.length > MAX_TEXT_LENGTH
    ? { kind: 'truncated', text: text.slice(0, MAX_TEXT_LENGTH), length: text.length }
    : text;
}

/**
 * The user's filter goes inside parentheses on its own lines, so a `--` comment in it can only
 * swallow the rest of its own line, never the closing parenthesis, ORDER BY or LIMIT.
 */
export function whereClause(where: string | undefined): string {
  const condition = where?.trim();
  return condition ? ` WHERE (\n${condition}\n)` : '';
}

export function orderByClause(orderBy: SortKey[], dialect: DbType = 'mysql'): string {
  if (orderBy.length === 0) return '';
  const keys = orderBy.map(
    (k) => `${quoteIdent(k.column, dialect)} ${k.direction === 'desc' ? 'DESC' : 'ASC'}`,
  );
  return ` ORDER BY ${keys.join(', ')}`;
}

/** What a driver found out about the table being edited. */
export interface EditTarget {
  /** null: no such table. */
  type: 'table' | 'view' | null;
  columns: string[];
  primaryKey: string[];
}

/**
 * Checks the change set against the real table before anything runs: it must be a table, its
 * primary key must be the one the UI used, every key must be complete, every column must exist.
 */
export function checkTarget(target: EditTarget, changes: ChangeSet): void {
  if (target.type === null) {
    throw new AppError('ER_NO_SUCH_TABLE', 'Tabel bestaat niet (meer).', 'Vernieuw het schema.');
  }
  if (target.type !== 'table') {
    throw new AppError('NOT_EDITABLE', 'Alleen tabellen kunnen worden bewerkt, geen views.');
  }
  const { primaryKey } = target;
  const samePk =
    primaryKey.length > 0 &&
    primaryKey.length === changes.primaryKey.length &&
    primaryKey.every((c) => changes.primaryKey.includes(c));
  if (!samePk) {
    throw new AppError(
      'NOT_EDITABLE',
      'Deze tabel kan niet worden bewerkt.',
      primaryKey.length === 0
        ? 'Hij heeft geen primaire sleutel, dus een rij is niet eenduidig aan te wijzen.'
        : 'De primaire sleutel is intussen veranderd. Vernieuw het schema.',
    );
  }
  const keys = [...changes.deletes.map((d) => d.key), ...changes.updates.map((u) => u.key)];
  for (const key of keys) {
    if (
      Object.keys(key).length !== primaryKey.length ||
      primaryKey.some((c) => typeof key[c] !== 'string')
    ) {
      throw new AppError('VALIDATION', 'Ongeldige rij-sleutel.');
    }
  }
  const names = new Set(target.columns);
  const valueSets = [
    ...changes.updates.map((u) => u.values),
    ...changes.inserts.map((i) => i.values),
  ];
  for (const values of valueSets) {
    const unknown = Object.keys(values).find((c) => !names.has(c));
    if (unknown)
      throw new AppError(
        'ER_BAD_FIELD_ERROR',
        `Kolom ${unknown} bestaat niet (meer).`,
        'Vernieuw het schema.',
      );
  }
}

/** One open transaction on a dedicated connection, as a driver provides it to `saveChanges`. */
export interface ChangeTransaction {
  /** Reads the table's type, columns and primary key. */
  target(): Promise<EditTarget>;
  begin(): Promise<void>;
  /** Runs one statement with its parameters and returns the number of affected rows. */
  execute(statement: ChangeStatement): Promise<number>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/**
 * Saves grid edits in one transaction. Every UPDATE and DELETE must hit exactly one row, otherwise
 * everything is rolled back (the row was changed or removed by someone else). Errors name the row.
 */
export async function saveChanges(
  tx: ChangeTransaction,
  database: string,
  table: string,
  changes: ChangeSet,
  dialect: DbType,
): Promise<ApplyResult> {
  let inTransaction = false;
  let current: ChangeStatement | null = null;
  try {
    if (changes.disableForeignKeys && dialect !== 'mysql') {
      throw new AppError(
        'UNSUPPORTED',
        'Foreign key checks uitzetten kan alleen bij MySQL en MariaDB.',
      );
    }
    checkTarget(await tx.target(), changes);
    await tx.begin();
    inTransaction = true;
    const result: ApplyResult = { deleted: 0, updated: 0, inserted: 0 };
    for (const statement of changeStatements(database, table, changes, dialect)) {
      current = statement;
      const affected = await tx.execute(statement);
      if (statement.kind !== 'insert' && affected !== 1) {
        throw new AppError(
          'ROW_CHANGED',
          'Een rij is intussen gewijzigd of verwijderd.',
          'Vernieuw de data en probeer het opnieuw.',
        );
      }
      result[
        statement.kind === 'delete'
          ? 'deleted'
          : statement.kind === 'update'
            ? 'updated'
            : 'inserted'
      ]++;
    }
    await tx.commit();
    inTransaction = false;
    return result;
  } catch (err) {
    if (inTransaction) await tx.rollback().catch(() => undefined);
    const base =
      err instanceof AppError
        ? { code: err.code, message: err.message, hint: err.hint }
        : toSqlError(err);
    const where = current ? describeChange(current, changes) : null;
    throw new AppError(
      base.code,
      where ? `Opslaan mislukt bij ${where}: ${base.message}` : base.message,
      [base.hint, 'Er is niets opgeslagen.'].filter(Boolean).join(' '),
    );
  }
}

function describeChange(statement: ChangeStatement, changes: ChangeSet): string {
  const n = statement.index + 1;
  if (statement.kind === 'insert') return `nieuwe rij ${n}`;
  const key =
    statement.kind === 'delete'
      ? changes.deletes[statement.index]?.key
      : changes.updates[statement.index]?.key;
  const what = statement.kind === 'delete' ? 'verwijderen van' : 'wijzigen van';
  return `${what} de rij met ${key ? describeKey(key) : `nummer ${n}`}`;
}

/** Refuses grid edits on read-only connections, before any connection is used. */
export function refuseReadOnly(readOnly: boolean): void {
  if (readOnly) {
    throw new AppError(
      'READ_ONLY_CONNECTION',
      'Deze verbinding is alleen-lezen.',
      'Er is niets opgeslagen.',
    );
  }
}

/** Rows per batch an export reads before writing them out. */
export const EXPORT_BATCH = 1000;

/**
 * An export of "a query" takes exactly one statement that only reads: the export runs it again
 * in a read-only transaction, without the editor's row limit.
 */
export function exportQuery(sql: string, dialect: DbType): string {
  const statements = splitStatements(sql, dialect);
  if (statements.length !== 1) {
    throw new AppError(
      'EXPORT_ONE_STATEMENT',
      'Exporteer één SELECT tegelijk.',
      'Het resultaat van een script met meerdere statements kan niet worden geëxporteerd.',
    );
  }
  const only = statements[0]!.sql;
  if (classify(only, dialect).kind !== 'read') {
    throw new AppError(
      'EXPORT_NOT_READ',
      'Alleen het resultaat van een SELECT kan worden geëxporteerd.',
    );
  }
  return only;
}

export function cancelledExport(): AppError {
  return new AppError('CANCELLED', 'Export gestopt.');
}

/**
 * CREATE TABLE rebuilt from column metadata (PostgreSQL, SQL Server): columns with type,
 * NOT NULL and DEFAULT, and the primary key. Indexes, foreign keys and triggers are not included.
 */
export function ddlFromColumns(
  database: string,
  table: string,
  columns: ColumnInfo[],
  dialect: DbType,
): string {
  const q = (n: string) => quoteIdent(n, dialect);
  const lines = columns.map((c) => {
    let line = `  ${q(c.name)} ${c.type}`;
    if (/identity/i.test(c.extra) && dialect === 'mssql') line += ' IDENTITY(1,1)';
    if (/identity/i.test(c.extra) && dialect === 'postgres')
      line += ' GENERATED BY DEFAULT AS IDENTITY';
    if (!c.nullable) line += ' NOT NULL';
    if (c.defaultValue !== null && !/identity/i.test(c.extra)) line += ` DEFAULT ${c.defaultValue}`;
    return line;
  });
  const pk = columns.filter((c) => c.key === 'primary').map((c) => q(c.name));
  if (pk.length) lines.push(`  PRIMARY KEY (${pk.join(', ')})`);
  return `CREATE TABLE ${qualifiedName(database, table, dialect)} (\n${lines.join(',\n')}\n)`;
}

/**
 * The result for a statement that was not run because the user stopped the script. Stopping
 * kills the running statement, but between two statements there is nothing to kill: the editor
 * checks this flag before each one, so Stop always ends the script.
 */
export function stoppedResult(index: number, sql: string): StatementResult {
  return {
    kind: 'error',
    index,
    sql,
    durationMs: 0,
    error: { code: 'CANCELLED', message: 'Gestopt.' },
  };
}

/** One column pair of a foreign key, as the metadata queries return them. */
export interface ForeignKeyRow {
  name: string;
  database: string;
  table: string;
  column: string;
  refDatabase: string;
  refTable: string;
  refColumn: string;
}

/** Rows per column (in key order) to keys with their column lists. */
export function groupForeignKeys(rows: ForeignKeyRow[]): ForeignKey[] {
  const keys = new Map<string, ForeignKey>();
  for (const r of rows) {
    const id = `${r.database}\u0000${r.table}\u0000${r.name}`;
    let key = keys.get(id);
    if (!key) {
      key = {
        name: r.name,
        database: r.database,
        table: r.table,
        columns: [],
        refDatabase: r.refDatabase,
        refTable: r.refTable,
        refColumns: [],
      };
      keys.set(id, key);
    }
    key.columns.push(r.column);
    key.refColumns.push(r.refColumn);
  }
  return [...keys.values()];
}

/** Column rows (in table and column order) to the tables of a model. */
export function groupModelTables(
  rows: { table: string; name: string; type: string; primary: boolean }[],
): DatabaseModel['tables'] {
  const tables = new Map<string, DatabaseModel['tables'][number]>();
  for (const r of rows) {
    let t = tables.get(r.table);
    if (!t) tables.set(r.table, (t = { name: r.table, columns: [] }));
    t.columns.push({ name: r.name, type: r.type, primary: r.primary });
  }
  return [...tables.values()];
}
