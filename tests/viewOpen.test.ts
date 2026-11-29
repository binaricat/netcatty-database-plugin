import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { PluginViews } from '@netcatty/plugin-sdk';
import { createModalBridge } from '../src/ui/sessionManager';
import type { SavedConnection } from '../src/ui/types';
import type { WorkbenchStorage } from '../src/ui/storage';
import {
  DATABASE_WORKBENCH_VIEW_ID,
  STANDALONE_CONNECT_UNAVAILABLE_MESSAGE,
  buildWorkbenchConnectParams,
  canStandaloneModalConnect,
  clearPendingSqliteBytes,
  parseWorkbenchActivateMessage,
  saveStandaloneModalConnection,
  stashPendingSqliteBytes,
  supportsViewsOpen,
  takePendingSqliteBytes,
} from '../src/ui/viewOpen';

function sampleConnection(id = 'conn-1'): SavedConnection {
  return {
    id,
    name: 'Primary',
    engine: 'postgres',
    hasPassword: false,
  } as SavedConnection;
}

function memoryStorage(initial: SavedConnection[] = []): WorkbenchStorage {
  const state = {
    connections: [...initial],
    passwords: new Map<string, string>(),
  };
  return {
    loadConnections: async () => [...state.connections],
    saveConnections: async (next: SavedConnection[]) => {
      state.connections = [...next];
    },
    savePassword: async (id: string, password: string) => {
      state.passwords.set(id, password);
      return true;
    },
    readPassword: async (id: string) => state.passwords.get(id),
  } as unknown as WorkbenchStorage;
}

test('canStandaloneModalConnect is true when views.open exists even without a bridge handler', () => {
  const views = { open: async () => ({ opened: true as const, focused: true as const }) } as unknown as PluginViews;
  assert.equal(supportsViewsOpen(views), true);
  assert.equal(canStandaloneModalConnect(views, false), true);
  assert.equal(canStandaloneModalConnect({} as PluginViews, false), false);
  assert.equal(canStandaloneModalConnect({} as PluginViews, true), true);
  assert.equal(canStandaloneModalConnect(undefined, false), false);
});

test('buildWorkbenchConnectParams is a small JSON payload with only connectionId and connect', () => {
  const params = buildWorkbenchConnectParams('conn-1');
  assert.deepEqual(params, { connectionId: 'conn-1', connect: true });
  assert.equal('password' in params, false);
  assert.equal('sqliteBytes' in params, false);
  assert.ok(JSON.stringify(params).length < 16 * 1024);
});

test('parseWorkbenchActivateMessage accepts only a connect activation for a saved connection', () => {
  assert.equal(parseWorkbenchActivateMessage(null), null);
  assert.equal(parseWorkbenchActivateMessage({ kind: 'other', instanceId: 'i1' }), null);
  assert.equal(
    parseWorkbenchActivateMessage({ kind: 'host-ui.activate', instanceId: 'i1', params: { connect: true } }),
    null,
  );
  assert.deepEqual(
    parseWorkbenchActivateMessage({
      kind: 'host-ui.activate',
      instanceId: 'inst-1',
      params: { connectionId: 'conn-1', connect: true },
    }),
    { instanceId: 'inst-1', connectionId: 'conn-1', connect: true },
  );
});

test('pending SQLite bytes are stashed in memory and are never part of view params', () => {
  clearPendingSqliteBytes();
  const bytes = new Uint8Array([1, 2, 3]);
  stashPendingSqliteBytes('conn-1', bytes);
  assert.deepEqual(buildWorkbenchConnectParams('conn-1'), { connectionId: 'conn-1', connect: true });
  assert.equal(takePendingSqliteBytes('conn-missing'), undefined);
  assert.equal(takePendingSqliteBytes('conn-1'), bytes);
  assert.equal(takePendingSqliteBytes('conn-1'), undefined);
});

test('Save & Connect calls views.open with the workbench id after saving, without bytes or passwords in params', async () => {
  const opens: unknown[] = [];
  const views = {
    open: async (request: unknown) => {
      opens.push(request);
      return { opened: true as const, focused: true as const };
    },
  };
  const storage = memoryStorage();
  const bytes = new Uint8Array([9, 8, 7]);
  await saveStandaloneModalConnection({
    context: { views } as never,
    storage,
    modalBridge: createModalBridge(),
    t: (key) => key,
    conn: sampleConnection('conn-1'),
    password: 'secret',
    connectNow: true,
    sqliteBytes: bytes,
  });
  assert.equal(opens.length, 1);
  assert.deepEqual(opens[0], {
    viewId: DATABASE_WORKBENCH_VIEW_ID,
    params: { connectionId: 'conn-1', connect: true },
  });
  const saved = await storage.loadConnections();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, 'conn-1');
  assert.equal(saved[0].hasPassword, true);
  assert.equal((opens[0] as { params: Record<string, unknown> }).params.password, undefined);
  assert.equal((opens[0] as { params: Record<string, unknown> }).params.sqliteBytes, undefined);
  assert.equal(takePendingSqliteBytes('conn-1'), bytes);
});

test('Save & Connect stays honest when the host has no views.open and no mounted workbench handler', async () => {
  await assert.rejects(
    () =>
      saveStandaloneModalConnection({
        context: { views: {} } as never,
        storage: memoryStorage(),
        modalBridge: createModalBridge(),
        t: (key) => key,
        conn: sampleConnection(),
        password: undefined,
        connectNow: true,
      }),
    { message: STANDALONE_CONNECT_UNAVAILABLE_MESSAGE },
  );
});

test('Save & Connect falls back to the in-process workbench handler when views.open is unavailable', async () => {
  const calls: unknown[] = [];
  const bridge = createModalBridge();
  bridge.setSaveHandler(async (conn, password, connectNow, sqliteBytes) => {
    calls.push({ id: conn.id, password, connectNow, hasBytes: sqliteBytes instanceof Uint8Array });
  });
  await saveStandaloneModalConnection({
    context: { views: {} } as never,
    storage: memoryStorage(),
    modalBridge: bridge,
    t: (key) => key,
    conn: sampleConnection('conn-2'),
    password: undefined,
    connectNow: true,
    sqliteBytes: new Uint8Array([4]),
  });
  assert.deepEqual(calls, [{ id: 'conn-2', password: undefined, connectNow: true, hasBytes: true }]);
});

test('activate() does not call views.open at plugin startup', () => {
  const source = readFileSync('src/index.tsx', 'utf8');
  assert.match(source, /activate\(context\)/);
  assert.match(source, /registerHostReactView/);
  assert.doesNotMatch(source, /views\.open\s*\(/);
});
