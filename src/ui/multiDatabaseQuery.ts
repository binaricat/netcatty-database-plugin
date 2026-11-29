import type { QueryResultSet, RelationalDriver } from '../drivers/types';

/** Restore the driver context even when a database switch or query fails. */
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
  try {
    for (const database of databases) {
      if (driver.switchDatabase && database !== activeDatabase) {
        switchFailed = true;
        await driver.switchDatabase(database);
        activeDatabase = database;
        switchFailed = false;
      }
      const res = await driver.query(sql, { database });
      results.push(...res.results.map((r) => ({ ...r, sql: `[${database}] ${r.sql}` })));
      messages.push(`[${database}] ${res.results.length} result set(s) in ${res.totalExecutionMs} ms`);
    }
    return { results, messages };
  } finally {
    if (driver.switchDatabase && originalDatabase && (switchFailed || activeDatabase !== originalDatabase)) {
      await driver.switchDatabase(originalDatabase);
    }
  }
}
