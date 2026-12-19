import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderSemantic } from './_semanticTestHelper';
import type { JsonValue, PluginContext } from '@netcatty/plugin-sdk';
import { makeDefaultConnection } from '../src/ui/sessionManager';
import { WorkbenchStorage } from '../src/ui/storage';
import { createUiTranslator } from '../src/ui/i18n';
import { exportConnectionsJson } from '../src/ui/connectionTransfer';
import { SqliteDriver } from '../src/drivers/sqliteDriver';
import type { ActiveSession, SavedConnection, TableDataTabState } from '../src/ui/types';

// @remote-dom/core references browser DOM base classes when TableDataTab loads in Node SSR tests.
const g = globalThis as Record<string, unknown>;
for (const name of ['HTMLElement', 'Element', 'Node', 'MutationObserver', 'DocumentFragment', 'Text', 'Comment']) {
  if (typeof g[name] === 'undefined') g[name] = class {};
}

const { TableDataTab } = await import('../src/ui/components/TableDataTab');

test('Sub-issue A: TableDataTab closed Distinct Values popover does not eagerly emit reordered keyed button lists', () => {
  const conn = makeDefaultConnection('sqlite');
  const session: ActiveSession = {
    connectionId: conn.id,
    connection: conn,
    driver: new SqliteDriver(),
    family: 'sqlite',
    info: { engine: 'sqlite', family: 'sqlite', serverVersion: 'SQLite 3.46', database: 'main', tlsActive: false, latencyMs: 1 },
    databases: [{ name: 'main' }],
    activeDatabase: 'main',
    schemas: [{ name: 'main' }],
    activeSchema: 'main',
    objectsBySchema: {},
    mongoCollectionsByDb: {},
  };
  const tab: TableDataTabState = {
    id: 't-table',
    connectionId: conn.id,
    kind: 'table',
    title: 'customers',
    database: 'main',
    schema: 'main',
    table: 'customers',
    structure: null,
    page: 1,
    pageSize: 200,
    totalRows: 3,
    totalEstimated: false,
    columns: [
      { name: 'id', dataType: 'INTEGER', isPrimaryKey: true, nullable: false },
      { name: 'email', dataType: 'TEXT', isPrimaryKey: false, nullable: false },
    ],
    rows: [
      [1, 'ada@example.com'],
      [2, 'lin@example.com'],
      [3, 'grace@example.com'],
    ],
    whereClause: '',
    appliedWhere: '',
    filterRules: [],
    showFilterBuilder: false,
    hiddenColumns: [],
    sort: null,
    executionMs: 1,
    sql: 'SELECT * FROM "customers"',
    dirtyCells: {},
    deletedRowIndices: [],
    insertedRows: [],
    selectedRowIndices: [],
    undoStack: [],
    redoStack: [],
    dirty: false,
    loading: false,
  };
  const rendered = renderSemantic(
    React.createElement(TableDataTab, {
      tab,
      session,
      t: createUiTranslator('en'),
      onUpdateTab() {},
      onReload() {},
      onOpenStructure() {},
      onOpenImport() {},
      onExportData() {},
      onPreviewChanges() {},
      onCommitChanges() {},
      onDiscardChanges() {},
      onInspectCell() {},
      onCopyText() {},
      onCopyRowAsSql() {},
      onOpenContextMenu() {},
    }),
  );
  // While the Distinct Values popover is closed, no distinct-value buttons should be mounted in the semantic tree.
  const distinctPopovers = rendered.findAll('Popover').filter((p) => p.props.open === true);
  assert.equal(distinctPopovers.length, 0);
  assert.equal(rendered.text.includes('ada@example.com'), false);
});

test('Sub-issue B: WorkbenchStorage preserves durable sqliteFileBindingToken while stripping ephemeral handleId and keeping export clean', async () => {
  const kv = new Map<string, JsonValue>();
  const mockCtx = {
    storage: {
      get: async (k: string) => kv.get(k),
      set: async (k: string, v: JsonValue) => {
        kv.set(k, v);
      },
      delete: async (k: string) => {
        kv.delete(k);
      },
    },
  } as unknown as PluginContext;

  const storage = new WorkbenchStorage(mockCtx);
  const conn = makeDefaultConnection('sqlite') as SavedConnection & { sqliteFileBindingToken?: string };
  conn.sqliteMode = 'file';
  conn.sqliteFileName = 'demo_orders.backup';
  conn.sqliteFileHandleId = 'ephemeral-runtime-handle';
  conn.sqliteFileBindingToken = 'fb_opaque_durable_token';

  await storage.saveConnections([conn]);
  const loaded = (await storage.loadConnections()) as Array<SavedConnection & { sqliteFileBindingToken?: string }>;
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].sqliteFileName, 'demo_orders.backup');
  assert.equal(loaded[0].sqliteFileHandleId, undefined);
  assert.equal(loaded[0].sqliteFileBindingToken, 'fb_opaque_durable_token');

  const exported = exportConnectionsJson([loaded[0]]);
  assert.equal(exported.includes('fb_opaque_durable_token'), false);
  assert.equal(exported.includes('ephemeral-runtime-handle'), false);
});

