/**
 * Saving grid changes with foreign key checks off (MySQL/MariaDB): refused without, saved with,
 * and the pooled connection has its checks back on afterwards.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig, DbSession } from './driver';
import { getDriver } from './driver-registry';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe.skipIf(!process.env['MYSQL_TEST_HOST'])('saving with foreign key checks off', () => {
  let session: DbSession;
  const run = (sql: string) => session.runScript('fk-test', { statements: [sql], maxRows: 10 });
  const del = (id: string, disableForeignKeys?: boolean) =>
    session.applyChanges('app_dev', 'fk_parent', {
      primaryKey: ['id'],
      deletes: [{ key: { id } }],
      updates: [],
      inserts: [],
      ...(disableForeignKeys && { disableForeignKeys }),
    });

  beforeAll(async () => {
    session = await getDriver('mysql').open({
      type: 'mysql',
      host: process.env['MYSQL_TEST_HOST']!,
      port: Number(process.env['MYSQL_TEST_PORT'] ?? 3306),
      user: 'dbv_admin',
      password: 'admin123',
      database: 'app_dev',
      ssl: false,
      allowSelfSigned: true,
      readOnly: false,
    } as ConnectionConfig);
    await run('DROP TABLE IF EXISTS app_dev.fk_child');
    await run('DROP TABLE IF EXISTS app_dev.fk_parent');
    await run('CREATE TABLE app_dev.fk_parent (id int PRIMARY KEY)');
    await run(
      'CREATE TABLE app_dev.fk_child (id int PRIMARY KEY, p int, FOREIGN KEY (p) REFERENCES app_dev.fk_parent (id))',
    );
    await run('INSERT INTO app_dev.fk_parent VALUES (1), (2)');
    await run('INSERT INTO app_dev.fk_child VALUES (10, 1), (20, 2)');
  });
  afterAll(async () => {
    await run('DROP TABLE IF EXISTS app_dev.fk_child').catch(() => undefined);
    await run('DROP TABLE IF EXISTS app_dev.fk_parent').catch(() => undefined);
    await session.closeEditor('fk-test').catch(() => undefined);
    await session.close();
  });

  it('refuses a referenced row, and says how to go on', async () => {
    const err = await del('1').catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'ER_ROW_IS_REFERENCED_2' });
    expect((err as { hint: string }).hint).toMatch(/foreign key checks uit/);
  });

  it('deletes it with the checks off, and switches them back on', async () => {
    expect(await del('1', true)).toEqual({ deleted: 1, updated: 0, inserted: 0 });
    // Every pooled connection still refuses: the setting did not leak.
    for (let i = 0; i < 5; i++) {
      await expect(del('2')).rejects.toMatchObject({ code: 'ER_ROW_IS_REFERENCED_2' });
    }
  });
});
