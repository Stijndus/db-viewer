/**
 * Searching a database on real servers: counts per column, case, special characters, and numbers
 * only when asked.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  isSearchable,
  parseSearchCounts,
  tableSearchSql,
  type SearchMatch,
} from '../../shared/db-search';
import { qualifiedName } from '../../shared/dialect';
import type { DbType } from '../../shared/models';
import type { ConnectionConfig, DbSession } from './driver';
import { getDriver } from './driver-registry';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sqliteFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'dbv-search-')), 's.db');
writeFileSync(sqliteFile, '');

const servers: {
  type: DbType;
  enabled: boolean;
  config: Partial<ConnectionConfig>;
  schema: string;
  text: string;
}[] = [
  {
    type: 'mysql',
    enabled: Boolean(process.env['MYSQL_TEST_HOST']),
    config: {
      host: process.env['MYSQL_TEST_HOST'],
      port: Number(process.env['MYSQL_TEST_PORT'] ?? 3306),
      user: 'dbv_admin',
      password: 'admin123',
      database: 'app_dev',
    },
    schema: 'app_dev',
    text: 'varchar(50)',
  },
  {
    type: 'postgres',
    enabled: Boolean(process.env['PG_TEST_HOST']),
    config: {
      host: process.env['PG_TEST_HOST'],
      port: Number(process.env['PG_TEST_PORT'] ?? 5432),
      user: 'dbv_admin',
      password: 'admin123',
      database: 'app_dev',
    },
    schema: 'public',
    text: 'varchar(50)',
  },
  {
    type: 'mssql',
    enabled: Boolean(process.env['MSSQL_TEST_HOST']),
    config: {
      host: process.env['MSSQL_TEST_HOST'],
      port: Number(process.env['MSSQL_TEST_PORT'] ?? 1433),
      user: 'dbv_admin',
      password: 'Admin123!dbv',
      database: 'app_dev',
    },
    schema: 'dbo',
    text: 'nvarchar(50)',
  },
  {
    type: 'sqlite',
    enabled: true,
    config: { host: '', database: sqliteFile, user: '' },
    schema: 'main',
    text: 'TEXT',
  },
];

for (const server of servers) {
  describe.skipIf(!server.enabled)(`database search on ${server.type}`, () => {
    let session: DbSession;
    const tab = 'db-search-test';
    const t = () => qualifiedName(server.schema, 'search_t', server.type);
    const run = (sql: string) => session.runScript(tab, { statements: [sql], maxRows: 10 });
    const columns = [
      { name: 'id', type: 'int' },
      { name: 'naam', type: server.text },
      { name: 'mail', type: server.text },
    ];
    const search = async (term: string, match: SearchMatch, all = false) => {
      const cols = columns.filter((c) => isSearchable(c.type, server.type, all)).map((c) => c.name);
      const r = (
        await run(tableSearchSql(server.type, server.schema, 'search_t', cols, term, match))
      ).results[0]!;
      if (r.kind === 'error') throw new Error(r.error.message);
      return r.kind === 'rows' ? parseSearchCounts(cols, r.rows[0]).columns : [];
    };

    beforeAll(async () => {
      session = await getDriver(server.type).open({
        type: server.type,
        port: 0,
        password: '',
        ssl: false,
        allowSelfSigned: true,
        readOnly: false,
        ...server.config,
      } as ConnectionConfig);
      await run(`DROP TABLE IF EXISTS ${t()}`);
      await run(
        `CREATE TABLE ${t()} (id int PRIMARY KEY, naam ${server.text}, mail ${server.text})`,
      );
      const n = server.type === 'mssql' ? 'N' : '';
      await run(
        `INSERT INTO ${t()} (id, naam, mail) VALUES (1, ${n}'Jansen', ${n}'jan@voorbeeld.nl'), (2, ${n}'Piet 100%', ${n}'piet@voorbeeld.nl'), (42, ${n}'Klaas_de_Vries', NULL)`,
      );
    });
    afterAll(async () => {
      await run(`DROP TABLE IF EXISTS ${t()}`).catch(() => undefined);
      await session.closeEditor(tab).catch(() => undefined);
      await session.close();
    });

    it('counts matches per column, ignoring case', async () => {
      expect(await search('JAN', 'contains')).toEqual([
        { column: 'naam', count: 1 },
        { column: 'mail', count: 1 },
      ]);
      expect(await search('voorbeeld', 'contains')).toEqual([{ column: 'mail', count: 2 }]);
    });

    it('treats % and _ as plain characters', async () => {
      expect(await search('100%', 'contains')).toEqual([{ column: 'naam', count: 1 }]);
      expect(await search('s_de', 'contains')).toEqual([{ column: 'naam', count: 1 }]);
      expect(await search('a_s', 'contains')).toEqual([]);
    });

    it('matches whole values and beginnings', async () => {
      expect(await search('jansen', 'equals')).toEqual([{ column: 'naam', count: 1 }]);
      expect(await search('Jans', 'equals')).toEqual([]);
      expect(await search('piet@', 'startsWith')).toEqual([{ column: 'mail', count: 1 }]);
    });

    it('counts each matching row once', async () => {
      const cols = ['naam', 'mail'];
      const r = (
        await run(tableSearchSql(server.type, server.schema, 'search_t', cols, 'jan', 'contains'))
      ).results[0]!;
      expect(r.kind === 'rows' && parseSearchCounts(cols, r.rows[0]).rows).toBe(1);
    });

    it('searches numbers only when asked', async () => {
      expect(await search('42', 'equals')).toEqual([]);
      expect(await search('42', 'equals', true)).toEqual([{ column: 'id', count: 1 }]);
    });
  });
}
