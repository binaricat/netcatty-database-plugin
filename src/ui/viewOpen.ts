/**
 * Runtime feature-detected wrapper for Netcatty host `context.views.open(...)`
 * (host PR #4567) plus `host-ui.activate` parsing and in-process pending SQLite
 * bytes handoff between the standalone Connection modal and the Database workbench.
 *
 * The bundled `@netcatty/plugin-sdk` (0.1.0-internal.1) does not yet declare
 * `views.open` or `ViewLocation`, so these narrow local types keep type safety
 * without bumping or vendoring a new SDK.
 */

import type { JsonValue, PluginContext, PluginViews } from '@netcatty/plugin-sdk';
import { DATABASE_WORKBENCH_VIEW_ID } from '../ai/databaseAgentTools';
import type { ModalBridge } from './sessionManager';
import type { WorkbenchStorage } from './storage';
import type { SavedConnection } from './types';

export { DATABASE_WORKBENCH_VIEW_ID };

export const STANDALONE_CONNECT_UNAVAILABLE_MESSAGE =
  'Open the Database workbench to connect. Saving is available here.';

export type ViewLocation =
  | 'aside'
  | 'panel'
  | 'tab'
  | 'modal'
  | 'vault-page'
  | 'terminal-sidebar';

export interface PluginViewsOpenRequest {
  viewId: string;
  params?: JsonValue;
}

export interface PluginViewsOpenResult {
  opened: true;
  focused: true;
  location?: ViewLocation;
}

export interface PluginViewsWithOpen extends PluginViews {
  open: (request: PluginViewsOpenRequest) => Promise<PluginViewsOpenResult>;
}

export interface WorkbenchConnectParams {
  [key: string]: JsonValue;
  connectionId: string;
  connect: true;
}

export interface WorkbenchActivateConnectRequest {
  instanceId: string;
  connectionId: string;
  connect: true;
}

export function supportsViewsOpen(
  views: PluginViews | undefined | null,
): views is PluginViewsWithOpen {
  return Boolean(views && typeof (views as Partial<PluginViewsWithOpen>).open === 'function');
}

export function canStandaloneModalConnect(
  views: PluginViews | undefined | null,
  hasBridgeHandler: boolean,
): boolean {
  return supportsViewsOpen(views) || hasBridgeHandler;
}

export async function openPluginView(
  views: PluginViews | undefined | null,
  request: PluginViewsOpenRequest,
): Promise<PluginViewsOpenResult> {
  if (!supportsViewsOpen(views)) {
    throw new Error('Plugin host does not support views.open.');
  }
  return views.open(request);
}

/**
 * Builds the small JSON activation payload for opening/focusing the Database
 * workbench and connecting to a saved connection. Never includes passwords or
 * binary SQLite payloads (params are capped at 16 KiB UTF-8 JSON and secrets
 * stay in encrypted storage).
 */
export function buildWorkbenchConnectParams(connectionId: string): WorkbenchConnectParams {
  return {
    connectionId,
    connect: true,
  };
}

/**
 * Parses a host-delivered `{ kind: "host-ui.activate", instanceId, params? }`
 * message on the workbench view channel. Returns a normalized connect request
 * only when `params.connect === true` and `params.connectionId` is a non-empty string.
 */
export function parseWorkbenchActivateMessage(
  message: unknown,
): WorkbenchActivateConnectRequest | null {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  const rec = message as Record<string, unknown>;
  if (rec.kind !== 'host-ui.activate') return null;
  if (typeof rec.instanceId !== 'string') return null;
  const params = rec.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const paramRec = params as Record<string, unknown>;
  if (paramRec.connect !== true) return null;
  if (typeof paramRec.connectionId !== 'string' || paramRec.connectionId.length === 0) return null;
  return {
    instanceId: rec.instanceId,
    connectionId: paramRec.connectionId,
    connect: true,
  };
}

const pendingSqliteBytesByConnectionId = new Map<string, Uint8Array>();

export function stashPendingSqliteBytes(connectionId: string, bytes: Uint8Array): void {
  pendingSqliteBytesByConnectionId.set(connectionId, bytes);
}

export function takePendingSqliteBytes(connectionId: string): Uint8Array | undefined {
  const bytes = pendingSqliteBytesByConnectionId.get(connectionId);
  if (bytes !== undefined) {
    pendingSqliteBytesByConnectionId.delete(connectionId);
  }
  return bytes;
}

export function clearPendingSqliteBytes(connectionId?: string): void {
  if (connectionId === undefined) {
    pendingSqliteBytesByConnectionId.clear();
  } else {
    pendingSqliteBytesByConnectionId.delete(connectionId);
  }
}

async function persistConnectionToStorage(
  storage: WorkbenchStorage,
  conn: SavedConnection,
  password: string | undefined,
): Promise<SavedConnection> {
  const existing = await storage.loadConnections();
  let hasPassword = conn.hasPassword;
  if (password !== undefined) {
    hasPassword = await storage.savePassword(conn.id, password);
  }
  const saved: SavedConnection = { ...conn, hasPassword };
  await storage.saveConnections(
    existing.some((c) => c.id === conn.id)
      ? existing.map((c) => (c.id === conn.id ? saved : c))
      : [...existing, saved],
  );
  return saved;
}

export interface SaveStandaloneModalOptions {
  context: PluginContext;
  storage: WorkbenchStorage;
  modalBridge: ModalBridge;
  t: (key: string) => string;
  conn: SavedConnection;
  password: string | undefined;
  connectNow: boolean;
  sqliteBytes?: Uint8Array;
}

/**
 * Handles Save and Save & Connect from the standalone connection modal:
 * - Save-only (`connectNow === false`): preserves existing bridge-or-storage behavior.
 * - Save & Connect (`connectNow === true`):
 *   1. If `context.views.open` is available, saves to storage (connection + password),
 *      stashes any `sqliteBytes` in memory (never in params), and opens/focuses the
 *      workbench with `{ connectionId, connect: true }`.
 *   2. Else if an in-process `modalBridge` save handler is present (older host with
 *      workbench already mounted), falls back to `modalBridge.requestSaveAndConnect`.
 *   3. Else throws the honest standalone-modal error.
 */
export async function saveStandaloneModalConnection({
  context,
  storage,
  modalBridge,
  t,
  conn,
  password,
  connectNow,
  sqliteBytes,
}: SaveStandaloneModalOptions): Promise<void> {
  if (!connectNow) {
    if (modalBridge.hasSaveHandler()) {
      await modalBridge.requestSaveAndConnect(conn, password, false, sqliteBytes);
    } else {
      await persistConnectionToStorage(storage, conn, password);
    }
    return;
  }

  if (supportsViewsOpen(context.views)) {
    const saved = await persistConnectionToStorage(storage, conn, password);
    if (sqliteBytes) {
      stashPendingSqliteBytes(saved.id, sqliteBytes);
    }
    try {
      await openPluginView(context.views, {
        viewId: DATABASE_WORKBENCH_VIEW_ID,
        params: buildWorkbenchConnectParams(saved.id),
      });
    } catch (err) {
      if (sqliteBytes) {
        clearPendingSqliteBytes(saved.id);
      }
      throw err;
    }
    return;
  }

  if (modalBridge.hasSaveHandler()) {
    await modalBridge.requestSaveAndConnect(conn, password, true, sqliteBytes);
    return;
  }

  throw new Error(t(STANDALONE_CONNECT_UNAVAILABLE_MESSAGE));
}