test('Sub-issue B: resolveLocalSqliteSource recovers across view close (runtime cache) and restart (durable binding), or signals needs-relink clearly', async () => {
  const {
    SQLITE_FILE_FILTERS,
    cacheSqliteRuntimeFile,
    clearSqliteRuntimeCache,
    deriveSqliteConnectionName,
    resetAllSqliteRuntimeCacheForTest,
    resolveLocalSqliteSource,
    tryBindSqliteFileHandle,
  } = await import('../src/ui/sqliteFileStore');

  assert.equal(deriveSqliteConnectionName('demo_orders.backup'), 'demo_orders');
  assert.ok(SQLITE_FILE_FILTERS.some((f) => f.extensions.includes('*')));
  assert.ok(SQLITE_FILE_FILTERS.some((f) => f.extensions.includes('backup')));

  resetAllSqliteRuntimeCacheForTest();
  const initialBytes = new Uint8Array([1, 2, 3, 4]);
  const updatedBytes = new Uint8Array([5, 6, 7, 8]);
  const conn: SavedConnection = {
    ...makeDefaultConnection('sqlite'),
    id: 'conn-sqlite-file',
    sqliteMode: 'file',
    sqliteFileName: 'demo_orders.backup',
    sqliteFileHandleId: 'h-1',
    sqliteFileBindingToken: 'fb_token_1',
  };

  // 1) Active handle read succeeds and refreshes runtime cache
  const readCalls: string[] = [];
  const runtimeUi = {
    async readFileHandle(handleId: string) {
      readCalls.push(handleId);
      return updatedBytes;
    },
    async bindFileHandle(handleId: string) {
      return { bindingToken: `bound-${handleId}`, name: 'demo_orders.backup' };
    },
  } as unknown as PluginContext['ui'];
  const bound = await tryBindSqliteFileHandle(runtimeUi, 'h-1');
  assert.equal(bound, 'bound-h-1');

  const viaHandle = await resolveLocalSqliteSource(runtimeUi, conn);
  assert.equal(viaHandle.kind, 'ready');
  if (viaHandle.kind === 'ready') {
    assert.deepEqual(viaHandle.bytes, updatedBytes);
    assert.equal(viaHandle.handleId, 'h-1');
  }
  assert.deepEqual(readCalls, ['h-1']);

  // 2) View closes & reopens in same runtime without handleId -> recovers cached bytes from runtime cache
  const viewRemountUi = {
    async readFileHandle() {
      throw new Error('handle expired');
    },
  } as unknown as PluginContext['ui'];
  cacheSqliteRuntimeFile(conn.id, { bytes: initialBytes, handleId: 'h-expired' });
  const viaRuntimeCache = await resolveLocalSqliteSource(viewRemountUi, { ...conn, sqliteFileHandleId: undefined });
  assert.equal(viaRuntimeCache.kind, 'ready');
  if (viaRuntimeCache.kind === 'ready') {
    assert.deepEqual(viaRuntimeCache.bytes, initialBytes);
  }

  // 3) Full runtime/app restart (runtime cache empty, handleId gone) -> reopens seamlessly via durable binding token
  resetAllSqliteRuntimeCacheForTest();
  const restartUi = {
    async reopenFileHandle(token: string) {
      assert.equal(token, 'fb_token_1');
      return {
        found: true as const,
        name: 'demo_orders.backup',
        size: updatedBytes.byteLength,
        handleId: 'h-new-after-restart',
        data: updatedBytes,
      };
    },
  } as unknown as PluginContext['ui'];
  const viaBinding = await resolveLocalSqliteSource(restartUi, { ...conn, sqliteFileHandleId: undefined });
  assert.equal(viaBinding.kind, 'ready');
  if (viaBinding.kind === 'ready') {
    assert.deepEqual(viaBinding.bytes, updatedBytes);
    assert.equal(viaBinding.handleId, 'h-new-after-restart');
    assert.equal(viaBinding.name, 'demo_orders.backup');
  }

  // 4) Deleted/moved file returns { kind: 'needs-relink', reason: 'missing-or-moved' }
  clearSqliteRuntimeCache(conn.id);
  const missingUi = {
    async reopenFileHandle() {
      return { found: false as const };
    },
  } as unknown as PluginContext['ui'];
  const missing = await resolveLocalSqliteSource(missingUi, { ...conn, sqliteFileHandleId: undefined });
  assert.deepEqual(missing, { kind: 'needs-relink', reason: 'missing-or-moved' });

  // 5) Legacy connection without binding token on older host returns 'ephemeral-expired'
  const legacy = await resolveLocalSqliteSource({} as unknown as PluginContext['ui'], {
    ...conn,
    sqliteFileHandleId: undefined,
    sqliteFileBindingToken: undefined,
  });
  assert.deepEqual(legacy, { kind: 'needs-relink', reason: 'ephemeral-expired' });
});
