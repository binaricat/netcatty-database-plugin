import type { QueryResultSet, RelationalDriver } from '../drivers/types';

export class MultiDatabaseQueryError extends Error {
  readonly results: QueryResultSet[];
  readonly messages: string[];
  readonly failedDatabase?: string;

  constructor(
    message: string,
    opts: {
      results: QueryResultSet[];
      messages: string[];
      failedDatabase?: string;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = 'MultiDatabaseQueryError';
    this.results = opts.results;
    this.messages = opts.messages;
    this.failedDatabase = opts.failedDatabase;
    if (opts.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = opts.cause;
    }
  }
}

/** Restore the driver context unconditionally after running user SQL, and retain completed targets on failure. */
export async function executeMultiDatabaseQuery(
  driver: RelationalDriver,
  sql: string,
  databases: readonly string[],
  originalDatabase: string,
): Promise<{ results: QueryResultSet[]; messages: string[] }> {
  const results: QueryResultSet[] = [];
  const messages: string[] = [];
  let activeDatabase = originalDatabase;
  let switchFailed = false;
  let queryRan = false;
  let failedDatabase: string | undefined;
  let primaryError: unknown = null;

  try {
    for (const database of databases) {
      failedDatabase = database;
      if (driver.switchDatabase && (queryRan || database !== activeDatabase)) {
        switchFailed = true;
        await driver.switchDatabase(database);
        activeDatabase = database;
        switchFailed = false;
      }
      queryRan = true;
      const res = await driver.query(sql, { database });
      results.push(...res.results.map((r) => ({ ...r, sql: `[${database}] ${r.sql}` })));
      messages.push(`[${database}] ${res.results.length} result set(s) in ${res.totalExecutionMs} ms`);
    }
    failedDatabase = undefined;
  } catch (err) {
    primaryError = err;
  }

  let restoreError: unknown = null;
  if (driver.switchDatabase && originalDatabase && (switchFailed || queryRan || activeDatabase !== originalDatabase)) {
    try {
      await driver.switchDatabase(originalDatabase);
    } catch (err) {
      restoreError = err;
    }
  }

  if (primaryError !== null) {
    const primaryMsg = primaryError instanceof Error ? primaryError.message : String(primaryError);
    const prefix = failedDatabase ? `[${failedDatabase}] ` : '';
    const restoreSuffix = restoreError !== null
      ? ` (and failed to restore database ${originalDatabase}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)})`
      : '';
    throw new MultiDatabaseQueryError(`${prefix}${primaryMsg}${restoreSuffix}`, {
      results,
      messages,
      failedDatabase,
      cause: primaryError,
    });
  }
  if (restoreError !== null) {
    const restoreMsg = restoreError instanceof Error ? restoreError.message : String(restoreError);
    throw new MultiDatabaseQueryError(`Failed to restore database ${originalDatabase}: ${restoreMsg}`, {
      results,
      messages,
      cause: restoreError,
    });
  }

  return { results, messages };
}
