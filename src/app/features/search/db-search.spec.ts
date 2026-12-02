import { TestBed } from '@angular/core/testing';
import type { RunRequest } from '../../../../shared/models';
import { DB_API } from '../../core/db-api';
import { fakeDbApi, PROFILE } from '../../testing/fake-db-api';
import { ConnectionsStore } from '../connections/connections.store';
import { SchemaStore } from '../schema/schema.store';
import { DbSearch } from './db-search';

async function setup(counts: Record<string, (string | null)[]> = {}) {
  const runs: RunRequest[] = [];
  const api = fakeDbApi({
    runScript: async (_id, _tab, request) => {
      runs.push(request);
      const table = /FROM `app_dev`\.`(\w+)`/.exec(request.statements[0]!)?.[1] ?? '';
      return {
        ok: true,
        data: {
          database: null,
          results: [
            {
              kind: 'rows',
              columns: [],
              rows: [counts[table] ?? [null]],
              truncated: false,
              ms: 1,
            } as never,
          ],
        },
      };
    },
  });
  TestBed.configureTestingModule({ providers: [{ provide: DB_API, useValue: api }] });
  const connections = TestBed.inject(ConnectionsStore);
  await connections.init();
  await connections.connect(PROFILE.id);
  const fixture = TestBed.createComponent(DbSearch);
  fixture.componentRef.setInput('connectionId', PROFILE.id);
  const el = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await fixture.whenStable();
      await new Promise((r) => setTimeout(r));
    }
  };
  await settle();
  const type = async (text: string) => {
    const input = el.querySelector<HTMLInputElement>('.ds-input')!;
    input.value = text;
    input.dispatchEvent(new Event('input'));
    await settle();
  };
  const submit = async () => {
    el.querySelector<HTMLButtonElement>('button[type=submit]')!.click();
    await settle();
  };
  return { el, runs, type, submit, settle, schema: TestBed.inject(SchemaStore) };
}

describe('DbSearch', () => {
  it('searches only text columns, and lists the hits per column', async () => {
    const { el, runs, type, submit } = await setup({ customers: ['3', '3', null] });
    await type('jan');
    await submit();
    // orders has no text columns: not searched.
    expect(runs).toHaveLength(1);
    expect(runs[0]!.statements[0]).toContain('`email` LIKE');
    expect(runs[0]!.statements[0]).not.toContain('`id`');
    const rows = [...el.querySelectorAll('.ds-table tbody tr')].map((r) => r.textContent);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('customers');
    expect(rows[0]).toContain('email');
    expect(rows[0]).toContain('3');
    expect(el.querySelector('.ds-summary')?.textContent).toContain('1 tabel met 3 rijen');
    expect(el.querySelector('.ds-summary')?.textContent).toContain('1 tabel heeft geen');
  });

  it('adds numbers when asked', async () => {
    const { el, runs, type, submit, settle } = await setup();
    el.querySelector<HTMLInputElement>('.ds-all input')!.click();
    await settle();
    await type('42');
    await submit();
    expect(runs).toHaveLength(2);
    expect(el.querySelector('.ds-summary')?.textContent).toContain('Geen rijen');
  });

  it('opens the table filtered on the column', async () => {
    const { el, type, submit, schema } = await setup({ customers: ['2', '2', '1'] });
    await type('jan');
    await submit();
    const buttons = el.querySelectorAll<HTMLButtonElement>('.ds-table .link-btn');
    // Two columns matched: a line for all of them, then one per column.
    expect(buttons).toHaveLength(3);
    buttons[1]!.click();
    const request = schema.whereRequest();
    expect(request?.object.name).toBe('customers');
    expect(request?.where).toBe("`email` LIKE '%jan%' ESCAPE '\\\\'");
    buttons[0]!.click();
    expect(schema.whereRequest()?.where).toBe(
      "(`email` LIKE '%jan%' ESCAPE '\\\\') OR (`status` LIKE '%jan%' ESCAPE '\\\\')",
    );
  });
});
