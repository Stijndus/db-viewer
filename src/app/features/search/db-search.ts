import {
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import {
  anyColumnCondition,
  isSearchable,
  parseSearchCounts,
  SEARCH_MATCHES,
  tableSearchSql,
  type SearchMatch,
} from '../../../../shared/db-search';
import type { DbError } from '../../../../shared/models';
import { DB_API } from '../../core/db-api';
import { ConnectionsStore } from '../connections/connections.store';
import { SchemaStore } from '../schema/schema.store';
import { WorkspaceStore } from '../workspace/workspace.store';

interface Hit {
  table: string;
  columns: { column: string; count: number }[];
  total: number;
}

let nextId = 0;

/**
 * Search a whole database for a value: table by table, a count per column of the rows that match.
 * A hit opens the table filtered on that column. Only reads; it can be stopped between tables and
 * during one.
 */
@Component({
  selector: 'app-db-search',
  templateUrl: './db-search.html',
})
export class DbSearch {
  readonly connectionId = input.required<string>();

  private readonly api = inject(DB_API);
  private readonly connections = inject(ConnectionsStore);
  protected readonly schema = inject(SchemaStore);
  private readonly ws = inject(WorkspaceStore);
  private readonly termInput = viewChild<ElementRef<HTMLInputElement>>('termEl');

  protected readonly matches = SEARCH_MATCHES;
  protected readonly database = signal('');
  protected readonly term = signal('');
  protected readonly match = signal<SearchMatch>('contains');
  protected readonly all = signal(false);

  protected readonly running = signal(false);
  protected readonly progress = signal<{ done: number; total: number; table: string } | null>(null);
  protected readonly hits = signal<Hit[]>([]);
  protected readonly failed = signal<{ table: string; message: string }[]>([]);
  protected readonly error = signal<DbError | null>(null);
  /** What the shown results are for; set when a search starts. */
  protected readonly searched = signal<{
    database: string;
    term: string;
    match: SearchMatch;
    tables: number;
    skipped: number;
    stopped: boolean;
    ms: number;
  } | null>(null);
  private stop = false;
  private readonly tabId = `db-search-${++nextId}-${Date.now().toString(36)}`;

  private readonly profile = computed(
    () => this.connections.connections().find((c) => c.id === this.connectionId()) ?? null,
  );
  protected readonly dialect = computed(() => this.profile()?.type ?? 'mysql');
  /** The databases to choose from (system databases only when the tree shows them). */
  protected readonly databases = computed(() => {
    const state = this.schema.databases(this.connectionId());
    if (state?.status !== 'loaded') return [];
    return state.data.filter((d) => !d.system || this.schema.showSystem()).map((d) => d.name);
  });
  protected readonly totalRows = computed(() => this.hits().reduce((n, h) => n + h.total, 0));

  constructor() {
    // The database: the one asked for (tree menu), else the profile's own, else the first.
    effect(() => {
      const names = this.databases();
      const request = this.ws.searchRequest();
      untracked(() => {
        const conn = this.connectionId();
        if (request?.connectionId === conn && names.includes(request.database)) {
          this.database.set(request.database);
          this.ws.searchRequest.set(null);
          queueMicrotask(() => this.focusTerm());
          return;
        }
        if (names.includes(this.database())) return;
        const p = this.profile();
        const preferred = [
          p?.type === 'sqlite' ? 'main' : (p?.database ?? ''),
          p?.type === 'postgres' ? 'public' : p?.type === 'mssql' ? 'dbo' : '',
        ].find((d) => d && names.includes(d));
        this.database.set(preferred ?? names[0] ?? '');
      });
    });
    effect(() => {
      const conn = this.connectionId();
      untracked(() => {
        if (!this.schema.databases(conn)) void this.schema.loadDatabases(conn);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      this.stop = true;
      void this.api.cancelScript(this.connectionId(), this.tabId);
      void this.api.closeEditor(this.connectionId(), this.tabId);
    });
    queueMicrotask(() => this.focusTerm());
  }

  protected focusTerm(): void {
    this.termInput()?.nativeElement.focus();
  }

  protected async search(): Promise<void> {
    const term = this.term();
    const database = this.database();
    if (!term || !database || this.running()) return;
    const conn = this.connectionId();
    const dialect = this.dialect();
    const match = this.match();
    const all = this.all();
    this.stop = false;
    this.running.set(true);
    this.error.set(null);
    this.hits.set([]);
    this.failed.set([]);
    this.progress.set({ done: 0, total: 0, table: '' });
    const started = performance.now();
    const model = await this.api.databaseModel(conn, database);
    if (!model.ok) {
      this.error.set(model.error);
      this.running.set(false);
      this.progress.set(null);
      return;
    }
    const tables = model.data.tables
      .map((t) => ({
        name: t.name,
        columns: t.columns.filter((c) => isSearchable(c.type, dialect, all)).map((c) => c.name),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const searchable = tables.filter((t) => t.columns.length > 0);
    this.searched.set({
      database,
      term,
      match,
      tables: searchable.length,
      skipped: tables.length - searchable.length,
      stopped: false,
      ms: 0,
    });
    let done = 0;
    for (const table of searchable) {
      if (this.stop) break;
      this.progress.set({ done, total: searchable.length, table: table.name });
      const sql = tableSearchSql(dialect, database, table.name, table.columns, term, match);
      const result = await this.api.runScript(conn, this.tabId, {
        statements: [sql],
        maxRows: 1,
      });
      if (this.stop) break;
      const r = result.ok ? result.data.results[0] : undefined;
      if (!result.ok || r?.kind === 'error') {
        const message = !result.ok
          ? result.error.message
          : r?.kind === 'error'
            ? r.error.message
            : '';
        this.failed.update((f) => [...f, { table: table.name, message }]);
      } else if (r?.kind === 'rows') {
        const { rows, columns } = parseSearchCounts(table.columns, r.rows[0]);
        if (columns.length) {
          this.hits.update((h) => [...h, { table: table.name, columns, total: rows }]);
        }
      }
      done++;
    }
    this.searched.update((s) => s && { ...s, stopped: this.stop, ms: performance.now() - started });
    this.progress.set(null);
    this.running.set(false);
  }

  protected cancel(): void {
    if (!this.running()) return;
    this.stop = true;
    void this.api.cancelScript(this.connectionId(), this.tabId);
  }

  protected onKey(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      void this.search();
    } else if (event.key === 'Escape' && this.running()) {
      event.preventDefault();
      this.cancel();
    }
  }

  /** The table, filtered to the rows where one of these columns matches. */
  protected open(table: string, columns: string[]): void {
    const s = this.searched();
    if (!s) return;
    void this.schema.openFiltered(
      { connectionId: this.connectionId(), database: s.database, name: table, kind: 'table' },
      anyColumnCondition(columns, s.term, s.match, this.dialect()),
    );
  }

  protected columnNames(hit: Hit): string[] {
    return hit.columns.map((c) => c.column);
  }

  protected matchLabel(match: SearchMatch): string {
    return SEARCH_MATCHES.find((m) => m.match === match)?.label ?? '';
  }

  protected seconds(ms: number): string {
    return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
  }
}
