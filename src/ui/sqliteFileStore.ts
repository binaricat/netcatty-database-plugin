import type { PluginContext, PluginFileDialogFilter } from '@netcatty/plugin-sdk';
import type { SavedConnection } from './types';

export const SQLITE_FILE_FILTERS: PluginFileDialogFilter[] = [
  { name: 'SQLite Database', extensions: ['sqlite', 'sqlite3', 'db', 's3db', 'backup'] },
  { name: 'All Files', extensions: ['*'] },
];

export interface SqliteRuntimeCacheEntry {
  bytes?: Uint8Array;
  handleId?: string;
}

const runtimeSqliteCache = new Map<string, SqliteRuntimeCacheEntry>();

export function cacheSqliteRuntimeFile(connectionId: string, entry: SqliteRuntimeCacheEntry): void {
  const prev = runtimeSqliteCache.get(connectionId);
  runtimeSqliteCache.set(connectionId, {
    bytes: entry.bytes ?? prev?.bytes,
    handleId: entry.handleId ?? prev?.handleId,
  });
}

export function getSqliteRuntimeCache(connectionId: string): SqliteRuntimeCacheEntry | undefined {
  return runtimeSqliteCache.get(connectionId);
}

export function clearSqliteRuntimeCache(connectionId: string): void {
  runtimeSqliteCache.delete(connectionId);
}

export function resetAllSqliteRuntimeCacheForTest(): void {
  runtimeSqliteCache.clear();
}

export function deriveSqliteConnectionName(fileName: string): string {
  return fileName.replace(/\.(sqlite3?|db|s3db|backup)$/i, '') || fileName;
}

export async function tryBindSqliteFileHandle(
  ui: PluginContext['ui'],
  handleId: string | undefined,
): Promise<string | undefined> {
  if (!handleId || typeof ui.bindFileHandle !== 'function') return undefined;
  try {
    const res = await ui.bindFileHandle(handleId);
    return typeof res?.bindingToken === 'string' && res.bindingToken.length > 0 ? res.bindingToken : undefined;
  } catch {
    return undefined;
  }
}

export type ResolveSqliteSourceResult =
  | {
      kind: 'ready';
      bytes: Uint8Array;
      handleId?: string;
      bindingToken?: string;
      name?: string;
    }
  | {
      kind: 'needs-relink';
      reason: 'missing-or-moved' | 'ephemeral-expired';
    };

/**
 * Resolves bytes + live handle for a saved file-backed SQLite connection without prompting:
 * 1) explicit override bytes (from file picker / Create modal)
 * 2) live handle read or in-memory bytes cached across view closes in the active runtime
 * 3) host-owned durable file binding across runtime/app restarts (`ui.reopenFileHandle`)
 */
export async function resolveLocalSqliteSource(
  ui: PluginContext['ui'],
  conn: SavedConnection,
  overrideBytes?: Uint8Array,
): Promise<ResolveSqliteSourceResult> {
  const cached = getSqliteRuntimeCache(conn.id);
  const candidateHandleId = conn.sqliteFileHandleId ?? cached?.handleId;

  if (overrideBytes) {
    cacheSqliteRuntimeFile(conn.id, { bytes: overrideBytes, handleId: candidateHandleId });
    return {
      kind: 'ready',
      bytes: overrideBytes,
      handleId: candidateHandleId,
      bindingToken: conn.sqliteFileBindingToken,
      name: conn.sqliteFileName,
    };
  }

  if (candidateHandleId && typeof ui.readFileHandle === 'function') {
    try {
      const read = await ui.readFileHandle(candidateHandleId, { readAs: 'bytes' });
      const bytes = read instanceof Uint8Array ? read : new Uint8Array(0);
      cacheSqliteRuntimeFile(conn.id, { bytes, handleId: candidateHandleId });
      return {
        kind: 'ready',
        bytes,
        handleId: candidateHandleId,
        bindingToken: conn.sqliteFileBindingToken,
        name: conn.sqliteFileName,
      };
    } catch {
      // Ephemeral handle expired after runtime/host restart; fall through cleanly.
    }
  }

  if (cached?.bytes) {
    return {
      kind: 'ready',
      bytes: cached.bytes,
      handleId: cached.handleId,
      bindingToken: conn.sqliteFileBindingToken,
      name: conn.sqliteFileName,
    };
  }

  let bindingFailed = false;
  if (conn.sqliteFileBindingToken && typeof ui.reopenFileHandle === 'function') {
    try {
      const reopened = await ui.reopenFileHandle(conn.sqliteFileBindingToken, { readAs: 'bytes' });
      if (reopened.found) {
        const bytes = reopened.data instanceof Uint8Array ? reopened.data : new Uint8Array(0);
        cacheSqliteRuntimeFile(conn.id, { bytes, handleId: reopened.handleId });
        return {
          kind: 'ready',
          bytes,
          handleId: reopened.handleId,
          bindingToken: conn.sqliteFileBindingToken,
          name: reopened.name,
        };
      }
      bindingFailed = true;
    } catch {
      bindingFailed = true;
    }
  }

  return {
    kind: 'needs-relink',
    reason: bindingFailed || conn.sqliteFileBindingToken ? 'missing-or-moved' : 'ephemeral-expired',
  };
}
