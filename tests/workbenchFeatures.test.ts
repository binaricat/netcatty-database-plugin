import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SqliteDriver, buildSqliteTableRebuildDdl, parseSqliteCheckConstraints } from '../src/drivers/sqliteDriver';
import { ClickHouseDriver, parseClickHouseCheckConstraints } from '../src/drivers/clickhouseDriver';
import { CassandraDriver } from '../src/drivers/cassandraDriver';
import { HttpSqlDriver } from '../src/drivers/httpSqlDriver';
import { MssqlDriver } from '../src/drivers/mssqlDriver';
import { MysqlDriver } from '../src/drivers/mysqlDriver';
import { PostgresDriver } from '../src/drivers/postgresDriver';
import { buildAlterTableDdl, buildCreateTableDdl, joinSqlScriptStatements } from '../src/drivers/sqlDialect';
import type { ColumnStructure, RelationalDriver, SchemaSnapshot } from '../src/drivers/types';
import { diffSchemas, diffSourceToTarget, generateSqlDump, loadSchemaSnapshotForDiff } from '../src/sql/schemaDiff';
import { compareTableData, generateDataSyncSql } from '../src/sql/dataCompare';
import { transferTables } from '../src/sql/dataTransfer';
import { evaluateExplainRiskGuard, explainExecutesStatement } from '../src/sql/riskClassifier';
import { MultiDatabaseQueryError, executeMultiDatabaseQuery } from '../src/ui/multiDatabaseQuery';
import {
  buildEngineDropObjectSql,
  buildRoutineExecutionSql,
  canDropRoutineObject,
  canGenerateRoutineExecutionSql,
  formatPostgresRoutineDropSignature,
  formatPostgresRoutineIdentitySignature,
  formatSnowflakeRoutineDropSignature,
  formatTrinoRoutineDropSignature,
  parseRoutineParameters,
  resolveRoutineDropKind,
} from '../src/sql/routineSql';
import { executeTableImport } from '../src/ui/tableImport';
import { createModalBridge, makeDefaultConnection } from '../src/ui/sessionManager';
import { importCsv, importJson, importXlsx, exportXlsx } from '../src/sql/exportImport';
import { splitSqlStatements } from '../src/sql/splitter';
import type { ActiveSession, ObjectDefTabState } from '../src/ui/types';

function ensureDomShims(): void {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.HTMLElement === 'undefined') g.HTMLElement = class {};
  if (typeof g.MutationObserver === 'undefined') {
    g.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  }
  if (typeof g.customElements === 'undefined') {
    const reg = new Map<string, unknown>();
    g.customElements = {
      define(name: string, ctor: unknown) { reg.set(name, ctor); },
      get(name: string) { return reg.get(name); },
    };
  }
}

async function sqlite() {
  const driver = new SqliteDriver();
  await driver.connect({ engine: 'sqlite' });
  return driver;
}

test('imports real CSV, JSON, NDJSON, XLSX and SQL rows through the table driver', async () => {
  const driver = await sqlite();
  try {
    await driver.query('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)');
    const target = { tabId: 't', connectionId: 'c', database: 'main', schema: 'main', table: 'items',
      structure: await driver.getTableStructure('main', 'main', 'items') };
    const files = [
      importCsv('id,name\n1,CSV', { dialect: 'sqlite' }),
      importJson('[{"id":2,"name":"JSON"}]', 'sqlite'),
      importJson('{"id":3,"name":"NDJSON"}\n{"id":4,"name":"next"}', 'sqlite'),
      await importXlsx(exportXlsx('items', ['id', 'name'], [[5, 'XLSX']]), 'sqlite'),
    ];
    for (const parsed of files) await executeTableImport(driver, target, parsed, { id: 'id', name: 'label' }, null);
    await executeTableImport(driver, target, null, {}, ["INSERT INTO items VALUES (6, 'SQL')"]);
    assert.deepEqual((await driver.query('SELECT * FROM items ORDER BY id')).results[0].rows,
      [[1, 'CSV'], [2, 'JSON'], [3, 'NDJSON'], [4, 'next'], [5, 'XLSX'], [6, 'SQL']]);
    const parsed = files[0];
    await assert.rejects(executeTableImport(driver, { ...target, structure: null }, parsed, { id: 'id' }, null), /structure/);
    await assert.rejects(executeTableImport(driver, target, parsed, {}, null), /at least one/);
    await assert.rejects(executeTableImport(driver, target, parsed, { id: 'missing' }, null), /unknown/);
    await assert.rejects(executeTableImport(driver, target, parsed, { id: 'id', name: 'id' }, null), /only once/);
    await assert.rejects(executeTableImport(driver, target, null, {}, []), /no executable/);
    await assert.rejects(executeTableImport(driver, target, { ...parsed, rows: [] }, { id: 'id' }, null), /no rows/);
    await assert.rejects(executeTableImport(driver, target, parsed, { id: 'id', name: 'label' }, null), /UNIQUE/);
    assert.equal((await driver.query('SELECT count(*) FROM items')).results[0].rows[0][0], 6);
  } finally { await driver.close(); }
});

test('multi-database execution restores actual database after user SQL and preserves completed targets on failure', async () => {
  let current = 'original';
  const calls: string[] = [];
  const driver = {
    async switchDatabase(database: string) { current = database; calls.push(`use:${database}`); },
    async query(sql: string, options: { database: string }) {
      assert.equal(current, options.database);
      calls.push(`query:${current}`);
      if (sql.includes('USE hijacked')) current = 'hijacked';
      if (current === 'bad') throw new Error('query failed');
      return { results: [{ sql, rows: [[current]] }], totalExecutionMs: 1 };
    },
  } as unknown as RelationalDriver;
  // Starting on the current database skips an unnecessary upfront switch, then restores after user SQL.
  await executeMultiDatabaseQuery(driver, 'SELECT 1', ['original'], 'original');
  assert.deepEqual(calls, ['query:original', 'use:original']);
  calls.length = 0;

  // A script that executes USE on the original database (or last target) must still restore original.
  await executeMultiDatabaseQuery(driver, 'USE hijacked; SELECT 1', ['original'], 'original');
  assert.equal(current, 'original');
  assert.deepEqual(calls, ['query:original', 'use:original']);
  calls.length = 0;

  await executeMultiDatabaseQuery(driver, 'USE hijacked; SELECT 1', ['other', 'original'], 'original');
  assert.equal(current, 'original');
  assert.deepEqual(calls, ['use:other', 'query:other', 'use:original', 'query:original', 'use:original']);
  calls.length = 0;

  const result = await executeMultiDatabaseQuery(driver, 'SELECT 1', ['original', 'other'], 'original');
  assert.deepEqual(calls, ['query:original', 'use:other', 'query:other', 'use:original']);
  assert.equal(result.results[0].sql, '[original] SELECT 1');

  // When target 2 fails after target 1 succeeds, completed target messages and results are retained on the error.
  let partialErr: unknown;
  try {
    await executeMultiDatabaseQuery(driver, 'bad', ['other', 'bad'], 'original');
  } catch (err) {
    partialErr = err;
  }
  assert.ok(partialErr instanceof MultiDatabaseQueryError);
  assert.match(partialErr.message, /query failed/);
  assert.equal(partialErr.failedDatabase, 'bad');
  assert.equal(partialErr.messages.length, 1);
  assert.match(partialErr.messages[0], /^\[other\] /);
  assert.equal(partialErr.results.length, 1);
  assert.equal(current, 'original');

  // When all targets succeed but final restore fails, all completed targets are still reported.
  driver.switchDatabase = async (database) => {
    if (database === 'original') throw new Error('restore failed');
    current = database;
    return {} as never;
  };
  let restoreErr: unknown;
  try {
    await executeMultiDatabaseQuery(driver, 'SELECT 1', ['other'], 'original');
  } catch (err) {
    restoreErr = err;
  }
  assert.ok(restoreErr instanceof MultiDatabaseQueryError);
  assert.match(restoreErr.message, /restore failed/);
  assert.equal(restoreErr.messages.length, 1);
  assert.match(restoreErr.messages[0], /^\[other\] /);

  driver.switchDatabase = async (database) => {
    current = database;
    if (database === 'bad-switch') throw new Error('switch failed');
    return {} as never;
  };
  await assert.rejects(executeMultiDatabaseQuery(driver, 'sql', ['bad-switch'], 'original'), /switch failed/);
  assert.equal(current, 'original');
});

test('unsupported drivers reject transactions and fabricated plans instead of claiming success', async () => {
  for (const driver of [new ClickHouseDriver(), new CassandraDriver(), new HttpSqlDriver('rqlite'), new HttpSqlDriver('trino')]) {
    assert.equal(driver.supportsTransactions, false);
    await assert.rejects(driver.beginTransaction(), /unsupported/);
    await assert.rejects(driver.commitTransaction(), /unsupported/);
    await assert.rejects(driver.rollbackTransaction(), /unsupported/);
    assert.equal(driver.inTransaction, false);
  }
  const cql = new CassandraDriver();
  assert.equal(cql.supportsExplain, false);
  await assert.rejects(cql.explain('SELECT * FROM t'), /unsupported/);
  await assert.rejects(cql.cancelQuery(), /unsupported/);
  for (const engine of ['influxdb', 'victoriametrics', 'salesforce'] as const) {
    const driver = new HttpSqlDriver(engine);
    assert.equal(driver.supportsExplain, false);
    // Capability is available before connecting; the real connected guard is preserved.
    await assert.rejects(driver.explain('SELECT * FROM t'), /not connected/);
  }
  const driver = await sqlite();
  try {
    await driver.query('CREATE TABLE t (id INTEGER)');
    await driver.beginTransaction();
    await driver.query('INSERT INTO t VALUES (1)');
    await driver.rollbackTransaction();
    assert.deepEqual((await driver.query('SELECT * FROM t')).results[0].rows, []);
  } finally { await driver.close(); }
});

test('modal bridge cannot silently ignore a connect request without a mounted workbench', async () => {
  const bridge = createModalBridge();
  let notices = 0;
  const dispose = bridge.subscribe(() => notices++);
  assert.equal(bridge.hasSaveHandler(), false);
  await assert.rejects(bridge.requestSaveAndConnect(makeDefaultConnection(), undefined, true), /workbench/);
  let connected = false;
  bridge.setSaveHandler(async (_conn, _password, connect) => { connected = connect; });
  assert.equal(bridge.hasSaveHandler(), true);
  await bridge.requestSaveAndConnect(makeDefaultConnection(), undefined, true);
  assert.equal(connected, true);
  bridge.setSaveHandler(null);
  assert.equal(bridge.hasSaveHandler(), false);
  assert.equal(notices, 2);
  dispose();
});

test('SQLite CHECK metadata reads quoted strings, comments and nested expressions', () => {
  assert.deepEqual(parseSqliteCheckConstraints(`CREATE TABLE t (a TEXT DEFAULT 'CHECK (fake)',
    b INT CONSTRAINT "positive b" CHECK (b > 0 AND length(')') > 0),
    /* CHECK (fake) */ CHECK (coalesce(b, 0) < 100))`), [
    { name: 'positive b', expression: "b > 0 AND length(')') > 0" },
    { name: 'check_2', expression: 'coalesce(b, 0) < 100' },
  ]);
});

test('SQLite structure changes apply through the same batch API as the UI, preserving rows, unique indexes, checks and triggers', async () => {
  const driver = await sqlite();
  try {
    await driver.query(`CREATE TABLE audit (value TEXT);
      CREATE TABLE items (id INTEGER PRIMARY KEY, code TEXT UNIQUE, value INT CHECK (value >= 0));
      CREATE INDEX idx_items_value ON items(value) WHERE value > 0;
      CREATE TRIGGER log_items AFTER INSERT ON items BEGIN INSERT INTO audit VALUES (new.code); END;
      INSERT INTO items VALUES (1, 'one', 10);`);
    const structure = await driver.getTableStructure('main', 'main', 'items');
    assert.equal(structure.checkConstraints[0].expression, 'value >= 0');
    const statements = driver.generateAlterTableDdl('main', 'main', 'items', {
      alterColumns: [{ name: 'value', dataType: 'NUMERIC', nullable: false }],
      addCheckConstraints: [{ name: 'max_value', expression: 'value < 100' }],
    }, structure);
    await driver.applyBatchMutations(statements);
    assert.equal(driver.inTransaction, false);
    assert.deepEqual((await driver.query('SELECT * FROM items')).results[0].rows, [[1, 'one', 10]]);
    await assert.rejects(driver.query("INSERT INTO items VALUES (2, 'one', 20)"), /UNIQUE/);
    await assert.rejects(driver.query("INSERT INTO items VALUES (2, 'two', -1)"), /CHECK/);
    await assert.rejects(driver.query("INSERT INTO items VALUES (2, 'two', 101)"), /CHECK/);
    await driver.query("INSERT INTO items VALUES (2, 'two', 20)");
    assert.deepEqual((await driver.query('SELECT * FROM audit')).results[0].rows, [['one'], ['two']]);
    const indexes = (await driver.getTableStructure('main', 'main', 'items')).indexes;
    assert.match(indexes.find((i) => i.name === 'idx_items_value')!.definition!, /WHERE value > 0/);
    assert.equal((await driver.query('PRAGMA foreign_keys')).results[0].rows[0][0], 1);
    const invalid = driver.generateAlterTableDdl('main', 'main', 'items', {
      alterColumns: [{ name: 'value', nullable: false }],
      addCheckConstraints: [{ expression: 'value < 1' }],
    }, await driver.getTableStructure('main', 'main', 'items'));
    await assert.rejects(driver.applyBatchMutations(invalid), /CHECK/);
    assert.equal(driver.inTransaction, false);
    assert.equal((await driver.query('PRAGMA foreign_keys')).results[0].rows[0][0], 1);
    assert.equal((await driver.query('SELECT count(*) FROM items')).results[0].rows[0][0], 2);
  } finally { await driver.close(); }
});

test('SQLite adds and removes foreign keys and CHECKs, and creates schema-qualified indexes through actual DDL', async () => {
  const driver = await sqlite();
  try {
    await driver.query('CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER); INSERT INTO parent VALUES (1); INSERT INTO child VALUES (1, 1);');
    const apply = async (diff: Parameters<SqliteDriver['generateAlterTableDdl']>[3]) => {
      await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'child', diff,
        await driver.getTableStructure('main', 'main', 'child')));
    };
    await apply({ addIndexes: [{ name: 'idx_child_parent', columns: ['parent_id'] }] });
    await apply({ addForeignKeys: [{ name: 'fk_child', columns: ['parent_id'], referencedTable: 'parent', referencedColumns: ['id'] }],
      addCheckConstraints: [{ name: 'positive', expression: 'id > 0' }] });
    await assert.rejects(driver.query('INSERT INTO child VALUES (2, 999)'), /FOREIGN KEY/);
    await assert.rejects(driver.query('INSERT INTO child VALUES (-1, 1)'), /CHECK/);
    const structure = await driver.getTableStructure('main', 'main', 'child');
    await apply({ dropForeignKeys: [structure.foreignKeys[0].name], dropCheckConstraints: ['positive'], dropIndexes: ['idx_child_parent'] });
    await driver.query('INSERT INTO child VALUES (-1, 999)');
    assert.deepEqual((await driver.query('SELECT * FROM child ORDER BY id')).results[0].rows, [[-1, 999], [1, 1]]);
  } finally { await driver.close(); }
});

test('SQLite rebuild checks inbound references before commit and rolls back instead of corrupting relations', async () => {
  const driver = await sqlite();
  try {
    await driver.query("CREATE TABLE parent (id INTEGER PRIMARY KEY, code TEXT UNIQUE); CREATE TABLE child (parent_code TEXT REFERENCES parent(code)); INSERT INTO parent VALUES (1, 'ok'); INSERT INTO child VALUES ('ok');");
    const statements = driver.generateAlterTableDdl('main', 'main', 'parent', {
      alterColumns: [{ name: 'code', unique: false }],
    }, await driver.getTableStructure('main', 'main', 'parent'));
    await assert.rejects(driver.applyBatchMutations(statements), /foreign key/i);
    assert.deepEqual((await driver.query('SELECT * FROM parent')).results[0].rows, [[1, 'ok']]);
    assert.equal((await driver.query('PRAGMA foreign_keys')).results[0].rows[0][0], 1);
    assert.equal(driver.inTransaction, false);
  } finally { await driver.close(); }
});

test('SQLite trigger splitting preserves multiple statements, CASE END, quoted semicolons and following SQL', async () => {
  const driver = await sqlite();
  try {
    await driver.query(`CREATE TABLE a (id INT); CREATE TABLE b (value TEXT);
      CREATE TEMP TRIGGER tr AFTER INSERT ON a BEGIN
        INSERT INTO b VALUES (CASE WHEN new.id > 0 THEN 'yes;END' ELSE 'no' END);
        INSERT INTO b VALUES ('second');
      END;
      INSERT INTO a VALUES (1); INSERT INTO b VALUES ('last');`);
    assert.deepEqual((await driver.query('SELECT * FROM b')).results[0].rows, [['yes;END'], ['second'], ['last']]);
  } finally { await driver.close(); }
});

test('SQL Server structure DDL and unsupported dialect changes generate real statements or explicit errors', async () => {
  const { buildAlterTableDdl, buildCreateTableDdl } = await import('../src/drivers/sqlDialect');
  const ddl = buildAlterTableDdl('mssql', 'app', 'dbo', 'items', {
    renameTableTo: 'new_items', renameColumns: [{ from: 'label', to: 'name' }],
    addColumns: [{ name: 'score', dataType: 'INT' }],
    alterColumns: [{ name: 'name', dataType: 'NVARCHAR(100)', nullable: false, defaultValue: "N'new'" }],
    addForeignKeys: [{ name: 'fk_score', columns: ['score'], referencedTable: 'scores', referencedColumns: ['id'] }],
    addCheckConstraints: [{ name: 'positive', expression: 'score > 0' }], dropIndexes: ['idx_old'],
  }).join('\n');
  assert.match(ddl, /EXEC sp_rename/);
  assert.match(ddl, /ADD \[score\] INT/);
  assert.doesNotMatch(ddl, /ADD COLUMN/);
  assert.match(ddl, /ALTER COLUMN \[name\] NVARCHAR\(100\) NOT NULL/);
  assert.match(ddl, /sys.default_constraints/);
  assert.match(ddl, /ADD DEFAULT N'new' FOR \[name\]/);
  assert.match(ddl, /ADD CONSTRAINT \[fk_score\] FOREIGN KEY/);
  assert.match(ddl, /ADD CONSTRAINT \[positive\] CHECK/);
  assert.match(ddl, /DROP INDEX \[idx_old\] ON \[app\]\.\[dbo\]\.\[new_items\]/);
  assert.match(buildCreateTableDdl('mssql', 'app', 'dbo', { name: 'items', ifNotExists: true, columns: [{ name: 'id', dataType: 'INT' }] }), /IF OBJECT_ID.*IS NULL/);
  assert.throws(() => buildAlterTableDdl('sqlite', 'main', 'main', 't', { tableComment: 'ignored' }), /unsupported/);
  assert.throws(() => buildAlterTableDdl('cql', 'app', 'app', 't', { renameTableTo: 'other' }), /unsupported/);
});

test('catalog routines, views and CQL triggers query backend metadata instead of returning fixed empty lists', async (t) => {
  for (const engine of ['snowflake', 'databricks', 'bigquery', 'trino', 'prestosql'] as const) {
    const driver = new HttpSqlDriver(engine);
    // Isolate metadata query construction; the existing HTTP protocol suites cover transport decoding.
    t.mock.method(driver as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: {} }));
    const queries: string[] = [];
    t.mock.method(driver, 'query', async (sql: string) => {
      queries.push(sql);
      if (/information_schema\.parameters/i.test(sql)) {
        return {
          results: [{ rows: [['backend_function_spec', 'IN', 'x', 'INT64']] }],
          totalExecutionMs: 0,
        } as never;
      }
      if (/information_schema\.views/i.test(sql)) {
        return {
          results: [{ rows: [['active_orders', 'SELECT id FROM orders']] }],
          totalExecutionMs: 0,
        } as never;
      }
      if (engine === 'prestosql') {
        return {
          results: [{
            rows: [
              ['abs', 'bigint', 'bigint'],
              ['other.schema.fn', 'bigint', 'bigint'],
              ['project.schema.backend_function', 'bigint', 'bigint'],
            ],
          }],
          totalExecutionMs: 0,
        } as never;
      }
      if (engine === 'trino') {
        return {
          results: [{ rows: [['backend_function', 'bigint', 'bigint']] }],
          totalExecutionMs: 0,
        } as never;
      }
      return {
        results: [{ rows: [['backend_function', 'FUNCTION', 'INT', 'backend_definition', engine === 'snowflake' ? '(x INT)' : 'backend_function_spec']] }],
        totalExecutionMs: 0,
      } as never;
    });
    const routines = await driver.listRoutines('project', 'schema');
    assert.equal(routines.length, 1);
    assert.equal(routines[0].name, 'backend_function');
    assert.ok(queries[0].includes(engine === 'trino' || engine === 'prestosql' ? 'SHOW FUNCTIONS' : 'information_schema') || queries[0].includes('INFORMATION_SCHEMA'));
    if (engine === 'prestosql') {
      assert.match(queries[0], /SHOW FUNCTIONS LIKE 'project\.schema\.%' ESCAPE '\\'/);
      assert.equal(routines[0].database, 'project');
      assert.equal(routines[0].schema, 'schema');
    }
    if (engine === 'bigquery' || engine === 'databricks') {
      assert.ok(queries.some((q) => /information_schema\.parameters/i.test(q)));
      assert.equal(routines[0].arguments, 'IN x INT64');
    }
    if (engine === 'databricks') {
      const views = await driver.listViews('project', 'schema');
      assert.equal(views[0].name, 'active_orders');
      assert.ok(queries.some((q) => /information_schema\.views/i.test(q)));
      // Body-only Databricks views must stay read-only so unqualified FROM does not rebind in a different session context.
      assert.equal(views[0].definition, 'SELECT id FROM orders');
    }
    if (engine === 'snowflake') {
      const views = await driver.listViews('project', 'schema');
      assert.equal(views[0].name, 'active_orders');
      assert.ok(queries.some((q) => /information_schema\.views/i.test(q)));
      // Body-only Snowflake views must not be wrapped in CREATE OR REPLACE VIEW (which drops grants/properties).
      assert.equal(views[0].definition, 'SELECT id FROM orders');
    }
  }
  const cql = new CassandraDriver();
  let sql = '';
  t.mock.method(cql as unknown as { executeSingle(sql: string): Promise<object> }, 'executeSingle', async (query: string) => {
    sql = query;
    return { rows: [['real_trigger', 'items', { class: 'org.example.Trigger' }]] };
  });
  const triggers = await cql.listTriggers('app');
  assert.match(sql, /system_schema.triggers/);
  assert.match(triggers[0].definition!, /CREATE TRIGGER "real_trigger" ON "app"\."items" USING 'org.example.Trigger'/);
});

test('structure designer preserves unchanged column attributes on MySQL and SQL Server', async () => {
  ensureDomShims();
  const { buildColumnAlterSpec } = await import('../src/ui/components/StructureDesignerTab');
  const orig: ColumnStructure = {
    name: 'amount',
    dataType: 'INT',
    nullable: false,
    defaultValue: '7',
    isPrimaryKey: false,
    isAutoIncrement: false,
    unique: false,
    comment: 'keep me',
  };
  const mysqlAlt = buildColumnAlterSpec('mysql', orig, {
    name: 'amount',
    dataType: 'BIGINT',
    nullable: false,
    unique: false,
    defaultValue: '7',
    comment: 'keep me',
  });
  assert.ok(mysqlAlt);
  const mysqlDdl = buildAlterTableDdl('mysql', 'shop', 'shop', 'orders', { alterColumns: [mysqlAlt] }).join('\n');
  assert.match(mysqlDdl, /MODIFY COLUMN `amount` BIGINT NOT NULL DEFAULT 7 COMMENT 'keep me';/);

  const mssqlOrig: ColumnStructure = { ...orig, comment: null };
  const mssqlAlt = buildColumnAlterSpec('mssql', mssqlOrig, {
    name: 'amount',
    dataType: 'BIGINT',
    nullable: false,
    unique: false,
    defaultValue: '7',
    comment: '',
  });
  assert.ok(mssqlAlt);
  const mssqlDriver = new MssqlDriver();
  const mssqlDdl = mssqlDriver.generateAlterTableDdl('app', 'dbo', 'orders', { alterColumns: [mssqlAlt] });
  assert.deepEqual(mssqlDdl, ['ALTER TABLE [app].[dbo].[orders] ALTER COLUMN [amount] BIGINT NOT NULL;']);

  // Changing only defaultValue on SQL Server replaces the default in one T-SQL batch through live MssqlDriver.
  const mssqlDefaultAlt = buildColumnAlterSpec('mssql', mssqlOrig, {
    name: 'amount',
    dataType: 'INT',
    nullable: false,
    unique: false,
    defaultValue: '42',
    comment: '',
  });
  assert.ok(mssqlDefaultAlt);
  const defaultStmts = mssqlDriver.generateAlterTableDdl('app', 'dbo', 'orders', { alterColumns: [mssqlDefaultAlt] });
  assert.equal(defaultStmts.length, 2);
  assert.match(defaultStmts[0], /DECLARE @ndb_default sysname/);
  assert.match(defaultStmts[0], /\[app\]\.sys\.default_constraints/);
  assert.match(defaultStmts[0], /IF @ndb_default IS NOT NULL EXEC/);
  // Must remain a single T-SQL batch so @ndb_default stays in scope when MssqlDriver splits statements.
  assert.equal(splitSqlStatements(defaultStmts[0], 'mssql').length, 1);
  assert.equal(defaultStmts[1], 'ALTER TABLE [app].[dbo].[orders] ADD DEFAULT 42 FOR [amount];');
});

test('SQLite detects generated columns without GENERATED keyword and refuses lossy rebuilds', async () => {
  const driver = await sqlite();
  try {
    await driver.query('CREATE TABLE gen_t (a INT, b INT AS (a + 1)); INSERT INTO gen_t (a) VALUES (10);');
    const structure = await driver.getTableStructure('main', 'main', 'gen_t');
    assert.equal(structure.hasGeneratedColumns, true);
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 'gen_t', { addCheckConstraints: [{ expression: 'a > 0' }] }, structure),
      /generated columns/i,
    );
    // Even if a caller omits hasGeneratedColumns, live table_xinfo and DDL guard still block rebuild.
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 'gen_t', { addCheckConstraints: [{ expression: 'a > 0' }] }, { ...structure, hasGeneratedColumns: undefined }),
      /generated columns/i,
    );
    assert.deepEqual((await driver.query('SELECT a, b FROM gen_t')).results[0].rows, [[10, 11]]);
  } finally { await driver.close(); }
});

test('SQLite rebuild preserves untyped columns, rowids, AUTOINCREMENT sequence, and nullable composite PKs', async () => {
  const driver = await sqlite();
  try {
    // 1. Untyped column in non-STRICT table must not become explicit ANY (which has numeric affinity).
    await driver.query("CREATE TABLE untyped (a); INSERT INTO untyped VALUES ('001');");
    const untypedStruct = await driver.getTableStructure('main', 'main', 'untyped');
    assert.equal(untypedStruct.columns[0].dataType, 'ANY');
    assert.equal(untypedStruct.columns[0].declaredDataType, '');
    await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'untyped', {
      addCheckConstraints: [{ name: 'non_empty', expression: "a <> ''" }],
    }, untypedStruct));
    assert.deepEqual((await driver.query('SELECT a, typeof(a) FROM untyped')).results[0].rows, [['001', 'text']]);

    // 2. Rowids preserved for tables without INTEGER PRIMARY KEY.
    await driver.query("CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('first'), ('dropme'), ('third'); DELETE FROM notes WHERE rowid = 2;");
    const notesStruct = await driver.getTableStructure('main', 'main', 'notes');
    await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'notes', {
      addCheckConstraints: [{ expression: 'length(body) > 0' }],
    }, notesStruct));
    assert.deepEqual((await driver.query('SELECT rowid, body FROM notes ORDER BY rowid')).results[0].rows, [[1, 'first'], [3, 'third']]);

    // 3. AUTOINCREMENT sqlite_sequence high-water mark preserved even after deleting highest ID (or all rows).
    await driver.query("CREATE TABLE tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT); INSERT INTO tickets (title) VALUES ('a'), ('b'), ('c'); DELETE FROM tickets WHERE id = 3;");
    const ticketsStruct = await driver.getTableStructure('main', 'main', 'tickets');
    await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'tickets', {
      addCheckConstraints: [{ expression: "title <> ''" }],
    }, ticketsStruct));
    await driver.query("INSERT INTO tickets (title) VALUES ('d')");
    assert.deepEqual((await driver.query('SELECT id, title FROM tickets ORDER BY id')).results[0].rows, [[1, 'a'], [2, 'b'], [4, 'd']]);

    await driver.query('DELETE FROM tickets');
    const emptyStruct = await driver.getTableStructure('main', 'main', 'tickets');
    await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'tickets', {
      addCheckConstraints: [{ name: 'title_len', expression: 'length(title) < 100' }],
    }, emptyStruct));
    await driver.query("INSERT INTO tickets (title) VALUES ('e')");
    assert.deepEqual((await driver.query('SELECT id, title FROM tickets')).results[0].rows, [[5, 'e']]);

    // 4. Nullable composite primary-key columns remain nullable across rebuild.
    await driver.query("CREATE TABLE comp (a INT, b INT, val TEXT, PRIMARY KEY (a, b)); INSERT INTO comp VALUES (1, NULL, 'ok');");
    const compStruct = await driver.getTableStructure('main', 'main', 'comp');
    assert.equal(compStruct.columns[0].nullable, true);
    assert.equal(compStruct.columns[1].nullable, true);
    await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'comp', {
      addCheckConstraints: [{ expression: "val <> ''" }],
    }, compStruct));
    assert.deepEqual((await driver.query('SELECT a, b, val FROM comp')).results[0].rows, [[1, null, 'ok']]);
  } finally { await driver.close(); }
});

test('SQLite attached-schema rebuild checks aux foreign keys and qualifies recreated indexes and triggers', async () => {
  const driver = await sqlite();
  try {
    await driver.query(`
      ATTACH DATABASE ':memory:' AS aux;
      CREATE TABLE main.items (id INTEGER PRIMARY KEY, val INT);
      CREATE TABLE aux.audit (v INT);
      CREATE TABLE aux.parent (id INTEGER PRIMARY KEY, code TEXT UNIQUE, label TEXT);
      CREATE TABLE aux.child (id INTEGER PRIMARY KEY, parent_code TEXT REFERENCES parent(code));
      INSERT INTO aux.parent VALUES (1, 'p1', 'label1');
      INSERT INTO aux.child VALUES (1, 'p1');
      CREATE TABLE aux.items (id INTEGER PRIMARY KEY, code TEXT UNIQUE, val INT);
      CREATE INDEX aux.idx_aux_val ON items(val) WHERE val > 0;
      CREATE TRIGGER aux.tr_aux_ins AFTER INSERT ON items BEGIN INSERT INTO audit VALUES (new.val); END;
      INSERT INTO aux.items VALUES (1, 'c1', 10);
    `);

    // 1. Foreign key violation in attached aux schema must roll back instead of committing.
    const auxParentStruct = await driver.getTableStructure('main', 'aux', 'parent');
    const badRebuild = driver.generateAlterTableDdl('main', 'aux', 'parent', {
      alterColumns: [{ name: 'code', unique: false }],
    }, auxParentStruct);
    assert.ok(badRebuild.some((s) => /PRAGMA "aux"\.foreign_key_check/i.test(s)));
    await assert.rejects(driver.applyBatchMutations(badRebuild), /foreign key/i);
    assert.equal(driver.inTransaction, false);
    assert.deepEqual((await driver.query('SELECT id, label FROM aux.parent')).results[0].rows, [[1, 'label1']]);

    // 2. Rebuilding aux.items must recreate existing index, autoindex, trigger, and added index in aux (not main).
    const auxItemsStruct = await driver.getTableStructure('main', 'aux', 'items');
    const rebuildAux = driver.generateAlterTableDdl('main', 'aux', 'items', {
      addCheckConstraints: [{ expression: 'val >= 0' }],
      addIndexes: [{ name: 'idx_aux_added', columns: ['val'] }],
    }, auxItemsStruct);
    await driver.applyBatchMutations(rebuildAux);

    const mainObjects = (await driver.query("SELECT type, name FROM main.sqlite_master WHERE type IN ('index', 'trigger')")).results[0].rows;
    assert.deepEqual(mainObjects, []);
    const auxIndexes = (await driver.query("SELECT name FROM aux.sqlite_master WHERE type = 'index' AND tbl_name = 'items' ORDER BY name")).results[0].rows.map((r) => r[0]);
    assert.ok(auxIndexes.includes('idx_aux_val'));
    assert.ok(auxIndexes.includes('idx_aux_added'));
    const auxTriggers = (await driver.query("SELECT name FROM aux.sqlite_master WHERE type = 'trigger' AND tbl_name = 'items'")).results[0].rows.map((r) => r[0]);
    assert.deepEqual(auxTriggers, ['tr_aux_ins']);

    await driver.query("INSERT INTO aux.items VALUES (2, 'c2', 20)");
    assert.deepEqual((await driver.query('SELECT v FROM aux.audit')).results[0].rows, [[10], [20]]);
  } finally { await driver.close(); }
});

test('SQLite rebuild preserves implicit FK references, refuses DEFERRABLE FKs, protects partial/expression unique indexes, avoids CHECK name collisions, and rejects unclosed transactions', async () => {
  const driver = await sqlite();
  try {
    // 1. Implicit referenced columns (REFERENCES parent) rebuild cleanly.
    await driver.query('CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child_imp (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent); INSERT INTO parent VALUES (1); INSERT INTO child_imp VALUES (1, 1);');
    const impStruct = await driver.getTableStructure('main', 'main', 'child_imp');
    assert.deepEqual(impStruct.foreignKeys[0].referencedColumns, []);
    await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'child_imp', {
      addCheckConstraints: [{ expression: 'id > 0' }],
    }, impStruct));
    await assert.rejects(driver.query('INSERT INTO child_imp VALUES (2, 999)'), /FOREIGN KEY/);

    // 2. DEFERRABLE foreign keys refuse rebuild instead of silently dropping deferrability.
    await driver.query('CREATE TABLE child_def (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);');
    const defStruct = await driver.getTableStructure('main', 'main', 'child_def');
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 'child_def', { addCheckConstraints: [{ expression: 'id > 0' }] }, defStruct),
      /deferrable/i,
    );

    // 3. Partial and expression unique indexes are NOT represented by column.unique and cannot be dropped by clearing unique.
    await driver.query(`
      CREATE TABLE idx_t (a TEXT, b TEXT);
      CREATE UNIQUE INDEX uq_a_partial ON idx_t(a) WHERE a IS NOT NULL;
      CREATE UNIQUE INDEX uq_a_expr ON idx_t(a, lower(b));
    `);
    const idxStruct = await driver.getTableStructure('main', 'main', 'idx_t');
    assert.equal(idxStruct.columns[0].unique, false);
    const rebuildKeep = buildSqliteTableRebuildDdl('main', 'main', 'idx_t', idxStruct, {
      alterColumns: [{ name: 'a', unique: false }],
    });
    await driver.applyBatchMutations(rebuildKeep);
    const remainingIdx = (await driver.getTableStructure('main', 'main', 'idx_t')).indexes.map((i) => i.name).sort();
    assert.deepEqual(remainingIdx, ['uq_a_expr', 'uq_a_partial']);

    // 4. Anonymous CHECK names never collide with explicit constraint names.
    await driver.query('CREATE TABLE chk_t (a INT CHECK (a > 0), b INT CONSTRAINT check_1 CHECK (b > 0));');
    const chkStruct = await driver.getTableStructure('main', 'main', 'chk_t');
    assert.equal(chkStruct.checkConstraints.length, 2);
    assert.notEqual(chkStruct.checkConstraints[0].name, chkStruct.checkConstraints[1].name);
    const anonName = chkStruct.checkConstraints.find((c) => c.expression === 'a > 0')!.name;
    await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'chk_t', {
      dropCheckConstraints: [anonName],
    }, chkStruct));
    // Dropping anonymous a > 0 must keep explicit check_1 (b > 0).
    await driver.query('INSERT INTO chk_t VALUES (-5, 1)');
    await assert.rejects(driver.query('INSERT INTO chk_t VALUES (1, -1)'), /CHECK/);

    // 5. applyBatchMutations must reject scripts that leave a transaction open and roll them back.
    await driver.query('CREATE TABLE tx_t (id INT);');
    await assert.rejects(
      driver.applyBatchMutations(['BEGIN;', 'INSERT INTO tx_t VALUES (1);']),
      /transaction/i,
    );
    assert.equal(driver.inTransaction, false);
    assert.deepEqual((await driver.query('SELECT * FROM tx_t')).results[0].rows, []);
  } finally { await driver.close(); }
});

test('SQLite splitter does not treat an identifier named end as a trigger closing END', async () => {
  const sql = `
    CREATE TABLE items (id INT);
    CREATE TABLE audit (end INT);
    CREATE TRIGGER tr_end AFTER INSERT ON items BEGIN
      INSERT INTO audit (end) VALUES (new.id);
      UPDATE audit SET end = new.id + 1 WHERE end = new.id;
    END;
    INSERT INTO items VALUES (10);
  `;
  const parts = splitSqlStatements(sql, 'sqlite');
  assert.equal(parts.length, 4);
  assert.match(parts[2].sql, /CREATE TRIGGER tr_end[\s\S]*UPDATE audit SET end = new\.id \+ 1[\s\S]*END$/);

  const driver = await sqlite();
  try {
    await driver.query(sql);
    assert.deepEqual((await driver.query('SELECT end FROM audit')).results[0].rows, [[11]]);
    // Also verify the trigger replays cleanly through a table rebuild.
    const struct = await driver.getTableStructure('main', 'main', 'items');
    await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'items', {
      addCheckConstraints: [{ expression: 'id > 0' }],
    }, struct));
    await driver.query('INSERT INTO items VALUES (20)');
    assert.deepEqual((await driver.query('SELECT end FROM audit ORDER BY end')).results[0].rows, [[11], [21]]);
  } finally { await driver.close(); }
});

test('PostgreSQL CREATE TABLE IF NOT EXISTS guards COMMENT ON so existing tables are not overwritten', () => {
  const ddl = buildCreateTableDdl('postgres', 'app', 'public', {
    name: 'items',
    ifNotExists: true,
    comment: 'Table $ndb$ comment',
    columns: [
      { name: 'id', dataType: 'BIGINT', isPrimaryKey: true },
      { name: 'title', dataType: 'TEXT', comment: "Item's title" },
    ],
  });
  assert.match(ddl, /^DO \$ndb_1\$/);
  assert.match(ddl, /IF to_regclass\('"public"\."items"'\) IS NULL THEN/);
  assert.match(ddl, /COMMENT ON TABLE "public"\."items" IS 'Table \$ndb\$ comment';/);
  assert.match(ddl, /COMMENT ON COLUMN "public"\."items"\."title" IS 'Item''s title';/);
  assert.equal(splitSqlStatements(ddl, 'postgres').length, 1);

  // Without comments, plain CREATE TABLE IF NOT EXISTS is emitted.
  const plain = buildCreateTableDdl('postgres', 'app', 'public', {
    name: 'items',
    ifNotExists: true,
    columns: [{ name: 'id', dataType: 'BIGINT', isPrimaryKey: true }],
  });
  assert.match(plain, /^CREATE TABLE IF NOT EXISTS "public"\."items"/);
});

test('ObjectDefTab treats body-only views as read-only and hides Execute for HTTP SQL routines with unknown signatures', async (t) => {
  ensureDomShims();
  const { ObjectDefTab } = await import('../src/ui/components/ObjectDefTab');
  // When parameter metadata query fails, BigQuery/Databricks leave arguments undefined.
  const bq = new HttpSqlDriver('bigquery');
  t.mock.method(bq as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: { accountId: 'proj' } }));
  t.mock.method(bq, 'query', async (sql: string) => {
    if (/INFORMATION_SCHEMA\.PARAMETERS/i.test(sql)) throw new Error('Access Denied');
    return { results: [{ rows: [['calc', 'FUNCTION', 'INT64', 'CREATE FUNCTION proj.ds.calc(x INT64) AS (x)', 'calc']] }], totalExecutionMs: 0 } as never;
  });
  const routines = await bq.listRoutines('proj', 'ds');
  assert.equal(routines[0].arguments, undefined);

  const bqSession = {
    connectionId: 'c-bq',
    connection: { id: 'c-bq', name: 'BQ', engine: 'bigquery', readOnly: false } as ActiveSession['connection'],
    family: 'http_sql',
  } as ActiveSession;

  const unknownSigTab: ObjectDefTabState = {
    id: 'def-bq-1',
    connectionId: 'c-bq',
    kind: 'objectDef',
    title: 'calc (function)',
    objectKind: 'function',
    database: 'proj',
    schema: 'ds',
    name: 'calc',
    arguments: undefined,
    definition: 'CREATE FUNCTION proj.ds.calc(x INT64) AS (x);',
  };
  const unknownHtml = renderToStaticMarkup(
    React.createElement(ObjectDefTab, {
      tab: unknownSigTab,
      session: bqSession,
      t: (k) => k,
      onOpenInQuery: () => {},
      onCopyDdl: () => {},
    }),
  );
  assert.doesNotMatch(unknownHtml, />Execute</);

  const knownHtml = renderToStaticMarkup(
    React.createElement(ObjectDefTab, {
      tab: { ...unknownSigTab, arguments: 'IN x INT64' },
      session: bqSession,
      t: (k) => k,
      onOpenInQuery: () => {},
      onCopyDdl: () => {},
    }),
  );
  assert.match(knownHtml, /Execute/);

  // Body-only view definition is read-only (no Edit Source button).
  const bodyOnlyViewTab: ObjectDefTabState = {
    id: 'def-v-1',
    connectionId: 'c-bq',
    kind: 'objectDef',
    title: 'v_orders (view)',
    objectKind: 'view',
    database: 'proj',
    schema: 'ds',
    name: 'v_orders',
    definition: 'SELECT id, total FROM orders',
  };
  const bodyOnlyHtml = renderToStaticMarkup(
    React.createElement(ObjectDefTab, {
      tab: bodyOnlyViewTab,
      session: bqSession,
      t: (k) => k,
      onOpenInQuery: () => {},
      onCopyDdl: () => {},
    }),
  );
  assert.doesNotMatch(bodyOnlyHtml, /Edit Source/);

  const ddlViewHtml = renderToStaticMarkup(
    React.createElement(ObjectDefTab, {
      tab: { ...bodyOnlyViewTab, definition: 'ALTER VIEW `proj`.`ds`.`v_orders` AS\nSELECT id, total FROM orders;' },
      session: bqSession,
      t: (k) => k,
      onOpenInQuery: () => {},
      onCopyDdl: () => {},
    }),
  );
  assert.match(ddlViewHtml, /Edit Source/);

  // HTTP SQL routines with OUT/INOUT params or unsupported engines hide Execute.
  const outParamHtml = renderToStaticMarkup(
    React.createElement(ObjectDefTab, {
      tab: { ...unknownSigTab, objectKind: 'procedure', arguments: 'IN x INT64, OUT y INT64' },
      session: bqSession,
      t: (k) => k,
      onOpenInQuery: () => {},
      onCopyDdl: () => {},
    }),
  );
  assert.doesNotMatch(outParamHtml, />Execute</);

  const unsupportedSession = {
    connectionId: 'c-db',
    connection: { id: 'c-db', name: 'Databend', engine: 'databend', readOnly: false } as ActiveSession['connection'],
    family: 'http_sql',
  } as ActiveSession;
  const unsupportedHtml = renderToStaticMarkup(
    React.createElement(ObjectDefTab, {
      tab: { ...unknownSigTab, arguments: 'IN x INT' },
      session: unsupportedSession,
      t: (k) => k,
      onOpenInQuery: () => {},
      onCopyDdl: () => {},
    }),
  );
  assert.doesNotMatch(unsupportedHtml, />Execute</);
});

test('SQLite rebuild qualifies main tables against temp shadowing, rejects INTEGER PRIMARY KEY DESC, preserves non-integer NOT NULL PKs, and detects real AUTOINCREMENT', async () => {
  const driver = await sqlite();
  try {
    // 1. Same-named temp table must never be read or dropped when rebuilding main.t.
    await driver.query(`
      CREATE TABLE main.t (id INTEGER PRIMARY KEY, val TEXT);
      INSERT INTO main.t VALUES (1, 'from_main');
      CREATE TEMP TABLE t (id INTEGER PRIMARY KEY, val TEXT);
      INSERT INTO temp.t VALUES (99, 'from_temp');
    `);
    const mainStruct = await driver.getTableStructure('main', 'main', 't');
    const renameRebuild = driver.generateAlterTableDdl('main', 'main', 't', {
      renameTableTo: 't_rebuilt',
      addCheckConstraints: [{ expression: 'id > 0' }],
    }, mainStruct);
    assert.ok(renameRebuild.some((s) => s.includes('"main"."t"')));
    assert.ok(renameRebuild.some((s) => s.includes('"main"."__netcatty_rebuild_t"')));
    await driver.applyBatchMutations(renameRebuild);
    assert.deepEqual((await driver.query('SELECT id, val FROM main.t_rebuilt')).results[0].rows, [[1, 'from_main']]);
    assert.deepEqual((await driver.query('SELECT id, val FROM temp.t')).results[0].rows, [[99, 'from_temp']]);
    const mainOld = (await driver.query("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name = 't'")).results[0].rows;
    assert.deepEqual(mainOld, []);

    // 2. INTEGER PRIMARY KEY DESC (non-rowid-alias) must reject rebuild so (rowid, id) pairs are never rewritten.
    await driver.query("CREATE TABLE desc_pk (id INTEGER PRIMARY KEY DESC, val TEXT); INSERT INTO desc_pk VALUES (10, 'a'), (NULL, 'b');");
    const descStruct = await driver.getTableStructure('main', 'main', 'desc_pk');
    assert.equal(descStruct.columns[0].nullable, true);
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 'desc_pk', { addCheckConstraints: [{ expression: "val <> ''" }] }, descStruct),
      /PRIMARY KEY DESC/i,
    );
    assert.deepEqual((await driver.query('SELECT rowid, id, val FROM desc_pk ORDER BY rowid')).results[0].rows, [[1, 10, 'a'], [2, null, 'b']]);

    // 3. Explicit NOT NULL on non-integer SQLite primary keys is preserved across rebuild.
    await driver.query("CREATE TABLE text_pk (id TEXT NOT NULL PRIMARY KEY, val INT); INSERT INTO text_pk VALUES ('k1', 1);");
    const textPkStruct = await driver.getTableStructure('main', 'main', 'text_pk');
    assert.equal(textPkStruct.columns[0].nullable, false);
    await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'text_pk', {
      addCheckConstraints: [{ expression: 'val > 0' }],
    }, textPkStruct));
    await assert.rejects(driver.query('INSERT INTO text_pk VALUES (NULL, 2)'), /NOT NULL/);

    // 4. AUTOINCREMENT in quoted default or identifier must not mark a plain INTEGER PRIMARY KEY as autoincrementing.
    await driver.query(`
      CREATE TABLE fake_auto (id INTEGER PRIMARY KEY, "AUTOINCREMENT" TEXT DEFAULT 'AUTOINCREMENT');
      INSERT INTO fake_auto (id, "AUTOINCREMENT") VALUES (1, 'a'), (2, 'b');
      DELETE FROM fake_auto WHERE id = 2;
    `);
    const fakeAutoStruct = await driver.getTableStructure('main', 'main', 'fake_auto');
    assert.equal(fakeAutoStruct.columns[0].isAutoIncrement, false);
    const fakeAutoStmts = driver.generateAlterTableDdl('main', 'main', 'fake_auto', {
      addCheckConstraints: [{ expression: 'id > 0' }],
    }, fakeAutoStruct);
    assert.ok(!fakeAutoStmts.some((s) => /PRIMARY KEY AUTOINCREMENT/i.test(s)));
    await driver.applyBatchMutations(fakeAutoStmts);
    await driver.query('INSERT INTO fake_auto ("AUTOINCREMENT") VALUES (\'c\')');
    assert.deepEqual((await driver.query('SELECT id FROM fake_auto ORDER BY id')).results[0].rows, [[1], [2]]);
  } finally { await driver.close(); }
});

test('SQLite rebuild preserves TEMP triggers when safe, handles dependent views, and qualifies Unicode object names', async () => {
  const driver = await sqlite();
  try {
    // 1. TEMP trigger on main table survives rebuild and keeps firing; dependent views survive compatible edits.
    await driver.query(`
      CREATE TABLE v_audit (val INT);
      CREATE TABLE v_items (id INTEGER PRIMARY KEY, val INT);
      CREATE INDEX アイテム ON v_items(val);
      CREATE VIEW main.v_items_view AS SELECT id, val FROM v_items;
      CREATE TEMP VIEW tv_items_view AS SELECT val FROM v_items;
      CREATE TEMP TRIGGER tr_tmp_items AFTER INSERT ON v_items BEGIN INSERT INTO v_audit VALUES (new.val); END;
      INSERT INTO v_items VALUES (1, 10);
    `);
    const struct = await driver.getTableStructure('main', 'main', 'v_items');
    const stmts = driver.generateAlterTableDdl('main', 'main', 'v_items', {
      addCheckConstraints: [{ expression: 'val > 0' }],
    }, struct);
    assert.ok(stmts.some((s) => /CREATE INDEX "main"\.アイテム ON/i.test(s)));
    assert.ok(stmts.some((s) => /CREATE TRIGGER "temp"\.tr_tmp_items\b/i.test(s)));
    await driver.applyBatchMutations(stmts);
    assert.equal((await driver.query('PRAGMA legacy_alter_table')).results[0].rows[0][0], 0);
    await driver.query('INSERT INTO v_items VALUES (2, 20)');
    assert.deepEqual((await driver.query('SELECT val FROM v_audit ORDER BY val')).results[0].rows, [[10], [20]]);
    assert.deepEqual((await driver.query('SELECT id, val FROM main.v_items_view ORDER BY id')).results[0].rows, [[1, 10], [2, 20]]);
    assert.deepEqual((await driver.query('SELECT val FROM temp.tv_items_view ORDER BY val')).results[0].rows, [[10], [20]]);
    const mainIdxNames = (await driver.query("SELECT name FROM main.sqlite_master WHERE type = 'index' AND tbl_name = 'v_items'")).results[0].rows;
    assert.deepEqual(mainIdxNames, [['アイテム']]);
    const mainTrigs = (await driver.query("SELECT name FROM main.sqlite_master WHERE type = 'trigger'")).results[0].rows;
    assert.deepEqual(mainTrigs, []);
    const tempTrigs = (await driver.query("SELECT name FROM temp.sqlite_master WHERE type = 'trigger'")).results[0].rows;
    assert.deepEqual(tempTrigs, [['tr_tmp_items']]);

    // 2. Ambiguous TEMP trigger (when a same-named temp table also exists) refuses rebuild safely.
    await driver.query('CREATE TEMP TABLE v_items (id INT);');
    const structWithShadow = await driver.getTableStructure('main', 'main', 'v_items');
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 'v_items', { addCheckConstraints: [{ expression: 'val < 100' }] }, structWithShadow),
      /temporary triggers/i,
    );
    await driver.query('DROP TABLE temp.v_items; DROP TRIGGER temp.tr_tmp_items;');

    // 3. Dropping a column referenced by a dependent view rolls back cleanly instead of leaving a broken view.
    await driver.query('CREATE TABLE v_drop (id INTEGER PRIMARY KEY, val INT); INSERT INTO v_drop VALUES (1, 10); CREATE VIEW main.v_drop_view AS SELECT id, val FROM v_drop;');
    const dropColStmts = driver.generateAlterTableDdl('main', 'main', 'v_drop', {
      dropColumns: ['val'],
      addCheckConstraints: [{ expression: 'id > 0' }],
    }, await driver.getTableStructure('main', 'main', 'v_drop'));
    await assert.rejects(driver.applyBatchMutations(dropColStmts), /no such column/i);
    assert.equal(driver.inTransaction, false);
    assert.equal((await driver.query('PRAGMA legacy_alter_table')).results[0].rows[0][0], 0);
    assert.deepEqual((await driver.query('SELECT id, val FROM main.v_drop_view')).results[0].rows, [[1, 10]]);
  } finally { await driver.close(); }
});

test('SQL Server DDL uses nvarchar variable for default-drop EXEC, explicit NULL for nullable ADD COLUMN, and N-prefixed Unicode sp_rename literals', () => {
  const stmts = buildAlterTableDdl('mssql', 'app', 'dbo', '订单', {
    renameTableTo: '新订单',
    renameColumns: [{ from: '旧列', to: '新列' }],
    addColumns: [
      { name: 'notes', dataType: 'NVARCHAR(100)', nullable: true },
      { name: 'count', dataType: 'INT', nullable: false },
    ],
    alterColumns: [{ name: 'amount', defaultValue: null }],
  });
  assert.equal(stmts[0], "EXEC sp_rename N'[app].[dbo].[订单]', N'新订单';");
  assert.equal(stmts[1], 'ALTER TABLE [app].[dbo].[新订单] ADD [notes] NVARCHAR(100) NULL;');
  assert.equal(stmts[2], 'ALTER TABLE [app].[dbo].[新订单] ADD [count] INT NOT NULL;');
  assert.equal(stmts[3], "EXEC [app].sys.sp_rename N'[dbo].[新订单].[旧列]', N'新列', N'COLUMN';");
  const dropDefaultBatch = stmts[4];
  assert.match(dropDefaultBatch, /DECLARE @ndb_default sysname, @ndb_drop_sql nvarchar\(max\)/);
  assert.match(dropDefaultBatch, /SET @ndb_drop_sql = N'ALTER TABLE \[app\]\.\[dbo\]\.\[新订单\] DROP CONSTRAINT ' \+ QUOTENAME\(@ndb_default\)/);
  assert.match(dropDefaultBatch, /IF @ndb_default IS NOT NULL EXEC\(@ndb_drop_sql\);/);
  assert.doesNotMatch(dropDefaultBatch, /EXEC\([^)]*QUOTENAME/);
  assert.equal(splitSqlStatements(dropDefaultBatch, 'mssql').length, 1);
});

test('HTTP SQL routine call generation uses engine-specific quoting/call syntax and disables unsupported signatures', async (t) => {
  const bqScalarParams = parseRoutineParameters('IN x INT64, IN tag STRING', 'postgres');
  assert.equal(
    buildRoutineExecutionSql({
      dialect: 'postgres',
      engine: 'bigquery',
      db: 'my-proj',
      schema: 'analytics',
      name: 'score_user',
      kind: 'function',
      returnType: 'INT64',
      params: bqScalarParams,
      values: { x: '7', tag: "o'clock" },
    }),
    "SELECT `my-proj`.`analytics`.`score_user`(7, 'o\\'clock') AS result;",
  );
  assert.equal(
    buildRoutineExecutionSql({
      dialect: 'postgres',
      engine: 'bigquery',
      db: 'my-proj',
      schema: 'analytics',
      name: 'active_rows',
      kind: 'function',
      returnType: 'TABLE',
      params: bqScalarParams.slice(0, 1),
      values: { x: '7' },
    }),
    'SELECT * FROM `my-proj`.`analytics`.`active_rows`(7);',
  );
  assert.equal(
    buildRoutineExecutionSql({
      dialect: 'postgres',
      engine: 'bigquery',
      db: 'my-proj',
      schema: 'analytics',
      name: 'refresh_kpi',
      kind: 'procedure',
      params: bqScalarParams.slice(0, 1),
      values: { x: '7' },
    }),
    'CALL `my-proj`.`analytics`.`refresh_kpi`(7);',
  );
  assert.equal(
    buildRoutineExecutionSql({
      dialect: 'postgres',
      engine: 'databricks',
      db: 'main',
      schema: 'sales',
      name: 'fmt',
      kind: 'function',
      returnType: 'STRING',
      params: parseRoutineParameters('IN label STRING', 'postgres'),
      values: { label: 'vip' },
    }),
    "SELECT `main`.`sales`.`fmt`('vip') AS result;",
  );
  assert.equal(
    buildRoutineExecutionSql({
      dialect: 'postgres',
      engine: 'snowflake',
      db: 'PROD',
      schema: 'PUBLIC',
      name: 'tvf_orders',
      kind: 'function',
      returnType: 'TABLE (ID NUMBER)',
      params: parseRoutineParameters('(N NUMBER)', 'postgres'),
      values: { N: '5' },
    }),
    'SELECT * FROM TABLE("PROD"."PUBLIC"."tvf_orders"(CAST(5 AS NUMBER)));',
  );
  assert.equal(
    buildRoutineExecutionSql({
      dialect: 'trino',
      engine: 'trino',
      db: 'hive',
      schema: 'default',
      name: 'add_one',
      kind: 'function',
      returnType: 'bigint',
      params: parseRoutineParameters('bigint', 'trino'),
      values: { arg_1: '9' },
    }),
    'SELECT "hive"."default"."add_one"(CAST(9 AS bigint)) AS result;',
  );
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'bigquery', kind: 'function', argumentsText: 'IN x INT64', params: bqScalarParams }), true);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'bigquery', kind: 'procedure', argumentsText: 'OUT x INT64', params: parseRoutineParameters('OUT x INT64', 'postgres') }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'trino', kind: 'function', argumentsText: 'bigint', returnType: 'TABLE', params: [] }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'rqlite', kind: 'function', argumentsText: 'x INT', params: [] }), false);

  // BigQuery TVFs with NULL data_type get returnType='TABLE' from routine_type.
  const bq = new HttpSqlDriver('bigquery');
  t.mock.method(bq as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: { accountId: 'proj' } }));
  t.mock.method(bq, 'query', async (sql: string) => {
    if (/INFORMATION_SCHEMA\.PARAMETERS/i.test(sql)) {
      return { results: [{ rows: [['tvf_spec', 'IN', 'lim', 'INT64']] }], totalExecutionMs: 0 } as never;
    }
    return { results: [{ rows: [['my_tvf', 'TABLE VALUED FUNCTION', null, 'CREATE TABLE FUNCTION ...', 'tvf_spec']] }], totalExecutionMs: 0 } as never;
  });
  const tvfs = await bq.listRoutines('proj', 'ds');
  assert.equal(tvfs[0].returnType, 'TABLE');
  assert.equal(tvfs[0].arguments, 'IN lim INT64');
});

test('SQLite combined rename+rebuild propagates foreign-key targets even with empty children and self-references', async () => {
  const driver = await sqlite();
  try {
    await driver.query(`
      CREATE TABLE parent (id INTEGER PRIMARY KEY AUTOINCREMENT, val TEXT);
      CREATE TABLE empty_child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id));
      INSERT INTO parent (val) VALUES ('a'), ('b');
      DELETE FROM parent WHERE id = 2;
      CREATE TABLE node (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES node(id));
      INSERT INTO node VALUES (1, NULL), (2, 1);
    `);

    const parentStmts = driver.generateAlterTableDdl('main', 'main', 'parent', {
      renameTableTo: 'parent_v2',
      addCheckConstraints: [{ expression: "val <> ''" }],
    }, await driver.getTableStructure('main', 'main', 'parent'));
    await driver.applyBatchMutations(parentStmts);

    // Empty child table must now reference parent_v2, not the dropped parent name.
    const childDdl = String((await driver.query("SELECT sql FROM main.sqlite_master WHERE name = 'empty_child'")).results[0].rows[0][0]);
    assert.match(childDdl, /REFERENCES\s+"?parent_v2"?/i);
    await driver.query('INSERT INTO empty_child VALUES (1, 1)');
    await assert.rejects(driver.query('INSERT INTO empty_child VALUES (2, 999)'), /FOREIGN KEY/i);
    await driver.query("INSERT INTO parent_v2 (val) VALUES ('c')");
    assert.deepEqual((await driver.query('SELECT id, val FROM parent_v2 ORDER BY id')).results[0].rows, [[1, 'a'], [3, 'c']]);

    // Self-referencing FK propagates to the renamed table too.
    const nodeStmts = driver.generateAlterTableDdl('main', 'main', 'node', {
      renameTableTo: 'tree_node',
      addCheckConstraints: [{ expression: 'id > 0' }],
    }, await driver.getTableStructure('main', 'main', 'node'));
    await driver.applyBatchMutations(nodeStmts);
    await driver.query('INSERT INTO tree_node VALUES (3, 2)');
    await assert.rejects(driver.query('INSERT INTO tree_node VALUES (4, 999)'), /FOREIGN KEY/i);

    // Renaming a column referenced by a child FK during rebuild is rejected before commit.
    await driver.query('CREATE TABLE ref_p (id INTEGER PRIMARY KEY, code TEXT UNIQUE); CREATE TABLE ref_c (c TEXT REFERENCES ref_p(code));');
    const refStruct = await driver.getTableStructure('main', 'main', 'ref_p');
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 'ref_p', {
        renameColumns: [{ from: 'code', to: 'new_code' }],
        addCheckConstraints: [{ expression: 'id > 0' }],
      }, refStruct),
      /foreign key/i,
    );
  } finally { await driver.close(); }
});

test('SQLite rebuild protects triggers on other tables, rejects incompatible AUTOINCREMENT type changes, and rejects column comments', async () => {
  const driver = await sqlite();
  try {
    // 1. Trigger on ANOTHER table writing to a renamed/dropped column blocks rebuild before committing broken triggers.
    await driver.query(`
      CREATE TABLE target (id INTEGER PRIMARY KEY AUTOINCREMENT, old_col TEXT);
      CREATE TABLE source (id INTEGER PRIMARY KEY, val TEXT);
      CREATE TABLE unrelated (id INTEGER PRIMARY KEY, x INT);
      CREATE TRIGGER tr_source_to_target AFTER INSERT ON source BEGIN
        INSERT INTO target (old_col) VALUES (new.val);
      END;
      CREATE TRIGGER tr_unrelated AFTER INSERT ON unrelated BEGIN
        SELECT 1;
      END;
      INSERT INTO source VALUES (1, 'first');
    `);
    const targetStruct = await driver.getTableStructure('main', 'main', 'target');
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 'target', {
        renameColumns: [{ from: 'old_col', to: 'new_col' }],
        addCheckConstraints: [{ expression: "new_col <> ''" }],
      }, targetStruct),
      /triggers on other tables/i,
    );
    // Inserts into source still succeed because the unsafe rebuild was rejected.
    await driver.query("INSERT INTO source VALUES (2, 'second')");
    assert.deepEqual((await driver.query('SELECT old_col FROM target ORDER BY id')).results[0].rows, [['first'], ['second']]);

    // Also protect TEMP triggers on other tables.
    await driver.query('DROP TRIGGER tr_source_to_target;');
    await driver.query('CREATE TEMP TRIGGER tr_temp_other AFTER INSERT ON source BEGIN INSERT INTO target (old_col) VALUES (new.val); END;');
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 'target', {
        dropColumns: ['old_col'],
        addCheckConstraints: [{ expression: 'id > 0' }],
      }, targetStruct),
      /triggers on other tables/i,
    );
    await driver.query('DROP TRIGGER temp.tr_temp_other;');

    // Unrelated trigger on another table does NOT block rebuilding target.
    const safeStmts = driver.generateAlterTableDdl('main', 'main', 'target', {
      renameColumns: [{ from: 'old_col', to: 'renamed_col' }],
      addCheckConstraints: [{ expression: "renamed_col <> ''" }],
    }, targetStruct);
    await driver.applyBatchMutations(safeStmts);
    assert.deepEqual((await driver.query('SELECT renamed_col FROM target ORDER BY id')).results[0].rows, [['first'], ['second']]);

    // 2. Changing an INTEGER PRIMARY KEY AUTOINCREMENT column to TEXT must reject instead of silently forcing INTEGER.
    const rebuiltStruct = await driver.getTableStructure('main', 'main', 'target');
    assert.equal(rebuiltStruct.columns[0].isAutoIncrement, true);
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 'target', {
        alterColumns: [{ name: 'id', dataType: 'TEXT' }],
      }, rebuiltStruct),
      /AUTOINCREMENT/i,
    );
    // Explicitly removing AUTOINCREMENT allows changing the column type.
    const explicitDropAuto = driver.generateAlterTableDdl('main', 'main', 'target', {
      alterColumns: [{ name: 'id', dataType: 'TEXT', isAutoIncrement: false }],
    }, rebuiltStruct);
    await driver.applyBatchMutations(explicitDropAuto);
    const afterTextPk = await driver.getTableStructure('main', 'main', 'target');
    assert.equal(afterTextPk.columns[0].dataType.toUpperCase(), 'TEXT');
    assert.equal(afterTextPk.columns[0].isAutoIncrement, false);

    // 3. Reject SQLite column and table comments in the rebuild DDL generator.
    assert.throws(
      () => buildSqliteTableRebuildDdl('main', 'main', 'target', afterTextPk, {
        alterColumns: [{ name: 'renamed_col', comment: 'unsaved comment' }],
      }),
      /comment/i,
    );
    assert.throws(
      () => buildSqliteTableRebuildDdl('main', 'main', 'target', afterTextPk, {
        tableComment: 'unsaved table comment',
        addCheckConstraints: [{ expression: 'id IS NOT NULL' }],
      }),
      /comment/i,
    );
  } finally { await driver.close(); }

  // StructureDesignerTab disables SQLite column comment editing and refuses to stage comment-only diffs.
  ensureDomShims();
  const { buildColumnAlterSpec, StructureDesignerTab } = await import('../src/ui/components/StructureDesignerTab');
  const col = { name: 'note', dataType: 'TEXT', nullable: true, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false };
  assert.equal(
    buildColumnAlterSpec('sqlite', col, { name: 'note', dataType: 'TEXT', nullable: true, unique: false, defaultValue: null, comment: 'ignored' }),
    null,
  );
  const sqliteHtml = renderToStaticMarkup(
    React.createElement(StructureDesignerTab, {
      tab: {
        id: 'st-sqlite',
        connectionId: 'c-sqlite',
        kind: 'structure',
        title: 'target (Structure)',
        database: 'main',
        schema: 'main',
        table: 'target',
        structure: { database: 'main', schema: 'main', table: 'target', columns: [col], indexes: [], foreignKeys: [], checkConstraints: [], createDdl: '' },
        triggers: [],
        pendingDiff: {},
        activeSubTab: 'columns',
        loading: false,
        applying: false,
      },
      session: {
        connectionId: 'c-sqlite',
        connection: { id: 'c-sqlite', name: 'SQLite', engine: 'sqlite', readOnly: false } as ActiveSession['connection'],
        family: 'sqlite',
      } as ActiveSession,
      t: (k) => k,
      onUpdateTab: () => {},
      onReload: () => {},
      onPreviewAlter: () => {},
      onApplyAlter: () => {},
      onOpenData: () => {},
    }),
  );
  assert.match(sqliteHtml, /placeholder="Unsupported in SQLite"[^>]*disabled=""|disabled=""[^>]*placeholder="Unsupported in SQLite"/);
});

test('HTTP SQL routine generation preserves exact numerics, escapes Snowflake backslashes, parses Trino types, and survives HttpSqlDriver.query splitting', async (t) => {
  // 1. Exact numeric preservation (no JS Number precision loss for INT64 / NUMERIC / BIGNUMERIC).
  const bqInt64 = buildRoutineExecutionSql({
    dialect: 'postgres',
    engine: 'bigquery',
    db: 'proj',
    schema: 'ds',
    name: 'echo_id',
    kind: 'function',
    returnType: 'INT64',
    params: parseRoutineParameters('IN big_id INT64, IN amt BIGNUMERIC', 'postgres'),
    values: { big_id: '9007199254740993', amt: '12345678901234567890123456789.123456789' },
  });
  assert.equal(bqInt64, "SELECT `proj`.`ds`.`echo_id`(9007199254740993, BIGNUMERIC '12345678901234567890123456789.123456789') AS result;");

  // Non-numeric input in a numeric slot is still safely quoted as a string literal.
  const bqInject = buildRoutineExecutionSql({
    dialect: 'postgres',
    engine: 'bigquery',
    db: 'proj',
    schema: 'ds',
    name: 'echo_id',
    kind: 'function',
    returnType: 'INT64',
    params: parseRoutineParameters('IN big_id INT64', 'postgres'),
    values: { big_id: '1; DROP TABLE t' },
  });
  assert.equal(bqInject, "SELECT `proj`.`ds`.`echo_id`('1; DROP TABLE t') AS result;");

  // 2. Snowflake routine arguments escape backslashes, quotes, and control chars using Snowflake rules.
  const sfCall = buildRoutineExecutionSql({
    dialect: 'postgres',
    engine: 'snowflake',
    db: 'PROD',
    schema: 'PUBLIC',
    name: 'normalize_path',
    kind: 'function',
    returnType: 'VARCHAR',
    params: parseRoutineParameters('(P VARCHAR, LABEL VARCHAR)', 'postgres'),
    values: { P: 'C:\\temp', LABEL: "O'Brien; Jr" },
  });
  assert.equal(sfCall, `SELECT "PROD"."PUBLIC"."normalize_path"(CAST('C:\\\\temp' AS VARCHAR), CAST('O\\'Brien; Jr' AS VARCHAR)) AS result;`);

  // 3. Generated BigQuery, Databricks, and Snowflake calls with backslash-escaped quotes + semicolons
  //    must execute as ONE statement through HttpSqlDriver.query (not split at ';').
  for (const engine of ['bigquery', 'databricks', 'snowflake'] as const) {
    const generated = buildRoutineExecutionSql({
      dialect: 'postgres',
      engine,
      db: 'proj',
      schema: 'ds',
      name: 'greet',
      kind: 'function',
      returnType: 'STRING',
      params: parseRoutineParameters(engine === 'snowflake' ? '(NAME VARCHAR)' : 'IN name STRING', 'postgres'),
      values: engine === 'snowflake' ? { NAME: "O'Brien; Jr\\end" } : { name: "O'Brien; Jr\\end" },
    });
    const drv = new HttpSqlDriver(engine);
    t.mock.method(drv as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: {} }));
    const executed: string[] = [];
    t.mock.method(drv as unknown as { executeSingle(s: string): Promise<object> }, 'executeSingle', async (stmt: string) => {
      executed.push(stmt);
      return { sql: stmt, columns: [], rows: [], executionMs: 0, truncated: false };
    });
    await drv.query(generated);
    assert.equal(executed.length, 1, `${engine} routine call must not split on semicolon inside escaped string`);
    assert.equal(executed[0], generated.replace(/;$/, ''));

    // Escaped trailing backslash before closing quote must still split following statement.
    executed.length = 0;
    await drv.query("SELECT 'C:\\\\'; SELECT 2;");
    assert.equal(executed.length, 2, `${engine} escaped backslash before quote must close string`);
  }

  // 4. Trino SHOW FUNCTIONS type-only lists parse multi-word types cleanly and disable Execute for non-simple types.
  const trinoParams = parseRoutineParameters('timestamp(3) with time zone, varchar', 'trino');
  assert.deepEqual(trinoParams, [
    { name: 'arg_1', mode: 'IN', dataType: 'timestamp(3) with time zone', defaultValue: undefined },
    { name: 'arg_2', mode: 'IN', dataType: 'varchar', defaultValue: undefined },
  ]);
  assert.equal(
    canGenerateRoutineExecutionSql({
      family: 'http_sql',
      engine: 'trino',
      kind: 'function',
      argumentsText: 'timestamp(3) with time zone, varchar',
      returnType: 'varchar',
      params: trinoParams,
    }),
    false,
  );
  assert.equal(
    canGenerateRoutineExecutionSql({
      family: 'http_sql',
      engine: 'trino',
      kind: 'function',
      argumentsText: 'bigint, varchar',
      returnType: 'varchar',
      params: parseRoutineParameters('bigint, varchar', 'trino'),
    }),
    true,
  );
});

test('Cassandra dropObject forwards owning table for triggers, ObjectDefTab keeps body-only routines read-only, and overloaded routine tabs stay distinct', async (t) => {
  // 1. Cassandra drop trigger includes ON "keyspace"."table" and rejects missing tableName.
  const cql = new CassandraDriver();
  const dropped: string[] = [];
  t.mock.method(cql as unknown as { executeSingle(sql: string): Promise<object> }, 'executeSingle', async (stmt: string) => {
    dropped.push(stmt);
    return { rows: [] };
  });
  await cql.dropObject('app', 'app', 'real_trigger', 'trigger', false, 'items');
  assert.equal(dropped[0], 'DROP TRIGGER IF EXISTS "real_trigger" ON "app"."items";');
  await assert.rejects(() => cql.dropObject('app', 'app', 'real_trigger', 'trigger'), /table name/i);

  // 2. Body-only Snowflake routine definitions and body-only Databricks views are read-only in ObjectDefTab,
  //    and Trino functions with complex timestamp types hide Execute.
  ensureDomShims();
  const { ObjectDefTab } = await import('../src/ui/components/ObjectDefTab');
  const sfSession = {
    connectionId: 'c-sf',
    connection: { id: 'c-sf', name: 'Snowflake', engine: 'snowflake', readOnly: false } as ActiveSession['connection'],
    family: 'http_sql',
  } as ActiveSession;
  const sfBodyRoutineHtml = renderToStaticMarkup(
    React.createElement(ObjectDefTab, {
      tab: {
        id: 'def-sf-fn',
        connectionId: 'c-sf',
        kind: 'objectDef',
        title: 'add_tax (function)',
        objectKind: 'function',
        database: 'PROD',
        schema: 'PUBLIC',
        name: 'add_tax',
        arguments: '(AMOUNT NUMBER)',
        returnType: 'NUMBER',
        definition: 'AMOUNT * 1.1',
      },
      session: sfSession,
      t: (k) => k,
      onOpenInQuery: () => {},
      onCopyDdl: () => {},
    }),
  );
  assert.doesNotMatch(sfBodyRoutineHtml, /Edit Source/);
  assert.match(sfBodyRoutineHtml, />Execute</);

  const sfCreateBodyProcHtml = renderToStaticMarkup(
    React.createElement(ObjectDefTab, {
      tab: {
        id: 'def-sf-proc',
        connectionId: 'c-sf',
        kind: 'objectDef',
        title: 'refresh_stage (procedure)',
        objectKind: 'procedure',
        database: 'PROD',
        schema: 'PUBLIC',
        name: 'refresh_stage',
        arguments: '()',
        returnType: 'VARCHAR',
        definition: 'CREATE TEMP TABLE tmp_stage (id NUMBER);',
      },
      session: sfSession,
      t: (k) => k,
      onOpenInQuery: () => {},
      onCopyDdl: () => {},
    }),
  );
  assert.doesNotMatch(sfCreateBodyProcHtml, /Edit Source/);

  const trinoSession = {
    connectionId: 'c-trino',
    connection: { id: 'c-trino', name: 'Trino', engine: 'trino', readOnly: false } as ActiveSession['connection'],
    family: 'http_sql',
  } as ActiveSession;
  const trinoTsHtml = renderToStaticMarkup(
    React.createElement(ObjectDefTab, {
      tab: {
        id: 'def-trino-ts',
        connectionId: 'c-trino',
        kind: 'objectDef',
        title: 'fmt_ts (function)',
        objectKind: 'function',
        database: 'hive',
        schema: 'default',
        name: 'fmt_ts',
        arguments: 'timestamp(3) with time zone',
        returnType: 'varchar',
        definition: '',
      },
      session: trinoSession,
      t: (k) => k,
      onOpenInQuery: () => {},
      onCopyDdl: () => {},
    }),
  );
  assert.doesNotMatch(trinoTsHtml, />Execute</);
  assert.doesNotMatch(trinoTsHtml, /Edit Source/);

  // 3. Overloaded routines in the same schema or across databases get distinct tab identities.
  const { matchesObjectDefTab } = await import('../src/ui/DatabaseWorkbench');
  const firstOverload = {
    connectionId: 'c-sf',
    objectKind: 'function' as const,
    database: 'PROD',
    schema: 'PUBLIC',
    name: 'calc',
    arguments: '(X NUMBER)',
  };
  assert.equal(matchesObjectDefTab(firstOverload, 'c-sf', { ...firstOverload }), true);
  assert.equal(matchesObjectDefTab(firstOverload, 'c-sf', { ...firstOverload, arguments: '(X NUMBER, Y VARCHAR)' }), false);
  assert.equal(matchesObjectDefTab(firstOverload, 'c-sf', { ...firstOverload, database: 'STAGING' }), false);
});

test('SQLite rebuild blocks cross-table triggers using single-quoted table names without blocking unrelated string literals', async () => {
  const driver = await sqlite();
  try {
    await driver.query(`
      CREATE TABLE target (id INTEGER PRIMARY KEY, old_col TEXT);
      CREATE TABLE source (id INTEGER PRIMARY KEY, val TEXT);
      CREATE TABLE audit (msg TEXT);
      INSERT INTO target VALUES (1, 'seed');
      CREATE TRIGGER tr_single_quoted_update AFTER INSERT ON source BEGIN
        UPDATE 'target' SET old_col = new.val WHERE id = 1;
      END;
    `);
    const targetStruct = await driver.getTableStructure('main', 'main', 'target');
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 'target', {
        renameColumns: [{ from: 'old_col', to: 'new_col' }],
        addCheckConstraints: [{ expression: "new_col <> ''" }],
      }, targetStruct),
      /triggers on other tables/i,
    );
    // Subsequent insert into source must continue working (no broken trigger / no such column).
    await driver.query("INSERT INTO source VALUES (1, 'updated')");
    assert.deepEqual((await driver.query('SELECT old_col FROM target WHERE id = 1')).results[0].rows, [['updated']]);

    // Also detect UPDATE OR IGNORE 'target', INSERT INTO 'target', schema-qualified SELECT FROM main.'target', and comma-join FROM source, 'target'.
    await driver.query('DROP TRIGGER tr_single_quoted_update;');
    for (const body of [
      "UPDATE OR IGNORE 'target' SET old_col = new.val WHERE id = 1;",
      "INSERT INTO 'target' (old_col) VALUES (new.val);",
      "INSERT INTO audit (msg) SELECT old_col FROM main.'target';",
      "INSERT INTO audit (msg) SELECT old_col FROM source, 'target';",
    ]) {
      await driver.query(`CREATE TRIGGER tr_variant AFTER INSERT ON source BEGIN ${body} END;`);
      assert.throws(
        () => driver.generateAlterTableDdl('main', 'main', 'target', {
          dropColumns: ['old_col'],
          addCheckConstraints: [{ expression: 'id > 0' }],
        }, targetStruct),
        /triggers on other tables/i,
        `expected trigger body to block rebuild: ${body}`,
      );
      await driver.query('DROP TRIGGER tr_variant;');
    }

    // A trigger that only uses 'target' as an ordinary string literal does NOT block rebuilding target.
    await driver.query(`
      CREATE TRIGGER tr_literal_only AFTER INSERT ON source BEGIN
        INSERT INTO audit (msg) VALUES ('target');
      END;
    `);
    const safeStmts = driver.generateAlterTableDdl('main', 'main', 'target', {
      renameColumns: [{ from: 'old_col', to: 'new_col' }],
      addCheckConstraints: [{ expression: "new_col <> ''" }],
    }, targetStruct);
    await driver.applyBatchMutations(safeStmts);
    await driver.query("INSERT INTO source VALUES (2, 'ok')");
    assert.deepEqual((await driver.query('SELECT msg FROM audit')).results[0].rows, [['target']]);
  } finally { await driver.close(); }
});

test('Round-4 routine SQL & HTTP SQL fixes: Databricks param 0, BigQuery procedures/decimals, Snowflake drop/$$/escapes, Trino casts, PG defaults', async (t) => {
  // 1. Databricks INFORMATION_SCHEMA.PARAMETERS numbers from 0; do not drop ordinal_position = 0.
  const dbx = new HttpSqlDriver('databricks');
  t.mock.method(dbx as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: {} }));
  const dbxQueries: string[] = [];
  t.mock.method(dbx, 'query', async (sql: string) => {
    dbxQueries.push(sql);
    if (sql.includes('information_schema.parameters')) {
      return {
        results: [{
          columns: [],
          rows: [
            ['fn_one_spec', 'IN', 'x', 'INT'],
            ['proc_out_spec', 'OUT', 'res', 'STRING'],
          ],
          rowCount: 2,
          affectedRows: 0,
          executionMs: 0,
          sql,
        }],
        totalExecutionMs: 0,
      };
    }
    return {
      results: [{
        columns: [],
        rows: [
          ['fn_one', 'FUNCTION', 'INT', 'SELECT x + 1', 'fn_one_spec'],
          ['proc_out', 'PROCEDURE', null, 'BEGIN END', 'proc_out_spec'],
        ],
        rowCount: 2,
        affectedRows: 0,
        executionMs: 0,
        sql,
      }],
      totalExecutionMs: 0,
    };
  });
  const dbxRoutines = await dbx.listRoutines('main', 'analytics');
  assert.doesNotMatch(dbxQueries[1], /ordinal_position\s*>\s*0/i);
  assert.equal(dbxRoutines[0].arguments, 'IN x INT');
  assert.equal(dbxRoutines[1].arguments, 'OUT res STRING');
  assert.equal(
    canGenerateRoutineExecutionSql({
      family: 'http_sql',
      engine: 'databricks',
      kind: 'procedure',
      argumentsText: dbxRoutines[1].arguments,
      params: parseRoutineParameters(dbxRoutines[1].arguments, 'postgres', 'databricks'),
    }),
    false,
  );

  // BigQuery still filters ordinal_position > 0 so the return value at 0 is excluded.
  const bqList = new HttpSqlDriver('bigquery');
  t.mock.method(bqList as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: { accountId: 'proj' } }));
  const bqListQueries: string[] = [];
  t.mock.method(bqList, 'query', async (sql: string) => {
    bqListQueries.push(sql);
    if (sql.includes('INFORMATION_SCHEMA.PARAMETERS')) {
      return { results: [{ columns: [], rows: [['f_spec', 'IN', 'x', 'INT64']], rowCount: 1, affectedRows: 0, executionMs: 0, sql }], totalExecutionMs: 0 };
    }
    return { results: [{ columns: [], rows: [['f', 'FUNCTION', 'INT64', 'CREATE FUNCTION proj.ds.f(x INT64) AS (x)', 'f_spec']], rowCount: 1, affectedRows: 0, executionMs: 0, sql }], totalExecutionMs: 0 };
  });
  await bqList.listRoutines('proj', 'ds');
  assert.match(bqListQueries[1], /WHERE ordinal_position > 0/);

  // 2. BigQuery CREATE OR REPLACE PROCEDURE with BEGIN ... END body submits as one statement.
  const bqExec = new HttpSqlDriver('bigquery');
  t.mock.method(bqExec as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: { accountId: 'proj' } }));
  const bqSent: string[] = [];
  t.mock.method(bqExec as unknown as { executeSingle(s: string): Promise<object> }, 'executeSingle', async (stmt: string) => {
    bqSent.push(stmt);
    return { sql: stmt, columns: [], rows: [], executionMs: 0, truncated: false };
  });
  const bqProcDdl = `CREATE OR REPLACE PROCEDURE \`proj\`.\`ds\`.\`refresh_all\`(x INT64)
BEGIN
  DECLARE y INT64 DEFAULT 1;
  IF x > 0 THEN
    SET y = CASE WHEN x > 10 THEN 10 ELSE x END;
  END IF;
  SELECT y;
END;`;
  await bqExec.query(bqProcDdl);
  assert.equal(bqSent.length, 1);
  assert.equal(bqSent[0], bqProcDdl.replace(/;$/, ''));
  // BEGIN TRANSACTION still splits normally.
  bqSent.length = 0;
  await bqExec.query('BEGIN TRANSACTION; INSERT INTO ds.t VALUES (1); COMMIT TRANSACTION;');
  assert.equal(bqSent.length, 3);

  // 3. BigQuery NUMERIC / BIGNUMERIC emit typed exact-decimal literals instead of bare FLOAT64 literals.
  const bqDecimalCall = buildRoutineExecutionSql({
    dialect: 'postgres',
    engine: 'bigquery',
    db: 'proj',
    schema: 'ds',
    name: 'calc_total',
    kind: 'function',
    returnType: 'BIGNUMERIC',
    params: parseRoutineParameters('IN a NUMERIC, IN b NUMERIC(10, 2), IN c BIGNUMERIC, IN d BIGDECIMAL, IN e NUMERIC', 'postgres', 'bigquery'),
    values: { a: '12.345', b: '-0.50', c: '1e-20', d: '99999999999999999999.123456789', e: '' },
  });
  assert.equal(
    bqDecimalCall,
    "SELECT `proj`.`ds`.`calc_total`(NUMERIC '12.345', NUMERIC '-0.50', BIGNUMERIC '1e-20', BIGNUMERIC '99999999999999999999.123456789', NULL) AS result;",
  );

  // 4. Snowflake routine Drop includes parenthesized argument types and refuses missing/unsafe signatures.
  assert.equal(formatSnowflakeRoutineDropSignature('()'), '()');
  assert.equal(formatSnowflakeRoutineDropSignature("(AMOUNT NUMBER(38, 0), LABEL VARCHAR(100) DEFAULT 'a, b')"), '(NUMBER(38, 0), VARCHAR(100))');
  assert.equal(formatSnowflakeRoutineDropSignature('("MY ARG" VARCHAR, X DOUBLE PRECISION)'), '(VARCHAR, DOUBLE PRECISION)');
  assert.equal(formatSnowflakeRoutineDropSignature(undefined), null);
  assert.equal(formatSnowflakeRoutineDropSignature('(T TABLE(A NUMBER))'), null);

  const sfDrop = new HttpSqlDriver('snowflake');
  t.mock.method(sfDrop as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: {} }));
  const sfDropSql: string[] = [];
  t.mock.method(sfDrop, 'query', async (sql: string) => {
    sfDropSql.push(sql);
    return { results: [], totalExecutionMs: 0 };
  });
  await sfDrop.dropObject('PROD', 'PUBLIC', 'calc', 'function', false, undefined, '(AMOUNT NUMBER, LABEL VARCHAR)');
  await sfDrop.dropObject('PROD', 'PUBLIC', 'refresh_stage', 'procedure', false, undefined, '()');
  assert.deepEqual(sfDropSql, [
    'DROP FUNCTION IF EXISTS "PROD"."PUBLIC"."calc"(NUMBER, VARCHAR);',
    'DROP PROCEDURE IF EXISTS "PROD"."PUBLIC"."refresh_stage"();',
  ]);
  await assert.rejects(() => sfDrop.dropObject('PROD', 'PUBLIC', 'calc', 'function'), /argument-type signature/i);
  await assert.rejects(() => sfDrop.dropObject('PROD', 'PUBLIC', 'calc', 'function', false, undefined, '(T TABLE(A NUMBER))'), /argument-type signature/i);

  // 5. Trino generated calls cast arguments (including NULL) to the selected overload's types.
  const trinoIntCall = buildRoutineExecutionSql({
    dialect: 'trino',
    engine: 'trino',
    db: 'hive',
    schema: 'default',
    name: 'f',
    kind: 'function',
    returnType: 'integer',
    params: parseRoutineParameters('integer, varchar', 'trino'),
    values: { arg_1: '9', arg_2: '' },
  });
  const trinoBigintCall = buildRoutineExecutionSql({
    dialect: 'trino',
    engine: 'trino',
    db: 'hive',
    schema: 'default',
    name: 'f',
    kind: 'function',
    returnType: 'bigint',
    params: parseRoutineParameters('bigint, decimal(10, 2)', 'trino'),
    values: { arg_1: '', arg_2: '12.34' },
  });
  assert.equal(trinoIntCall, 'SELECT "hive"."default"."f"(CAST(9 AS integer), CAST(NULL AS varchar)) AS result;');
  assert.equal(trinoBigintCall, 'SELECT "hive"."default"."f"(CAST(NULL AS bigint), CAST(12.34 AS decimal(10, 2))) AS result;');

  // 6. Comparison `<` in PostgreSQL defaults is not treated as a generic type delimiter.
  const pgCompParams = parseRoutineParameters('flag boolean DEFAULT (1 < 2), n integer DEFAULT 7', 'postgres');
  assert.deepEqual(pgCompParams, [
    { name: 'flag', mode: 'IN', dataType: 'boolean', defaultValue: '(1 < 2)' },
    { name: 'n', mode: 'IN', dataType: 'integer', defaultValue: '7' },
  ]);
  const pgUnparenComp = parseRoutineParameters('flag boolean DEFAULT 1 < 2, n integer DEFAULT 7', 'postgres', 'postgres');
  assert.deepEqual(pgUnparenComp, [
    { name: 'flag', mode: 'IN', dataType: 'boolean', defaultValue: '1 < 2' },
    { name: 'n', mode: 'IN', dataType: 'integer', defaultValue: '7' },
  ]);
  const bqGenericParams = parseRoutineParameters('IN s STRUCT<a INT64, b ARRAY<STRING>>, IN n INT64', 'postgres', 'bigquery');
  assert.deepEqual(bqGenericParams, [
    { name: 's', mode: 'IN', dataType: 'STRUCT<a INT64, b ARRAY<STRING>>', defaultValue: undefined },
    { name: 'n', mode: 'IN', dataType: 'INT64', defaultValue: undefined },
  ]);

  // 7. Snowflake dollar-quote scanner leaves `$` inside identifiers alone and recognizes `$$` only at token boundaries.
  const sfSplit = new HttpSqlDriver('snowflake');
  t.mock.method(sfSplit as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: {} }));
  const sfSent: string[] = [];
  t.mock.method(sfSplit as unknown as { executeSingle(s: string): Promise<object> }, 'executeSingle', async (stmt: string) => {
    sfSent.push(stmt);
    return { sql: stmt, columns: [], rows: [], executionMs: 0, truncated: false };
  });
  await sfSplit.query('SELECT price$usd$ FROM orders; SELECT 2;');
  assert.deepEqual(sfSent, ['SELECT price$usd$ FROM orders', 'SELECT 2']);
  sfSent.length = 0;
  await sfSplit.query('SELECT a$$b FROM orders; SELECT 2;');
  assert.deepEqual(sfSent, ['SELECT a$$b FROM orders', 'SELECT 2']);
  sfSent.length = 0;
  await sfSplit.query("CREATE PROCEDURE p() RETURNS VARCHAR AS $$ BEGIN RETURN 'a;b'; END; $$; SELECT 2;");
  assert.deepEqual(sfSent, ["CREATE PROCEDURE p() RETURNS VARCHAR AS $$ BEGIN RETURN 'a;b'; END; $$", 'SELECT 2']);
  assert.equal(splitSqlStatements('SELECT price$usd$ FROM orders; SELECT 2;', 'postgres').length, 2);

  // 8. Snowflake & Databricks metadata schema filters escape backslashes and apostrophes.
  const sfMeta = new HttpSqlDriver('snowflake');
  t.mock.method(sfMeta as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: {} }));
  const sfMetaSql: string[] = [];
  t.mock.method(sfMeta, 'query', async (sql: string) => {
    sfMetaSql.push(sql);
    return { results: [{ columns: [], rows: [], rowCount: 0, affectedRows: 0, executionMs: 0, sql }], totalExecutionMs: 0 };
  });
  await sfMeta.listViews('PROD', "a\\tb'c");
  await sfMeta.listRoutines('PROD', "a\\tb'c");
  assert.ok(sfMetaSql[0].includes("WHERE table_schema = 'a\\\\tb\\'c'"));
  assert.ok(sfMetaSql[1].includes("WHERE function_schema = 'a\\\\tb\\'c'"));
  assert.ok(sfMetaSql[1].includes("WHERE procedure_schema = 'a\\\\tb\\'c'"));

  const dbxMeta = new HttpSqlDriver('databricks');
  t.mock.method(dbxMeta as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: {} }));
  const dbxMetaSql: string[] = [];
  t.mock.method(dbxMeta, 'query', async (sql: string) => {
    dbxMetaSql.push(sql);
    if (sql.includes('information_schema.routines')) {
      return { results: [{ columns: [], rows: [['fn', 'FUNCTION', 'INT', 'SELECT 1', 'fn']], rowCount: 1, affectedRows: 0, executionMs: 0, sql }], totalExecutionMs: 0 };
    }
    return { results: [{ columns: [], rows: [], rowCount: 0, affectedRows: 0, executionMs: 0, sql }], totalExecutionMs: 0 };
  });
  await dbxMeta.listViews('cat', 'a\\tb');
  await dbxMeta.listRoutines('cat', 'a\\tb');
  assert.ok(dbxMetaSql[0].includes("WHERE table_schema = 'a\\\\tb'"));
  assert.ok(dbxMetaSql[1].includes("WHERE routine_schema = 'a\\\\tb'"));
  assert.ok(dbxMetaSql[2].includes("WHERE specific_schema = 'a\\\\tb'"));

  // 9. CreateTableDrawer initializes Auto Increment off for ClickHouse (valid preview, enabled Create button) and on for PostgreSQL.
  ensureDomShims();
  const { CreateTableDrawer } = await import('../src/ui/components/AuxDrawers');
  const chHtml = renderToStaticMarkup(
    React.createElement(CreateTableDrawer, {
      target: { connectionId: 'c-ch', database: 'default', schema: 'default' },
      session: {
        connectionId: 'c-ch',
        connection: { id: 'c-ch', name: 'ClickHouse', engine: 'clickhouse', readOnly: false } as ActiveSession['connection'],
        family: 'clickhouse',
        driver: new ClickHouseDriver(),
      } as unknown as ActiveSession,
      t: (k) => k,
      onCreated: () => {},
      onClose: () => {},
    }),
  );
  assert.doesNotMatch(chHtml, /Auto-increment columns are unsupported/i);
  assert.match(chHtml, /CREATE TABLE IF NOT EXISTS/);
  assert.doesNotMatch(chHtml, /<button[^>]*disabled=""[^>]*>[^<]*Create Table<\/button>/);

  const pgMockDriver = {
    dialect: 'postgres',
    generateCreateTableDdl: (db: string, schema: string, spec: Parameters<typeof buildCreateTableDdl>[3]) =>
      buildCreateTableDdl('postgres', db, schema, spec),
  } as unknown as RelationalDriver;
  const pgHtml = renderToStaticMarkup(
    React.createElement(CreateTableDrawer, {
      target: { connectionId: 'c-pg', database: 'app', schema: 'public' },
      session: {
        connectionId: 'c-pg',
        connection: { id: 'c-pg', name: 'Postgres', engine: 'postgres', readOnly: false } as ActiveSession['connection'],
        family: 'postgres',
        driver: pgMockDriver,
      } as unknown as ActiveSession,
      t: (k) => k,
      onCreated: () => {},
      onClose: () => {},
    }),
  );
  assert.match(pgHtml, /BIGSERIAL/);
});

test('Round-5 SQLite rebuild preserves double-quoted dependent views via native rename and refuses unsafe view drops/chains', async () => {
  const driver = await sqlite();
  try {
    // 1. Exact repro: double-quoted column "value" in a dependent view must still return stored data after rename + ADD CHECK.
    await driver.query(`
      CREATE TABLE t (id INTEGER, "value" TEXT);
      INSERT INTO t VALUES (1, 'stored');
      CREATE VIEW v AS SELECT "value" FROM t;
      CREATE TEMP VIEW tv AS SELECT "value" FROM t;
    `);
    assert.deepEqual((await driver.query('SELECT * FROM v')).results[0].rows, [['stored']]);
    const tStruct = await driver.getTableStructure('main', 'main', 't');
    const renameCheckStmts = driver.generateAlterTableDdl('main', 'main', 't', {
      renameColumns: [{ from: 'value', to: 'renamed_value' }],
      addCheckConstraints: [{ expression: "renamed_value <> ''" }],
    }, tStruct);
    assert.ok(renameCheckStmts.some((s) => /ALTER TABLE "main"\."t" RENAME COLUMN "value" TO "renamed_value";/i.test(s)));
    await driver.applyBatchMutations(renameCheckStmts);
    assert.deepEqual((await driver.query('SELECT * FROM v')).results[0].rows, [['stored']]);
    assert.deepEqual((await driver.query('SELECT * FROM temp.tv')).results[0].rows, [['stored']]);
    const rewrittenViewSql = String((await driver.query("SELECT sql FROM sqlite_master WHERE name = 'v'")).results[0].rows[0][0]);
    assert.match(rewrittenViewSql, /renamed_value/);
    // New CHECK constraint is enforced.
    await assert.rejects(driver.query("INSERT INTO t VALUES (2, '')"), /CHECK constraint failed/i);

    // Combined column rename + table rename + CHECK also preserves dependent view values.
    await driver.query(`
      CREATE TABLE t_both (id INTEGER, "value" TEXT);
      INSERT INTO t_both VALUES (1, 'stored');
      CREATE VIEW v_both AS SELECT "value" FROM t_both;
      CREATE TEMP VIEW tv_both AS SELECT "value" FROM t_both;
    `);
    const tBothStruct = await driver.getTableStructure('main', 'main', 't_both');
    const renameBothStmts = driver.generateAlterTableDdl('main', 'main', 't_both', {
      renameTableTo: 't_both_v2',
      renameColumns: [{ from: 'value', to: 'final_value' }],
      addCheckConstraints: [{ expression: 'id > 0' }],
    }, tBothStruct);
    await driver.applyBatchMutations(renameBothStmts);
    assert.deepEqual((await driver.query('SELECT * FROM v_both')).results[0].rows, [['stored']]);
    assert.deepEqual((await driver.query('SELECT * FROM temp.tv_both')).results[0].rows, [['stored']]);

    // 2. Dropping a double-quoted column used by a view refuses instead of silently turning "value" into string literal 'value'.
    await driver.query(`
      CREATE TABLE t_drop_dq (id INTEGER, "value" TEXT);
      INSERT INTO t_drop_dq VALUES (1, 'stored');
      CREATE VIEW v_drop_dq AS SELECT "value" FROM t_drop_dq;
    `);
    const dropDqStruct = await driver.getTableStructure('main', 'main', 't_drop_dq');
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 't_drop_dq', {
        dropColumns: ['value'],
        addCheckConstraints: [{ expression: 'id > 0' }],
      }, dropDqStruct),
      /dependent view "v_drop_dq"/i,
    );
    assert.deepEqual((await driver.query('SELECT * FROM v_drop_dq')).results[0].rows, [['stored']]);

    // 3. Indirect chained views and CTE views that SQLite cannot rewrite automatically are rejected instead of silently changing results.
    await driver.query(`
      CREATE TABLE t_chain (id INTEGER, "value" TEXT);
      INSERT INTO t_chain VALUES (1, 'stored');
      CREATE VIEW v_base AS SELECT * FROM t_chain;
      CREATE VIEW v_indirect AS SELECT "value" FROM v_base;
    `);
    const chainStruct = await driver.getTableStructure('main', 'main', 't_chain');
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 't_chain', {
        renameColumns: [{ from: 'value', to: 'new_value' }],
        addCheckConstraints: [{ expression: 'id > 0' }],
      }, chainStruct),
      /dependent view "v_indirect"/i,
    );
    await driver.query('DROP VIEW v_indirect; DROP VIEW v_base; CREATE VIEW v_cte AS WITH c AS (SELECT * FROM t_chain) SELECT "value" FROM c;');
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 't_chain', {
        renameColumns: [{ from: 'value', to: 'new_value' }],
        addCheckConstraints: [{ expression: 'id > 0' }],
      }, chainStruct),
      /dependent view "v_cte"/i,
    );
  } finally { await driver.close(); }
});

test('Round-5 routine SQL, splitter, DROP SQL, and ClickHouse CHECK constraints fixes', async (t) => {
  // 1. Snowflake Execute casts arguments (including NULL) to the selected overload's types and disables unsupported types.
  const sfFloatCall = buildRoutineExecutionSql({
    dialect: 'postgres',
    engine: 'snowflake',
    db: 'PROD',
    schema: 'PUBLIC',
    name: 'P',
    kind: 'procedure',
    params: parseRoutineParameters('(X FLOAT)', 'postgres', 'snowflake'),
    values: { X: '1' },
  });
  const sfNumberCall = buildRoutineExecutionSql({
    dialect: 'postgres',
    engine: 'snowflake',
    db: 'PROD',
    schema: 'PUBLIC',
    name: 'P',
    kind: 'procedure',
    params: parseRoutineParameters('(X NUMBER)', 'postgres', 'snowflake'),
    values: { X: '1' },
  });
  assert.equal(sfFloatCall, 'CALL "PROD"."PUBLIC"."P"(CAST(1 AS FLOAT));');
  assert.equal(sfNumberCall, 'CALL "PROD"."PUBLIC"."P"(CAST(1 AS NUMBER));');
  assert.notEqual(sfFloatCall, sfNumberCall);

  const sfNullFloat = buildRoutineExecutionSql({
    dialect: 'postgres',
    engine: 'snowflake',
    db: 'PROD',
    schema: 'PUBLIC',
    name: 'P',
    kind: 'procedure',
    params: parseRoutineParameters('(X FLOAT, Y NUMBER(10, 2))', 'postgres', 'snowflake'),
    values: { X: '', Y: 'NULL' },
  });
  assert.equal(sfNullFloat, 'CALL "PROD"."PUBLIC"."P"(CAST(NULL AS FLOAT), CAST(NULL AS NUMBER(10, 2)));');

  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'snowflake', kind: 'procedure', argumentsText: '(X FLOAT)' }), true);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'snowflake', kind: 'procedure', argumentsText: '()' }), true);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'snowflake', kind: 'procedure', argumentsText: '("MY ARG" VARCHAR, X DOUBLE PRECISION)' }), true);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'snowflake', kind: 'procedure', argumentsText: '(V VARIANT)' }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'snowflake', kind: 'procedure', argumentsText: '(A ARRAY)' }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'snowflake', kind: 'procedure', argumentsText: '(T TABLE(A NUMBER))' }), false);

  // 2. BigQuery splitter treats BEGIN as a procedural opener only in block context, not as an alias/identifier.
  const bqSplit = new HttpSqlDriver('bigquery');
  t.mock.method(bqSplit as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: { accountId: 'proj' } }));
  const bqSent: string[] = [];
  t.mock.method(bqSplit as unknown as { executeSingle(s: string): Promise<object> }, 'executeSingle', async (stmt: string) => {
    bqSent.push(stmt);
    return { sql: stmt, columns: [], rows: [], executionMs: 0, truncated: false };
  });
  await bqSplit.query('SELECT 1 AS begin; SELECT 2;');
  assert.deepEqual(bqSent, ['SELECT 1 AS begin', 'SELECT 2']);

  for (const twoStmtSql of [
    'SELECT begin FROM ds.t; SELECT 2;',
    'WITH begin AS (SELECT 1) SELECT * FROM begin; SELECT 2;',
    'CREATE TABLE ds.t (begin INT64); SELECT 2;',
  ]) {
    bqSent.length = 0;
    await bqSplit.query(twoStmtSql);
    assert.equal(bqSent.length, 2, `expected two statements for: ${twoStmtSql}`);
  }

  // Real BigQuery procedural blocks (including params/aliases named begin/end and labels) still stay intact.
  bqSent.length = 0;
  await bqSplit.query(`CREATE OR REPLACE PROCEDURE \`proj\`.\`ds\`.\`p\`(begin INT64)
BEGIN
  SELECT begin AS end;
  IF begin > 0 THEN
    BEGIN
      SELECT 1 AS begin;
    END;
  END IF;
END;
SELECT 2;`);
  assert.equal(bqSent.length, 2);
  assert.match(bqSent[0], /^CREATE OR REPLACE PROCEDURE/);
  assert.equal(bqSent[1], 'SELECT 2');

  bqSent.length = 0;
  await bqSplit.query('lbl: BEGIN DECLARE x INT64 DEFAULT 1; SELECT x AS begin; END; SELECT 2;');
  assert.equal(bqSent.length, 2);
  assert.equal(bqSent[1], 'SELECT 2');

  // 3. Trino & PrestoSQL DROP FUNCTION include parenthesized signatures (including 0-arg ()) in preview & execution.
  assert.equal(formatTrinoRoutineDropSignature(''), '()');
  assert.equal(formatTrinoRoutineDropSignature('bigint, decimal(10, 2)'), '(bigint, decimal(10, 2))');
  assert.equal(formatTrinoRoutineDropSignature('array(varchar), timestamp(3) with time zone'), '(array(varchar), timestamp(3) with time zone)');
  assert.equal(formatTrinoRoutineDropSignature(undefined), null);
  assert.equal(formatTrinoRoutineDropSignature('bigint; DROP TABLE x'), null);
  assert.equal(canDropRoutineObject('trino', { kind: 'function', arguments: '' }), true);
  assert.equal(canDropRoutineObject('trino', { kind: 'function', arguments: undefined }), false);
  assert.equal(canDropRoutineObject('prestosql', { kind: 'function', arguments: 'bigint; DROP TABLE x' }), false);

  for (const engine of ['trino', 'prestosql'] as const) {
    const drv = new HttpSqlDriver(engine);
    t.mock.method(drv as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: {} }));
    const dropSqls: string[] = [];
    t.mock.method(drv, 'query', async (sql: string) => {
      dropSqls.push(sql);
      return { results: [], totalExecutionMs: 0 };
    });
    const zeroPreview = buildEngineDropObjectSql({
      dialect: 'trino',
      engine,
      db: 'hive',
      schema: 'default',
      name: 'zero_arg',
      kind: 'function',
      routineSignature: '',
    });
    const argsPreview = buildEngineDropObjectSql({
      dialect: 'trino',
      engine,
      db: 'hive',
      schema: 'default',
      name: 'calc',
      kind: 'function',
      routineSignature: 'bigint, decimal(10, 2)',
    });
    await drv.dropObject('hive', 'default', 'zero_arg', 'function', false, undefined, '');
    await drv.dropObject('hive', 'default', 'calc', 'function', false, undefined, 'bigint, decimal(10, 2)');
    assert.equal(zeroPreview, 'DROP FUNCTION IF EXISTS "hive"."default"."zero_arg"();');
    assert.equal(argsPreview, 'DROP FUNCTION IF EXISTS "hive"."default"."calc"(bigint, decimal(10, 2));');
    assert.deepEqual(dropSqls, [zeroPreview, argsPreview]);
    await assert.rejects(() => drv.dropObject('hive', 'default', 'bad', 'function'), /argument-type signature/i);
    await assert.rejects(() => drv.dropObject('hive', 'default', 'bad', 'function', false, undefined, 'bigint; DROP TABLE x'), /argument-type signature/i);
  }

  // 4. BigQuery & Databricks DROP use native backticks, and BigQuery TVFs use DROP TABLE FUNCTION.
  const bqDrop = new HttpSqlDriver('bigquery');
  t.mock.method(bqDrop as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: { accountId: 'proj' } }));
  const bqDropSqls: string[] = [];
  t.mock.method(bqDrop, 'query', async (sql: string) => {
    bqDropSqls.push(sql);
    return { results: [], totalExecutionMs: 0 };
  });
  const bqFnPreview = buildEngineDropObjectSql({ dialect: 'trino', engine: 'bigquery', db: 'my-proj', schema: 'ds', name: 'my_fn', kind: 'function' });
  const bqTvfPreview = buildEngineDropObjectSql({ dialect: 'trino', engine: 'bigquery', db: 'my-proj', schema: 'ds', name: 'my_tvf', kind: 'table_function' });
  const bqProcPreview = buildEngineDropObjectSql({ dialect: 'trino', engine: 'bigquery', db: 'my-proj', schema: 'ds', name: 'my_proc', kind: 'procedure' });
  const bqMvPreview = buildEngineDropObjectSql({ dialect: 'trino', engine: 'bigquery', db: 'my-proj', schema: 'ds', name: 'my_mv', kind: 'materialized_view' });
  await bqDrop.dropObject('my-proj', 'ds', 'my_fn', 'function');
  await bqDrop.dropObject('my-proj', 'ds', 'my_tvf', 'table_function');
  await bqDrop.dropObject('my-proj', 'ds', 'my_proc', 'procedure');
  await bqDrop.dropObject('my-proj', 'ds', 'my_mv', 'materialized_view');
  assert.deepEqual(bqDropSqls, [
    'DROP FUNCTION IF EXISTS `my-proj`.`ds`.`my_fn`;',
    'DROP TABLE FUNCTION IF EXISTS `my-proj`.`ds`.`my_tvf`;',
    'DROP PROCEDURE IF EXISTS `my-proj`.`ds`.`my_proc`;',
    'DROP MATERIALIZED VIEW IF EXISTS `my-proj`.`ds`.`my_mv`;',
  ]);
  assert.deepEqual(bqDropSqls, [bqFnPreview, bqTvfPreview, bqProcPreview, bqMvPreview]);

  const dbxDrop = new HttpSqlDriver('databricks');
  t.mock.method(dbxDrop as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: {} }));
  const dbxDropSqls: string[] = [];
  t.mock.method(dbxDrop, 'query', async (sql: string) => {
    dbxDropSqls.push(sql);
    return { results: [], totalExecutionMs: 0 };
  });
  const dbxFnPreview = buildEngineDropObjectSql({ dialect: 'trino', engine: 'databricks', db: 'main', schema: 'analytics', name: 'fmt', kind: 'function' });
  const dbxProcPreview = buildEngineDropObjectSql({ dialect: 'trino', engine: 'databricks', db: 'main', schema: 'analytics', name: 'refresh', kind: 'procedure' });
  const dbxTblPreview = buildEngineDropObjectSql({ dialect: 'trino', engine: 'databricks', db: 'main', schema: 'analytics', name: 'events', kind: 'table' });
  await dbxDrop.dropObject('main', 'analytics', 'fmt', 'function');
  await dbxDrop.dropObject('main', 'analytics', 'refresh', 'procedure');
  await dbxDrop.dropObject('main', 'analytics', 'events', 'table');
  assert.deepEqual(dbxDropSqls, [
    'DROP FUNCTION IF EXISTS `main`.`analytics`.`fmt`;',
    'DROP PROCEDURE IF EXISTS `main`.`analytics`.`refresh`;',
    'DROP TABLE IF EXISTS `main`.`analytics`.`events`;',
  ]);
  assert.deepEqual(dbxDropSqls, [dbxFnPreview, dbxProcPreview, dbxTblPreview]);

  // 5. BigQuery Execute disables unsupported complex argument types (ARRAY/STRUCT/JSON/BYTES/DATE) in both helper and ObjectDefTab.
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'bigquery', kind: 'function', argumentsText: 'IN arr ARRAY<INT64>' }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'bigquery', kind: 'function', argumentsText: 'IN s STRUCT<a INT64, b STRING>' }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'bigquery', kind: 'function', argumentsText: 'IN payload JSON' }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'bigquery', kind: 'function', argumentsText: 'IN raw BYTES' }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'bigquery', kind: 'function', argumentsText: 'IN d DATE' }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'bigquery', kind: 'function', argumentsText: 'IN x INT64, IN n NUMERIC(10, 2), IN tag STRING, IN ok BOOL' }), true);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'bigquery', kind: 'function', argumentsText: '' }), true);

  ensureDomShims();
  const { ObjectDefTab } = await import('../src/ui/components/ObjectDefTab');
  const bqArrayHtml = renderToStaticMarkup(
    React.createElement(ObjectDefTab, {
      tab: {
        id: 'def-bq-arr',
        connectionId: 'c-bq',
        kind: 'objectDef',
        objectKind: 'function',
        title: 'sum_arr',
        database: 'proj',
        schema: 'ds',
        name: 'sum_arr',
        arguments: 'IN arr ARRAY<INT64>',
        returnType: 'INT64',
        definition: 'CREATE FUNCTION `proj`.`ds`.`sum_arr`(arr ARRAY<INT64>) RETURNS INT64 AS (0)',
      },
      session: {
        connectionId: 'c-bq',
        connection: { id: 'c-bq', name: 'BQ', engine: 'bigquery', readOnly: false } as ActiveSession['connection'],
        family: 'http_sql',
      } as ActiveSession,
      t: (k) => k,
      onOpenInQuery: () => {},
      onCopyDdl: () => {},
    }),
  );
  assert.doesNotMatch(bqArrayHtml, />Execute</);

  const sfVariantHtml = renderToStaticMarkup(
    React.createElement(ObjectDefTab, {
      tab: {
        id: 'def-sf-var',
        connectionId: 'c-sf',
        kind: 'objectDef',
        objectKind: 'procedure',
        title: 'ingest',
        database: 'PROD',
        schema: 'PUBLIC',
        name: 'ingest',
        arguments: '(PAYLOAD VARIANT)',
        definition: 'CREATE OR REPLACE PROCEDURE ingest(PAYLOAD VARIANT) RETURNS VARCHAR AS $$ BEGIN RETURN NULL; END; $$',
      },
      session: {
        connectionId: 'c-sf',
        connection: { id: 'c-sf', name: 'Snowflake', engine: 'snowflake', readOnly: false } as ActiveSession['connection'],
        family: 'http_sql',
      } as ActiveSession,
      t: (k) => k,
      onOpenInQuery: () => {},
      onCopyDdl: () => {},
    }),
  );
  assert.doesNotMatch(sfVariantHtml, />Execute</);

  // 6. ClickHouse getTableStructure parses CHECK constraints from SHOW CREATE TABLE and allows dropping them.
  const chDdl = `CREATE TABLE analytics.orders
(
    \`id\` UInt64,
    \`amount\` Decimal(10, 2),
    \`status\` String,
    \`notes\` String COMMENT 'CONSTRAINT fake CHECK (1 = 1)',
    CONSTRAINT chk_positive CHECK amount > 0,
    CONSTRAINT \`chk_status\` CHECK (status IN ('open', 'closed')),
    CONSTRAINT chk_assume ASSUME id > 0
)
ENGINE = MergeTree
ORDER BY id`;
  assert.deepEqual(parseClickHouseCheckConstraints(chDdl), [
    { name: 'chk_positive', expression: 'amount > 0' },
    { name: 'chk_status', expression: "(status IN ('open', 'closed'))" },
  ]);

  const chDriver = new ClickHouseDriver();
  t.mock.method(chDriver, 'query', async (sql: string) => {
    if (sql.includes('system.columns')) {
      return {
        results: [{
          columns: [],
          rows: [
            ['id', 'UInt64', '', 1, ''],
            ['amount', 'Decimal(10, 2)', '', 0, ''],
            ['status', 'String', '', 0, ''],
            ['notes', 'String', '', 0, 'CONSTRAINT fake CHECK (1 = 1)'],
          ],
          rowCount: 4,
          affectedRows: 0,
          executionMs: 0,
          sql,
        }],
        totalExecutionMs: 0,
      };
    }
    return {
      results: [{
        columns: [],
        rows: [[chDdl]],
        rowCount: 1,
        affectedRows: 0,
        executionMs: 0,
        sql,
      }],
      totalExecutionMs: 0,
    };
  });
  const chStruct = await chDriver.getTableStructure('analytics', 'analytics', 'orders');
  assert.deepEqual(chStruct.checkConstraints, [
    { name: 'chk_positive', expression: 'amount > 0' },
    { name: 'chk_status', expression: "(status IN ('open', 'closed'))" },
  ]);
  const chDropCheckDdl = chDriver.generateAlterTableDdl('analytics', 'analytics', 'orders', {
    dropCheckConstraints: ['chk_status'],
  });
  assert.deepEqual(chDropCheckDdl, [
    'ALTER TABLE `analytics`.`orders` DROP CONSTRAINT IF EXISTS `chk_status`;',
  ]);
});

test('Round-6 SQLite rebuild safety: stale snapshot/preview rejection, duplicate CHECK names, quoted types, oversized UNIQUE index', async () => {
  const driver = await sqlite();
  try {
    // 1. P1: Stale Structure Designer snapshot must be rejected instead of silently dropping newly added/populated columns.
    await driver.query("CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO accounts VALUES (1, 'ada');");
    const staleStruct = await driver.getTableStructure('main', 'main', 'accounts');
    await driver.query('ALTER TABLE accounts ADD COLUMN balance INT; UPDATE accounts SET balance = 999 WHERE id = 1;');
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 'accounts', {
        addCheckConstraints: [{ name: 'chk_name', expression: "name <> ''" }],
      }, staleStruct),
      /changed|fresh preview/i,
    );
    assert.deepEqual((await driver.query('SELECT id, name, balance FROM accounts')).results[0].rows, [[1, 'ada', 999]]);

    // Also reject applying a preview generated before another concurrent column addition.
    const freshStruct = await driver.getTableStructure('main', 'main', 'accounts');
    const previewStmts = driver.generateAlterTableDdl('main', 'main', 'accounts', {
      addCheckConstraints: [{ name: 'chk_name', expression: "name <> ''" }],
    }, freshStruct);
    await driver.query("ALTER TABLE accounts ADD COLUMN note TEXT; UPDATE accounts SET note = 'keep' WHERE id = 1;");
    await assert.rejects(driver.applyBatchMutations(previewStmts), /changed|fresh preview/i);
    assert.deepEqual((await driver.query('SELECT id, name, balance, note FROM accounts')).results[0].rows, [[1, 'ada', 999, 'keep']]);

    // After refreshing to a fresh snapshot, rebuild succeeds and preserves all columns and data.
    const latestStruct = await driver.getTableStructure('main', 'main', 'accounts');
    await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'accounts', {
      addCheckConstraints: [{ name: 'chk_name', expression: "name <> ''" }],
    }, latestStruct));
    assert.deepEqual((await driver.query('SELECT id, name, balance, note FROM accounts')).results[0].rows, [[1, 'ada', 999, 'keep']]);
    await assert.rejects(driver.query("INSERT INTO accounts VALUES (2, '', 0, 'x')"), /CHECK/i);

    // 2. P2 #3: Duplicate SQLite CHECK constraint names must not drop every matching constraint.
    await driver.query(
      'CREATE TABLE dup_chk (a INT, b INT, c INT, CONSTRAINT dup CHECK (a > 0), CONSTRAINT dup CHECK (b > 0), CONSTRAINT keep_me CHECK (c > 0));',
    );
    await driver.query('INSERT INTO dup_chk VALUES (1, 1, 1);');
    const dupStruct = await driver.getTableStructure('main', 'main', 'dup_chk');
    assert.equal(dupStruct.checkConstraints.length, 3);
    assert.throws(
      () => driver.generateAlterTableDdl('main', 'main', 'dup_chk', {
        dropCheckConstraints: ['dup'],
      }, dupStruct),
      /share that name/i,
    );
    // Dropping a uniquely named CHECK on the same table still succeeds and preserves both duplicate-named CHECKs.
    await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'dup_chk', {
      dropCheckConstraints: ['keep_me'],
    }, dupStruct));
    await assert.rejects(driver.query('INSERT INTO dup_chk VALUES (-1, 1, -5)'), /CHECK/i);
    await assert.rejects(driver.query('INSERT INTO dup_chk VALUES (1, -1, -5)'), /CHECK/i);
    await driver.query('INSERT INTO dup_chk VALUES (1, 1, -5)');

    // StructureDesignerTab disables Drop controls for duplicate-named CHECK constraints while keeping unique ones enabled.
    ensureDomShims();
    const { StructureDesignerTab } = await import('../src/ui/components/StructureDesignerTab');
    const dupHtml = renderToStaticMarkup(
      React.createElement(StructureDesignerTab, {
        tab: {
          id: 'struct-dup',
          connectionId: 'c-sqlite',
          kind: 'structure',
          title: 'dup_chk (Structure)',
          database: 'main',
          schema: 'main',
          table: 'dup_chk',
          structure: dupStruct,
          triggers: [],
          pendingDiff: {},
          activeSubTab: 'checks',
          loading: false,
          applying: false,
          dirty: false,
        },
        session: {
          connectionId: 'c-sqlite',
          connection: { id: 'c-sqlite', name: 'SQLite', engine: 'sqlite', readOnly: false } as ActiveSession['connection'],
          family: 'sqlite',
        } as ActiveSession,
        t: (k) => k,
        onUpdateTab: () => {},
        onReload: () => {},
        onPreviewAlter: () => {},
        onApplyAlter: () => {},
        onOpenData: () => {},
      }),
    );
    const dropMatches = [...dupHtml.matchAll(/<button[^>]*>Drop<\/button>/g)].map((m) => m[0]);
    assert.equal(dropMatches.length, 3);
    assert.match(dropMatches[0], /disabled=""/);
    assert.match(dropMatches[1], /disabled=""/);
    assert.doesNotMatch(dropMatches[2], /disabled=/);

    // 3. P2 #4: Preserve exact declared SQLite types and quoting during rebuilds (e.g. "INTEGER " PRIMARY KEY is NOT a rowid alias).
    await driver.query('CREATE TABLE quoted_pk (id "INTEGER " PRIMARY KEY, tag "PRIMARY KEY", val TEXT);');
    await driver.query("INSERT INTO quoted_pk (rowid, id, tag, val) VALUES (55, 20, 't', 'hello');");
    const quotedStruct = await driver.getTableStructure('main', 'main', 'quoted_pk');
    assert.equal(quotedStruct.columns[0].declaredDataType, 'INTEGER ');
    assert.equal(quotedStruct.columns[0].nullable, true);
    assert.equal(quotedStruct.columns[0].isAutoIncrement, false);
    assert.equal(quotedStruct.columns[1].declaredDataType, 'PRIMARY KEY');
    assert.equal(quotedStruct.columns[1].isPrimaryKey, false);

    await driver.applyBatchMutations(driver.generateAlterTableDdl('main', 'main', 'quoted_pk', {
      addCheckConstraints: [{ name: 'chk_val', expression: "val <> ''" }],
    }, quotedStruct));
    assert.deepEqual(
      (await driver.query('SELECT rowid, id, tag, val FROM quoted_pk')).results[0].rows,
      [[55, 20, 't', 'hello']],
    );
    const rebuiltQuotedStruct = await driver.getTableStructure('main', 'main', 'quoted_pk');
    assert.equal(rebuiltQuotedStruct.columns[0].declaredDataType, 'INTEGER ');
    assert.equal(rebuiltQuotedStruct.columns[1].declaredDataType, 'PRIMARY KEY');
    assert.equal(rebuiltQuotedStruct.columns[1].isPrimaryKey, false);

    // 4. P3 #9: Oversized (>8 KiB) UNIQUE index definition must not make getTableStructure throw.
    await driver.query('CREATE TABLE big_idx_t (id INTEGER PRIMARY KEY, code TEXT);');
    await driver.query(`CREATE UNIQUE INDEX idx_big_code ON big_idx_t(code /* ${'x'.repeat(9000)} */);`);
    const bigStruct = await driver.getTableStructure('main', 'main', 'big_idx_t');
    assert.equal(bigStruct.columns.length, 2);
    assert.ok(bigStruct.indexes.some((idx) => idx.name === 'idx_big_code' && idx.unique));
    assert.equal(bigStruct.columns[1].unique, false);
  } finally {
    await driver.close();
  }
});

test('Round-6 Schema Diff manual rebuild, PostgreSQL Multi-DB, Databricks gating, ClickHouse CHECK arrays, Presto default namespace', async (t) => {
  // 1. P2 #2: Schema Diff keeps reporting SQLite FK/CHECK/column-alter diffs and marks them as requiring manual rebuild.
  const leftSqlite: SchemaSnapshot = {
    dialect: 'sqlite',
    database: 'main',
    schema: 'main',
    tables: [{
      database: 'main',
      schema: 'main',
      table: 'orders',
      columns: [
        { name: 'id', dataType: 'INTEGER', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: true },
        { name: 'amount', dataType: 'INT', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false },
      ],
      indexes: [],
      foreignKeys: [{
        name: 'fk_old',
        columns: ['id'],
        referencedSchema: 'main',
        referencedTable: 'legacy',
        referencedColumns: ['id'],
      }],
      checkConstraints: [{ name: 'chk_old', expression: 'amount >= 0' }],
      createDdl: '',
    }],
  };
  const rightSqlite: SchemaSnapshot = {
    dialect: 'sqlite',
    database: 'main',
    schema: 'main',
    tables: [{
      database: 'main',
      schema: 'main',
      table: 'orders',
      columns: [
        { name: 'id', dataType: 'INTEGER', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: true },
        { name: 'amount', dataType: 'REAL', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false },
        { name: 'note', dataType: 'TEXT', nullable: true, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false },
      ],
      indexes: [],
      foreignKeys: [{
        name: 'fk_new',
        columns: ['id'],
        referencedSchema: 'main',
        referencedTable: 'customers',
        referencedColumns: ['id'],
      }],
      checkConstraints: [{ name: 'chk_new', expression: 'amount > 0' }],
      createDdl: '',
    }],
  };
  const sqliteDiff = diffSchemas(leftSqlite, rightSqlite);
  assert.equal(sqliteDiff.modifiedTables.length, 1);
  assert.equal(sqliteDiff.modifiedTables[0].addedForeignKeys?.length, 1);
  assert.equal(sqliteDiff.modifiedTables[0].droppedForeignKeys?.length, 1);
  assert.equal(sqliteDiff.modifiedTables[0].addedCheckConstraints?.length, 1);
  assert.equal(sqliteDiff.modifiedTables[0].droppedCheckConstraints?.length, 1);
  const addColItem = sqliteDiff.items.find((i) => i.kind === 'column' && i.action === 'add');
  assert.ok(addColItem && addColItem.sql.length === 1 && !addColItem.requiresManualRebuild);
  for (const kind of ['foreign_key', 'check_constraint'] as const) {
    for (const action of ['add', 'drop'] as const) {
      const item = sqliteDiff.items.find((i) => i.kind === kind && i.action === action);
      assert.ok(item, `expected ${action} ${kind} item`);
      assert.equal(item.requiresManualRebuild, true);
      assert.deepEqual(item.sql, []);
      assert.match(item.summary, /requires manual rebuild/i);
    }
  }
  const modColItem = sqliteDiff.items.find((i) => i.kind === 'column' && i.action === 'modify');
  assert.ok(modColItem && modColItem.requiresManualRebuild === true && modColItem.sql.length === 0);
  assert.equal(sqliteDiff.migrationStatements.length, 1);
  assert.match(sqliteDiff.migrationSql, /ADD COLUMN "note" TEXT/);

  // 2. P2 #5: PostgreSQL Multi-DB must not reconnect / call switchDatabase when no database switch was attempted.
  const pgCalls: string[] = [];
  let pgCurrent = 'appdb';
  const pgDriver = {
    family: 'postgres',
    engine: 'postgres',
    async switchDatabase(database: string) {
      pgCurrent = database;
      pgCalls.push(`use:${database}`);
      return {} as never;
    },
    async query(sql: string, options: { database: string }) {
      pgCalls.push(`query:${options.database}`);
      if (sql.includes('FAIL')) throw new Error('syntax error');
      return { results: [{ sql, rows: [[pgCurrent]] }], totalExecutionMs: 1 };
    },
  } as unknown as RelationalDriver;

  await assert.rejects(
    executeMultiDatabaseQuery(pgDriver, 'SELECT FAIL', ['appdb'], 'appdb'),
    MultiDatabaseQueryError,
  );
  assert.deepEqual(pgCalls, ['query:appdb']);
  pgCalls.length = 0;

  await executeMultiDatabaseQuery(pgDriver, 'SELECT 1', ['appdb'], 'appdb');
  assert.deepEqual(pgCalls, ['query:appdb']);
  pgCalls.length = 0;

  await assert.rejects(
    executeMultiDatabaseQuery(pgDriver, 'SELECT FAIL', ['otherdb'], 'appdb'),
    MultiDatabaseQueryError,
  );
  assert.deepEqual(pgCalls, ['use:otherdb', 'query:otherdb', 'use:appdb']);
  pgCalls.length = 0;

  await executeMultiDatabaseQuery(pgDriver, 'SELECT 1', ['otherdb', 'appdb'], 'appdb');
  assert.deepEqual(pgCalls, ['use:otherdb', 'query:otherdb', 'use:appdb', 'query:appdb']);

  // 3. P2 #6: Databricks Execute is gated via canGenerateRoutineExecutionSql for ARRAY/MAP/STRUCT and non-scalar types.
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'databricks', kind: 'function', argumentsText: 'IN arr ARRAY<INT>' }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'databricks', kind: 'function', argumentsText: 'IN m MAP<STRING, INT>' }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'databricks', kind: 'function', argumentsText: 'IN s STRUCT<a: INT, b: STRING>' }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'databricks', kind: 'function', argumentsText: 'IN v VARIANT' }), false);
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'databricks', kind: 'function', argumentsText: 'IN d DATE' }), false);
  assert.equal(
    canGenerateRoutineExecutionSql({
      family: 'http_sql',
      engine: 'databricks',
      kind: 'function',
      argumentsText: 'IN x INT, IN n DECIMAL(10, 2), IN tag STRING, IN ok BOOLEAN',
    }),
    true,
  );
  assert.equal(canGenerateRoutineExecutionSql({ family: 'http_sql', engine: 'databricks', kind: 'function', argumentsText: '' }), true);

  ensureDomShims();
  const { ObjectDefTab } = await import('../src/ui/components/ObjectDefTab');
  const dbxArrayHtml = renderToStaticMarkup(
    React.createElement(ObjectDefTab, {
      tab: {
        id: 'def-dbx-arr',
        connectionId: 'c-dbx',
        kind: 'objectDef',
        objectKind: 'function',
        title: 'sum_array',
        database: 'main',
        schema: 'analytics',
        name: 'sum_array',
        arguments: 'IN arr ARRAY<INT>',
        definition: 'CREATE FUNCTION sum_array(arr ARRAY<INT>) RETURNS INT RETURN aggregate(arr, 0, (acc, x) -> acc + x)',
      },
      session: {
        connectionId: 'c-dbx',
        connection: { id: 'c-dbx', name: 'Databricks', engine: 'databricks', readOnly: false } as ActiveSession['connection'],
        family: 'http_sql',
      } as ActiveSession,
      t: (k) => k,
      onOpenInQuery: () => {},
      onCopyDdl: () => {},
    }),
  );
  assert.doesNotMatch(dbxArrayHtml, />Execute</);

  // 4. P2 #7: ClickHouse CHECK parser preserves commas inside [1, 2] array literals.
  const chArrayDdl = `CREATE TABLE analytics.flags_tbl
(
    \`id\` UInt64,
    \`flags\` Array(Int32),
    \`amount\` Int32,
    CONSTRAINT c_flags CHECK flags = [1, 2],
    CONSTRAINT c_nested CHECK has([[1, 2], [3, 4]], flags),
    CONSTRAINT c_amount CHECK amount > 0
)
ENGINE = MergeTree
ORDER BY id`;
  assert.deepEqual(parseClickHouseCheckConstraints(chArrayDdl), [
    { name: 'c_flags', expression: 'flags = [1, 2]' },
    { name: 'c_nested', expression: 'has([[1, 2], [3, 4]], flags)' },
    { name: 'c_amount', expression: 'amount > 0' },
  ]);

  // 5. P2 #8: Presto SHOW FUNCTIONS lists unqualified routines in the server's default namespace while excluding built-ins and temporary functions.
  const prestoDefault = new HttpSqlDriver('prestosql');
  t.mock.method(prestoDefault as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: {} }));
  const prestoQueries: string[] = [];
  t.mock.method(prestoDefault, 'query', async (sql: string) => {
    prestoQueries.push(sql);
    return {
      results: [{
        columns: [
          { name: 'Function', type: 'varchar' },
          { name: 'Return Type', type: 'varchar' },
          { name: 'Argument Types', type: 'varchar' },
          { name: 'Function Type', type: 'varchar' },
          { name: 'Deterministic', type: 'boolean' },
          { name: 'Description', type: 'varchar' },
          { name: 'Variable Arity', type: 'boolean' },
          { name: 'Built In', type: 'boolean' },
          { name: 'Temporary', type: 'boolean' },
        ],
        rows: [
          ['abs', 'bigint', 'bigint', 'scalar', true, 'absolute value', false, true, false],
          ['session_tmp', 'bigint', 'bigint', 'scalar', true, '', false, false, true],
          ['default_udf', 'bigint', 'bigint', 'scalar', true, 'user fn in default ns', false, false, false],
          ['other.schema.fn', 'bigint', 'bigint', 'scalar', true, '', false, false, false],
          ['presto.default.qual_udf', 'varchar', '', 'scalar', true, '', false, false, false],
        ],
        rowCount: 5,
        affectedRows: 0,
        executionMs: 0,
        sql,
      }],
      totalExecutionMs: 0,
    };
  });
  const defaultNsRoutines = await prestoDefault.listRoutines('presto', 'default');
  assert.equal(prestoQueries[0], 'SHOW FUNCTIONS');
  assert.deepEqual(
    defaultNsRoutines.map((r) => ({ name: r.name, database: r.database, schema: r.schema, args: r.arguments })),
    [
      { name: 'default_udf', database: 'presto', schema: 'default', args: 'bigint' },
      { name: 'qual_udf', database: 'presto', schema: 'default', args: '' },
    ],
  );

  // Configured custom default namespace via config.namespace also preserves unqualified non-builtin non-temporary rows.
  const prestoCustom = new HttpSqlDriver('prestosql');
  t.mock.method(prestoCustom as unknown as { requireConnected(): object }, 'requireConnected', () => ({
    config: { namespace: 'mysql.default' },
  }));
  const customQueries: string[] = [];
  t.mock.method(prestoCustom, 'query', async (sql: string) => {
    customQueries.push(sql);
    return {
      results: [{
        columns: [
          { name: 'Function', type: 'varchar' },
          { name: 'Return Type', type: 'varchar' },
          { name: 'Argument Types', type: 'varchar' },
          { name: 'Function Type', type: 'varchar' },
          { name: 'Deterministic', type: 'boolean' },
          { name: 'Description', type: 'varchar' },
          { name: 'Variable Arity', type: 'boolean' },
          { name: 'Built In', type: 'boolean' },
          { name: 'Temporary', type: 'boolean' },
        ],
        rows: [
          ['lower', 'varchar', 'varchar', 'scalar', true, '', false, true, false],
          ['temp_calc', 'int', 'int', 'scalar', true, '', false, false, true],
          ['custom_udf', 'double', 'double', 'scalar', true, '', false, false, false],
        ],
        rowCount: 3,
        affectedRows: 0,
        executionMs: 0,
        sql,
      }],
      totalExecutionMs: 0,
    };
  });
  const customRoutines = await prestoCustom.listRoutines('mysql', 'default');
  assert.equal(customQueries[0], 'SHOW FUNCTIONS');
  assert.deepEqual(customRoutines.map((r) => r.name), ['custom_udf']);
});

test('Round-7 SQLite rebuild fixes: savepoint preservation on BEGIN failure, index/trigger fingerprint validation, and parenthesized expression defaults', async () => {
  const driver = new SqliteDriver();
  await driver.connect({ engine: 'sqlite' });
  try {
    // 1. P1 #1: Rebuild failing at BEGIN must not ROLLBACK a user's active SAVEPOINT transaction.
    await driver.query(`
      CREATE TABLE sp_items (id INTEGER PRIMARY KEY, val INTEGER NOT NULL);
      INSERT INTO sp_items VALUES (1, 10);
    `);
    const spStruct = await driver.getTableStructure('main', 'main', 'sp_items');
    const spRebuild = driver.generateAlterTableDdl(
      'main',
      'main',
      'sp_items',
      { addCheckConstraints: [{ name: 'chk_val_pos', expression: 'val > 0' }] },
      spStruct,
    );
    await driver.query('SAVEPOINT user_sp;');
    await driver.query('INSERT INTO sp_items VALUES (2, 20);');
    await assert.rejects(
      () => driver.applyBatchMutations(spRebuild),
      /cannot start a transaction within a transaction/i,
    );
    // The user's SAVEPOINT and inserted row must still be alive and releasable.
    assert.deepEqual(
      (await driver.query('SELECT id, val FROM sp_items ORDER BY id')).results[0].rows,
      [[1, 10], [2, 20]],
    );
    await driver.query('RELEASE SAVEPOINT user_sp;');
    assert.deepEqual(
      (await driver.query('SELECT id, val FROM sp_items ORDER BY id')).results[0].rows,
      [[1, 10], [2, 20]],
    );

    // Normal rebuild failure AFTER BEGIN still rolls back cleanly.
    const badCheckRebuild = driver.generateAlterTableDdl(
      'main',
      'main',
      'sp_items',
      { addCheckConstraints: [{ name: 'chk_impossible', expression: 'val > 100' }] },
      await driver.getTableStructure('main', 'main', 'sp_items'),
    );
    await assert.rejects(() => driver.applyBatchMutations(badCheckRebuild), /CHECK constraint failed/i);
    assert.equal(driver.inTransaction, false);
    assert.deepEqual(
      (await driver.query('SELECT id, val FROM sp_items ORDER BY id')).results[0].rows,
      [[1, 10], [2, 20]],
    );

    // 2. P1 #2: Stale-preview validation fingerprints index and trigger definitions (not just index names).
    await driver.query(`
      CREATE TABLE tracked (id INTEGER PRIMARY KEY, a TEXT, b TEXT);
      CREATE TABLE audit_log (msg TEXT);
      CREATE INDEX idx_same ON tracked(a);
    `);
    const loadedStruct = await driver.getTableStructure('main', 'main', 'tracked');
    // Same-name index replacement after designer load must be rejected at preview time.
    await driver.query('DROP INDEX idx_same; CREATE UNIQUE INDEX idx_same ON tracked(b);');
    assert.throws(
      () => driver.generateAlterTableDdl(
        'main',
        'main',
        'tracked',
        { addCheckConstraints: [{ name: 'chk_id', expression: 'id > 0' }] },
        loadedStruct,
      ),
      /changed since this structure snapshot was loaded/i,
    );

    // Trigger added after preview must be rejected at apply time so it is not silently dropped.
    const freshStruct = await driver.getTableStructure('main', 'main', 'tracked');
    const previewBeforeTrig = driver.generateAlterTableDdl(
      'main',
      'main',
      'tracked',
      { addCheckConstraints: [{ name: 'chk_id', expression: 'id > 0' }] },
      freshStruct,
    );
    await driver.query(`
      CREATE TRIGGER trg_after_preview AFTER INSERT ON tracked BEGIN
        INSERT INTO audit_log VALUES (NEW.a);
      END;
    `);
    await assert.rejects(
      () => driver.applyBatchMutations(previewBeforeTrig),
      /changed since this rebuild preview was generated/i,
    );

    // Same-name index replacement after preview must also be rejected at apply time.
    const previewBeforeIdxReplace = driver.generateAlterTableDdl(
      'main',
      'main',
      'tracked',
      { addCheckConstraints: [{ name: 'chk_id', expression: 'id > 0' }] },
      await driver.getTableStructure('main', 'main', 'tracked'),
    );
    await driver.query('DROP INDEX idx_same; CREATE UNIQUE INDEX idx_same ON tracked(a, b);');
    await assert.rejects(
      () => driver.applyBatchMutations(previewBeforeIdxReplace),
      /changed since this rebuild preview was generated/i,
    );

    // Fresh preview replays BOTH the updated index definition and the trigger.
    const freshRebuild = driver.generateAlterTableDdl(
      'main',
      'main',
      'tracked',
      { addCheckConstraints: [{ name: 'chk_id', expression: 'id > 0' }] },
      await driver.getTableStructure('main', 'main', 'tracked'),
    );
    await driver.applyBatchMutations(freshRebuild);
    const liveIdxSql = String(
      (await driver.query("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_same'")).results[0].rows[0]?.[0] ?? '',
    );
    assert.match(liveIdxSql, /CREATE UNIQUE INDEX/i);
    assert.match(liveIdxSql, /\(a,\s*b\)/i);
    await driver.query("INSERT INTO tracked (id, a, b) VALUES (1, 'hello', 'world');");
    assert.deepEqual((await driver.query('SELECT msg FROM audit_log')).results[0].rows, [['hello']]);

    // 3. P2 #4: Rebuild preserves required outer parentheses on SQLite expression defaults.
    await driver.query(`
      CREATE TABLE expr_defaults (
        id INTEGER PRIMARY KEY,
        lower_col TEXT DEFAULT (lower('X')),
        sum_col INTEGER DEFAULT (1 + 2),
        split_paren_col INTEGER DEFAULT ((1) + (2)),
        concat_col TEXT DEFAULT ('a' || 'b'),
        lit_col TEXT DEFAULT 'ok',
        neg_col INTEGER DEFAULT -5,
        ts_col TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    const exprStruct = await driver.getTableStructure('main', 'main', 'expr_defaults');
    const exprRebuild = driver.generateAlterTableDdl(
      'main',
      'main',
      'expr_defaults',
      { addCheckConstraints: [{ name: 'chk_expr_id', expression: 'id > 0' }] },
      exprStruct,
    );
    await driver.applyBatchMutations(exprRebuild);
    await driver.query('INSERT INTO expr_defaults (id) VALUES (1);');
    const exprRow = (
      await driver.query('SELECT lower_col, sum_col, split_paren_col, concat_col, lit_col, neg_col FROM expr_defaults WHERE id = 1')
    ).results[0].rows[0];
    assert.deepEqual(exprRow, ['x', 3, 3, 'ab', 'ok', -5]);
  } finally {
    await driver.close();
  }
});

test('Round-7 Schema Diff, SQL Server sp_rename, ClickHouse Nullable, HTTP views/routines, and Cassandra trigger fixes', async (t) => {
  ensureDomShims();
  const { buildColumnAlterSpec } = await import('../src/ui/components/StructureDesignerTab');

  // 1. P1 #3: Body-only HTTP/Snowflake views stay out of executable migrations (no privilege-dropping CREATE OR REPLACE VIEW).
  const sfDriver = new HttpSqlDriver('snowflake');
  t.mock.method(sfDriver as unknown as { requireConnected(): object }, 'requireConnected', () => ({ config: {} }));
  t.mock.method(sfDriver, 'query', async () => ({
    results: [{
      columns: [],
      rows: [['active_orders', 'SELECT id FROM orders WHERE active = TRUE']],
      rowCount: 1,
      affectedRows: 0,
      executionMs: 0,
      sql: '',
    }],
    totalExecutionMs: 0,
  }));
  const sfViews = await sfDriver.listViews('PROD', 'PUBLIC');
  assert.equal(sfViews[0].readOnlyDefinition, true);
  const sfViewDiff = sfDriver.diffSchemas(
    {
      dialect: 'trino',
      database: 'PROD',
      schema: 'PUBLIC',
      tables: [],
      views: [{ name: 'active_orders', database: 'PROD', schema: 'PUBLIC', definition: 'SELECT id FROM orders', readOnlyDefinition: true }],
    },
    {
      dialect: 'trino',
      database: 'PROD',
      schema: 'PUBLIC',
      tables: [],
      views: [
        ...sfViews,
        { name: 'new_body_view', database: 'PROD', schema: 'PUBLIC', definition: 'SELECT 1' },
      ],
    },
  );
  assert.doesNotMatch(sfViewDiff.migrationSql, /CREATE OR REPLACE VIEW/i);
  assert.equal(sfViewDiff.migrationStatements.length, 0);
  const modViewItem = sfViewDiff.items.find((i) => i.id === 'view:modify:active_orders');
  const addViewItem = sfViewDiff.items.find((i) => i.id === 'view:add:new_body_view');
  assert.ok(modViewItem);
  assert.ok(addViewItem);
  assert.deepEqual(modViewItem.sql, []);
  assert.deepEqual(addViewItem.sql, []);
  assert.equal(modViewItem.requiresManualRebuild, true);
  assert.equal(addViewItem.requiresManualRebuild, true);
  assert.match(modViewItem.manualNote ?? '', /read-only|privileges|COPY GRANTS/i);

  // 2. P2 #5: SQL Server sp_rename uses three-part schema.table.column in the intended database.
  const mssqlRenameWithDb = buildAlterTableDdl('mssql', 'shopdb', 'sales', 'orders', {
    renameColumns: [{ from: 'old_col', to: 'new_col' }],
  });
  assert.deepEqual(mssqlRenameWithDb, [
    "EXEC [shopdb].sys.sp_rename N'[sales].[orders].[old_col]', N'new_col', N'COLUMN';",
  ]);
  assert.doesNotMatch(mssqlRenameWithDb[0], /\[shopdb\]\.\[sales\]\.\[orders\]\.\[old_col\]/);
  const mssqlRenameNoDb = buildAlterTableDdl('mssql', '', 'sales', 'orders', {
    renameColumns: [{ from: 'old_col', to: 'new_col' }],
  });
  assert.deepEqual(mssqlRenameNoDb, [
    "EXEC sp_rename N'[sales].[orders].[old_col]', N'new_col', N'COLUMN';",
  ]);

  // 3. P2 #6: ClickHouse type edits preserve Nullable(...) when the Nullable checkbox remains checked.
  const chOrigCol: ColumnStructure = {
    name: 'metric',
    dataType: 'Nullable(String)',
    nullable: true,
    defaultValue: null,
    isPrimaryKey: false,
    isAutoIncrement: false,
    unique: false,
    comment: null,
  };
  const chAlt = buildColumnAlterSpec('clickhouse', chOrigCol, {
    name: 'metric',
    dataType: 'Int32',
    nullable: true,
    unique: false,
    defaultValue: null,
    comment: '',
  });
  assert.ok(chAlt);
  assert.equal(chAlt.dataType, 'Int32');
  assert.equal(chAlt.nullable, true);
  const chDdl = buildAlterTableDdl('clickhouse', 'analytics', 'analytics', 'events', { alterColumns: [chAlt] });
  assert.deepEqual(chDdl, ['ALTER TABLE `analytics`.`events` MODIFY COLUMN `metric` Nullable(Int32);']);

  // 4. P2 #7: Schema Diff does not abort when fallback CREATE encounters unsupported introspected column comments (BigQuery/Kylin).
  const bqDiff = diffSchemas(
    {
      dialect: 'trino',
      engine: 'bigquery',
      database: 'proj',
      schema: 'ds',
      tables: [
        {
          database: 'proj',
          schema: 'ds',
          table: 'legacy_tbl',
          columns: [{ name: 'id', dataType: 'INT64', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [],
          createDdl: '',
        },
      ],
    },
    {
      dialect: 'trino',
      engine: 'bigquery',
      database: 'proj',
      schema: 'ds',
      tables: [
        {
          database: 'proj',
          schema: 'ds',
          table: 'documented_tbl',
          columns: [
            { name: 'id', dataType: 'INT64', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false, comment: 'Primary identifier' },
          ],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [],
          createDdl: '',
        },
        {
          database: 'proj',
          schema: 'ds',
          table: 'plain_tbl',
          columns: [
            { name: 'id', dataType: 'INT64', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false },
          ],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [],
          createDdl: '',
        },
      ],
    },
  );
  assert.deepEqual(bqDiff.addedTables, ['documented_tbl', 'plain_tbl']);
  assert.deepEqual(bqDiff.droppedTables, ['legacy_tbl']);
  const docItem = bqDiff.items.find((i) => i.id === 'table:add:documented_tbl');
  const plainItem = bqDiff.items.find((i) => i.id === 'table:add:plain_tbl');
  assert.ok(docItem);
  assert.equal(docItem.requiresManualRebuild, true);
  assert.deepEqual(docItem.sql, []);
  assert.match(docItem.manualNote ?? '', /Column comments are unsupported/i);
  assert.ok(plainItem && plainItem.sql.length === 1);
  assert.match(plainItem.sql[0], /CREATE TABLE "proj"\."ds"\."plain_tbl"/);

  // 5. P2 #8: HTTP routines are keyed by signature and dropped via the engine-aware DROP builder.
  const trinoDriver = new HttpSqlDriver('trino');
  const trinoDiff = trinoDriver.diffSchemas(
    {
      dialect: 'trino',
      database: 'hive',
      schema: 'analytics',
      tables: [],
      routines: [{ name: 'f', database: 'hive', schema: 'analytics', kind: 'function', arguments: 'integer' }],
    },
    {
      dialect: 'trino',
      database: 'hive',
      schema: 'analytics',
      tables: [],
      routines: [{ name: 'f', database: 'hive', schema: 'analytics', kind: 'function', arguments: 'varchar' }],
    },
  );
  assert.equal(trinoDiff.items.length, 2);
  const trinoDrop = trinoDiff.items.find((i) => i.action === 'drop');
  const trinoAdd = trinoDiff.items.find((i) => i.action === 'add');
  assert.ok(trinoDrop);
  assert.ok(trinoAdd);
  assert.deepEqual(trinoDrop.sql, ['DROP FUNCTION IF EXISTS "hive"."analytics"."f"(integer);']);
  assert.equal(trinoAdd.name, 'f(varchar)');
  assert.equal(trinoAdd.requiresManualRebuild, true);

  const sfRoutineDiff = sfDriver.diffSchemas(
    {
      dialect: 'trino',
      database: 'PROD',
      schema: 'PUBLIC',
      tables: [],
      routines: [
        { name: 'calc', database: 'PROD', schema: 'PUBLIC', kind: 'function', arguments: '(X NUMBER)', definition: 'SELECT 1' },
        { name: 'calc', database: 'PROD', schema: 'PUBLIC', kind: 'function', arguments: '(X VARCHAR)', definition: 'SELECT 2' },
      ],
    },
    {
      dialect: 'trino',
      database: 'PROD',
      schema: 'PUBLIC',
      tables: [],
      routines: [
        { name: 'calc', database: 'PROD', schema: 'PUBLIC', kind: 'function', arguments: '(X VARCHAR)', definition: 'SELECT 2' },
      ],
    },
  );
  assert.equal(sfRoutineDiff.items.length, 1);
  assert.equal(sfRoutineDiff.items[0].action, 'drop');
  assert.deepEqual(sfRoutineDiff.items[0].sql, ['DROP FUNCTION IF EXISTS "PROD"."PUBLIC"."calc"(NUMBER);']);

  // 6. P2 #9: Cassandra trigger removal and replacement forward owning tableName (`ON keyspace.table`).
  const cqlDriver = new CassandraDriver();
  const cqlDiff = cqlDriver.diffSchemas(
    {
      dialect: 'cql',
      database: 'app',
      schema: 'app',
      tables: [],
      triggers: [
        {
          name: 'trg_drop',
          database: 'app',
          schema: 'app',
          tableName: 'items',
          definition: `CREATE TRIGGER "trg_drop" ON "app"."items" USING 'org.example.OldTrigger';`,
        },
        {
          name: 'trg_replace',
          database: 'app',
          schema: 'app',
          tableName: 'orders',
          definition: `CREATE TRIGGER "trg_replace" ON "app"."orders" USING 'org.example.V1';`,
        },
      ],
    },
    {
      dialect: 'cql',
      database: 'app',
      schema: 'app',
      tables: [],
      triggers: [
        {
          name: 'trg_replace',
          database: 'app',
          schema: 'app',
          tableName: 'orders',
          definition: `CREATE TRIGGER "trg_replace" ON "app"."orders" USING 'org.example.V2';`,
        },
      ],
    },
  );
  const cqlDropItem = cqlDiff.items.find((i) => i.id === 'trigger:drop:items.trg_drop');
  const cqlReplaceItem = cqlDiff.items.find((i) => i.id === 'trigger:modify:orders.trg_replace');
  assert.ok(cqlDropItem);
  assert.ok(cqlReplaceItem);
  assert.deepEqual(cqlDropItem.sql, ['DROP TRIGGER IF EXISTS "trg_drop" ON "app"."items";']);
  assert.deepEqual(cqlReplaceItem.sql, [
    'DROP TRIGGER IF EXISTS "trg_replace" ON "app"."orders";',
    `CREATE TRIGGER "trg_replace" ON "app"."orders" USING 'org.example.V2';`,
  ]);
});

test('Round-8 Schema Diff fixes: target-qualified migrations, body-only routines, CHECK predicates, and Databricks TVFs', () => {
  // 1. P1 #1: Cross-schema Snowflake diff migrates target toward source and NEVER qualifies destructive SQL with source.
  const sfDriver = new HttpSqlDriver('snowflake');
  const sourceSnap: SchemaSnapshot = {
    dialect: 'trino',
    database: 'PROD',
    schema: 'SRC',
    tables: [
      {
        database: 'PROD',
        schema: 'SRC',
        table: 'orders',
        columns: [
          { name: 'id', dataType: 'NUMBER', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false },
        ],
        indexes: [],
        foreignKeys: [],
        checkConstraints: [],
        createDdl: 'CREATE TABLE "PROD"."SRC"."orders" ("id" NUMBER NOT NULL);',
      },
      {
        database: 'PROD',
        schema: 'SRC',
        table: 'users',
        columns: [
          { name: 'id', dataType: 'NUMBER', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false },
          { name: 'email', dataType: 'VARCHAR', nullable: true, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false },
        ],
        indexes: [],
        foreignKeys: [],
        checkConstraints: [],
        createDdl: '',
      },
    ],
    views: [
      {
        name: 'v_shared',
        database: 'PROD',
        schema: 'SRC',
        definition: 'CREATE OR REPLACE VIEW "PROD"."SRC"."v_shared" AS SELECT 2',
      },
    ],
    routines: [
      {
        name: 'src_only_fn',
        database: 'PROD',
        schema: 'SRC',
        kind: 'function',
        arguments: '(A NUMBER)',
        definition: 'A + 1',
      },
      {
        name: 'shared_fn',
        database: 'PROD',
        schema: 'SRC',
        kind: 'function',
        arguments: '(A NUMBER)',
        definition: 'CREATE OR REPLACE FUNCTION "PROD"."SRC"."shared_fn"(A NUMBER) RETURNS NUMBER AS $$ A + 2 $$',
      },
    ],
  };
  const targetSnap: SchemaSnapshot = {
    dialect: 'trino',
    database: 'PROD',
    schema: 'TGT',
    tables: [
      {
        database: 'PROD',
        schema: 'TGT',
        table: 'legacy_tgt_tbl',
        columns: [
          { name: 'id', dataType: 'NUMBER', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false },
        ],
        indexes: [],
        foreignKeys: [],
        checkConstraints: [],
        createDdl: '',
      },
      {
        database: 'PROD',
        schema: 'TGT',
        table: 'users',
        columns: [
          { name: 'id', dataType: 'NUMBER', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false },
        ],
        indexes: [],
        foreignKeys: [],
        checkConstraints: [],
        createDdl: '',
      },
    ],
    views: [
      { name: 'legacy_tgt_view', database: 'PROD', schema: 'TGT', definition: 'SELECT 1' },
      { name: 'v_shared', database: 'PROD', schema: 'TGT', definition: 'CREATE OR REPLACE VIEW "PROD"."TGT"."v_shared" AS SELECT 1' },
    ],
    routines: [
      {
        name: 'tgt_only_fn',
        database: 'PROD',
        schema: 'TGT',
        kind: 'function',
        arguments: '(A NUMBER)',
        definition: 'A * 2',
      },
      {
        name: 'shared_fn',
        database: 'PROD',
        schema: 'TGT',
        kind: 'function',
        arguments: '(A NUMBER)',
        definition: 'CREATE OR REPLACE FUNCTION "PROD"."TGT"."shared_fn"(A NUMBER) RETURNS NUMBER AS $$ A + 1 $$',
      },
    ],
  };

  const crossDiff = diffSourceToTarget(sfDriver, sourceSnap, targetSnap);
  // Source-only routine must NOT produce a DROP targeting SRC; it is an ADD toward target.
  const srcOnlyItem = crossDiff.items.find((i) => i.table === 'src_only_fn');
  assert.ok(srcOnlyItem);
  assert.equal(srcOnlyItem.action, 'add');
  assert.equal(srcOnlyItem.requiresManualRebuild, true);
  assert.deepEqual(srcOnlyItem.sql, []);

  // Target-only destructive drops MUST qualify with TGT, never SRC.
  const tgtDropFn = crossDiff.items.find((i) => i.table === 'tgt_only_fn');
  assert.ok(tgtDropFn);
  assert.equal(tgtDropFn.action, 'drop');
  assert.deepEqual(tgtDropFn.sql, ['DROP FUNCTION IF EXISTS "PROD"."TGT"."tgt_only_fn"(NUMBER);']);

  const tgtDropTbl = crossDiff.items.find((i) => i.id === 'table:drop:legacy_tgt_tbl');
  assert.ok(tgtDropTbl);
  assert.deepEqual(tgtDropTbl.sql, ['DROP TABLE IF EXISTS "PROD"."TGT"."legacy_tgt_tbl";']);

  const tgtDropView = crossDiff.items.find((i) => i.id === 'view:drop:legacy_tgt_view');
  assert.ok(tgtDropView);
  assert.deepEqual(tgtDropView.sql, ['DROP VIEW IF EXISTS "PROD"."TGT"."legacy_tgt_view";']);

  // Added/altered tables target TGT, not SRC.
  const addOrders = crossDiff.items.find((i) => i.id === 'table:add:orders');
  assert.ok(addOrders && addOrders.sql.length === 1);
  assert.match(addOrders.sql[0], /CREATE TABLE "PROD"\."TGT"\."orders"/);

  const alterUsers = crossDiff.items.find((i) => i.id === 'col:add:users.email');
  assert.ok(alterUsers && alterUsers.sql.length === 1);
  assert.match(alterUsers.sql[0], /ALTER TABLE "PROD"\."TGT"\."users"/);

  // Cross-namespace CREATE OR REPLACE view/routine DDL must stay manual instead of overwriting SRC.
  const modSharedView = crossDiff.items.find((i) => i.id === 'view:modify:v_shared');
  assert.ok(modSharedView && modSharedView.requiresManualRebuild === true);
  assert.deepEqual(modSharedView.sql, []);
  const modSharedFn = crossDiff.items.find((i) => i.table === 'shared_fn');
  assert.ok(modSharedFn && modSharedFn.requiresManualRebuild === true);
  assert.deepEqual(modSharedFn.sql, []);

  // No emitted statement in the entire migration may reference the source schema.
  for (const sql of crossDiff.migrationStatements) {
    assert.doesNotMatch(sql, /"SRC"/);
  }

  // 2. P2 #3: Snowflake INFORMATION_SCHEMA routine handler bodies must not be emitted as executable SQL.
  const sfBodyDiff = sfDriver.diffSchemas(
    {
      dialect: 'trino',
      database: 'PROD',
      schema: 'PUBLIC',
      tables: [],
      routines: [
        { name: 'run_job', database: 'PROD', schema: 'PUBLIC', kind: 'procedure', arguments: '()', definition: 'BEGIN RETURN 1; END;' },
      ],
    },
    {
      dialect: 'trino',
      database: 'PROD',
      schema: 'PUBLIC',
      tables: [],
      routines: [
        { name: 'inc', database: 'PROD', schema: 'PUBLIC', kind: 'function', arguments: '(A NUMBER)', definition: 'A + 1' },
        { name: 'run_job', database: 'PROD', schema: 'PUBLIC', kind: 'procedure', arguments: '()', definition: 'BEGIN RETURN 2; END;' },
        {
          name: 'full_fn',
          database: 'PROD',
          schema: 'PUBLIC',
          kind: 'function',
          arguments: '(A NUMBER)',
          definition: 'CREATE OR REPLACE FUNCTION "PROD"."PUBLIC"."full_fn"(A NUMBER) RETURNS NUMBER AS $$ A + 1 $$',
        },
      ],
    },
  );
  const incItem = sfBodyDiff.items.find((i) => i.table === 'inc');
  const jobItem = sfBodyDiff.items.find((i) => i.table === 'run_job');
  const fullFnItem = sfBodyDiff.items.find((i) => i.table === 'full_fn');
  assert.ok(incItem && incItem.requiresManualRebuild === true);
  assert.deepEqual(incItem.sql, []);
  assert.ok(jobItem && jobItem.requiresManualRebuild === true);
  assert.deepEqual(jobItem.sql, []);
  assert.doesNotMatch(sfBodyDiff.migrationSql, /A \+ 1;|BEGIN RETURN 2;/);
  assert.ok(fullFnItem && !fullFnItem.requiresManualRebuild && fullFnItem.sql.length === 1);
  assert.match(fullFnItem.sql[0], /^CREATE OR REPLACE FUNCTION/i);

  // 3. P2 #4: Schema Diff detects CHECK predicate changes even when the constraint name is unchanged.
  const sqliteCheckDiff = diffSchemas(
    {
      dialect: 'sqlite',
      database: 'main',
      schema: 'main',
      tables: [
        {
          database: 'main',
          schema: 'main',
          table: 'items',
          columns: [{ name: 'n', dataType: 'INTEGER', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [{ name: 'ck', expression: 'n > 1' }],
          createDdl: 'CREATE TABLE items (n INTEGER NOT NULL, CONSTRAINT ck CHECK (n > 1));',
        },
      ],
    },
    {
      dialect: 'sqlite',
      database: 'main',
      schema: 'main',
      tables: [
        {
          database: 'main',
          schema: 'main',
          table: 'items',
          columns: [{ name: 'n', dataType: 'INTEGER', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [{ name: 'ck', expression: 'n > 5' }],
          createDdl: 'CREATE TABLE items (n INTEGER NOT NULL, CONSTRAINT ck CHECK (n > 5));',
        },
      ],
    },
  );
  assert.equal(sqliteCheckDiff.modifiedTables.length, 1);
  assert.equal(sqliteCheckDiff.items.length, 1);
  assert.equal(sqliteCheckDiff.items[0].kind, 'check_constraint');
  assert.equal(sqliteCheckDiff.items[0].action, 'modify');
  assert.equal(sqliteCheckDiff.items[0].name, 'ck');
  assert.equal(sqliteCheckDiff.items[0].requiresManualRebuild, true);
  assert.deepEqual(sqliteCheckDiff.items[0].sql, []);
  assert.match(sqliteCheckDiff.items[0].summary, /n > 1.*n > 5/);

  const chCheckDiff = diffSchemas(
    {
      dialect: 'clickhouse',
      database: 'analytics',
      schema: 'analytics',
      tables: [
        {
          database: 'analytics',
          schema: 'analytics',
          table: 'items',
          columns: [{ name: 'n', dataType: 'Int32', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [{ name: 'ck', expression: 'n > 1' }],
          createDdl: '',
        },
      ],
    },
    {
      dialect: 'clickhouse',
      database: 'analytics',
      schema: 'analytics',
      tables: [
        {
          database: 'analytics',
          schema: 'analytics',
          table: 'items',
          columns: [{ name: 'n', dataType: 'Int32', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [{ name: 'ck', expression: 'n > 5' }],
          createDdl: '',
        },
      ],
    },
  );
  assert.equal(chCheckDiff.items.length, 1);
  assert.equal(chCheckDiff.items[0].action, 'modify');
  assert.ok(!chCheckDiff.items[0].requiresManualRebuild);
  assert.deepEqual(chCheckDiff.items[0].sql, [
    'ALTER TABLE `analytics`.`items` DROP CONSTRAINT IF EXISTS `ck`;',
    'ALTER TABLE `analytics`.`items` ADD CONSTRAINT `ck` CHECK (n > 5);',
  ]);

  const sameCheckDiff = diffSchemas(
    {
      dialect: 'sqlite',
      database: 'main',
      schema: 'main',
      tables: [
        {
          database: 'main',
          schema: 'main',
          table: 'items',
          columns: [{ name: 'n', dataType: 'INTEGER', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [{ name: 'ck', expression: 'CHECK ((n > 1))' }],
          createDdl: '',
        },
      ],
    },
    {
      dialect: 'sqlite',
      database: 'main',
      schema: 'main',
      tables: [
        {
          database: 'main',
          schema: 'main',
          table: 'items',
          columns: [{ name: 'n', dataType: 'INTEGER', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [{ name: 'ck', expression: 'n > 1' }],
          createDdl: '',
        },
      ],
    },
  );
  assert.equal(sameCheckDiff.items.length, 0);
  assert.equal(sameCheckDiff.modifiedTables.length, 0);

  // 4. P2 #5: Databricks TVFs use DROP FUNCTION while BigQuery TVFs keep DROP TABLE FUNCTION via shared helper.
  assert.equal(resolveRoutineDropKind('databricks', { kind: 'function', returnType: 'TABLE' }), 'function');
  assert.equal(resolveRoutineDropKind('bigquery', { kind: 'function', returnType: 'TABLE' }), 'table_function');
  const dbxDriver = new HttpSqlDriver('databricks');
  const dbxDiff = dbxDriver.diffSchemas(
    {
      dialect: 'trino',
      database: 'main',
      schema: 'analytics',
      tables: [],
      routines: [
        { name: 'my_tvf', database: 'main', schema: 'analytics', kind: 'function', returnType: 'TABLE' },
      ],
    },
    {
      dialect: 'trino',
      database: 'main',
      schema: 'analytics',
      tables: [],
      routines: [],
    },
  );
  assert.equal(dbxDiff.items.length, 1);
  assert.deepEqual(dbxDiff.items[0].sql, ['DROP FUNCTION IF EXISTS `main`.`analytics`.`my_tvf`;']);
  assert.doesNotMatch(dbxDiff.migrationSql, /DROP TABLE FUNCTION/i);

  const bqDriver = new HttpSqlDriver('bigquery');
  const bqTvfDiff = bqDriver.diffSchemas(
    {
      dialect: 'trino',
      database: 'my-proj',
      schema: 'ds',
      tables: [],
      routines: [
        { name: 'my_tvf', database: 'my-proj', schema: 'ds', kind: 'function', returnType: 'TABLE' },
      ],
    },
    {
      dialect: 'trino',
      database: 'my-proj',
      schema: 'ds',
      tables: [],
      routines: [],
    },
  );
  assert.equal(bqTvfDiff.items.length, 1);
  assert.deepEqual(bqTvfDiff.items[0].sql, ['DROP TABLE FUNCTION IF EXISTS `my-proj`.`ds`.`my_tvf`;']);
});

test('Round-8 SQLite rebuild dependent-view fingerprint and ClickHouse LowCardinality nullability fixes', async (t) => {
  ensureDomShims();
  const { buildColumnAlterSpec } = await import('../src/ui/components/StructureDesignerTab');

  // 1. P2 #2: SQLite rebuild preview rejects apply when a dependent view is created or changed after preview.
  const driver = new SqliteDriver();
  await driver.connect({ engine: 'sqlite' });
  try {
    await driver.query(`
      CREATE TABLE items (
        id INTEGER PRIMARY KEY,
        x TEXT,
        y TEXT
      );
      INSERT INTO items VALUES (1, 'keep', 'val');
    `);
    const struct = await driver.getTableStructure('main', 'main', 'items');
    const previewStmts = driver.generateAlterTableDdl(
      'main',
      'main',
      'items',
      {
        dropColumns: ['x'],
        alterColumns: [{ name: 'y', dataType: 'TEXT', nullable: false }],
      },
      struct,
    );
    // Another query tab creates a view referencing items.x after preview was generated.
    await driver.query('CREATE VIEW v AS SELECT x FROM items;');
    await assert.rejects(
      driver.applyBatchMutations(previewStmts),
      /changed since this rebuild preview was generated/i,
    );
    // Both items.x and view v remain intact and queryable.
    const viewCheck = await driver.query('SELECT x FROM v;');
    assert.deepEqual(viewCheck.results[0].rows, [['keep']]);

    // A fresh preview after v exists includes EXPLAIN on v and rolls back instead of leaving v broken.
    const freshStruct = await driver.getTableStructure('main', 'main', 'items');
    const freshPreview = driver.generateAlterTableDdl(
      'main',
      'main',
      'items',
      {
        dropColumns: ['x'],
        alterColumns: [{ name: 'y', dataType: 'TEXT', nullable: false }],
      },
      freshStruct,
    );
    await assert.rejects(driver.applyBatchMutations(freshPreview), /no such column/i);
    const stillValid = await driver.query('SELECT x FROM v;');
    assert.deepEqual(stillValid.results[0].rows, [['keep']]);

    // A later-created transitive dependent view also invalidates a rebuild preview.
    const preview2 = driver.generateAlterTableDdl(
      'main',
      'main',
      'items',
      { alterColumns: [{ name: 'y', dataType: 'TEXT', nullable: false }] },
      freshStruct,
    );
    await driver.query('CREATE VIEW v2 AS SELECT * FROM v;');
    await assert.rejects(
      driver.applyBatchMutations(preview2),
      /changed since this rebuild preview was generated/i,
    );
  } finally {
    await driver.close();
  }

  // 2. P2 #6: ClickHouse LowCardinality nullability detection and bidirectional toggling.
  const chDriver = new ClickHouseDriver();
  t.mock.method(chDriver, 'query', async (sql: string) => {
    if (sql.includes('FROM system.columns')) {
      return {
        results: [{
          columns: [],
          rows: [
            ['tag', 'LowCardinality(String)', '', 0, ''],
            ['opt_tag', 'LowCardinality(Nullable(String))', '', 0, ''],
            ['plain', 'String', '', 0, ''],
            ['opt_plain', 'Nullable(String)', '', 0, ''],
          ],
          rowCount: 4,
          affectedRows: 0,
          executionMs: 0,
          sql,
        }],
        totalExecutionMs: 0,
      };
    }
    return { results: [{ columns: [], rows: [], rowCount: 0, affectedRows: 0, executionMs: 0, sql }], totalExecutionMs: 0 };
  });
  const chStruct = await chDriver.getTableStructure('analytics', 'analytics', 'events');
  const tagCol = chStruct.columns.find((c) => c.name === 'tag')!;
  const optTagCol = chStruct.columns.find((c) => c.name === 'opt_tag')!;
  const plainCol = chStruct.columns.find((c) => c.name === 'plain')!;
  const optPlainCol = chStruct.columns.find((c) => c.name === 'opt_plain')!;
  assert.equal(tagCol.nullable, false);
  assert.equal(optTagCol.nullable, true);
  assert.equal(plainCol.nullable, false);
  assert.equal(optPlainCol.nullable, true);

  // Making LowCardinality(String) nullable -> LowCardinality(Nullable(String)), never Nullable(LowCardinality(String)).
  const makeNullable = buildColumnAlterSpec('clickhouse', tagCol, {
    name: 'tag',
    dataType: tagCol.dataType,
    nullable: true,
    unique: false,
    defaultValue: null,
    comment: '',
  });
  assert.ok(makeNullable);
  assert.deepEqual(
    buildAlterTableDdl('clickhouse', 'analytics', 'analytics', 'events', { alterColumns: [makeNullable] }),
    ['ALTER TABLE `analytics`.`events` MODIFY COLUMN `tag` LowCardinality(Nullable(String));'],
  );

  // Making LowCardinality(Nullable(String)) non-nullable -> LowCardinality(String).
  const makeNonNullable = buildColumnAlterSpec('clickhouse', optTagCol, {
    name: 'opt_tag',
    dataType: optTagCol.dataType,
    nullable: false,
    unique: false,
    defaultValue: null,
    comment: '',
  });
  assert.ok(makeNonNullable);
  assert.deepEqual(
    buildAlterTableDdl('clickhouse', 'analytics', 'analytics', 'events', { alterColumns: [makeNonNullable] }),
    ['ALTER TABLE `analytics`.`events` MODIFY COLUMN `opt_tag` LowCardinality(String);'],
  );

  // Changing inner type of LowCardinality while Nullable remains checked -> LowCardinality(Nullable(FixedString(16))).
  const changeInnerType = buildColumnAlterSpec('clickhouse', optTagCol, {
    name: 'opt_tag',
    dataType: 'LowCardinality(FixedString(16))',
    nullable: true,
    unique: false,
    defaultValue: null,
    comment: '',
  });
  assert.ok(changeInnerType);
  assert.deepEqual(
    buildAlterTableDdl('clickhouse', 'analytics', 'analytics', 'events', { alterColumns: [changeInnerType] }),
    ['ALTER TABLE `analytics`.`events` MODIFY COLUMN `opt_tag` LowCardinality(Nullable(FixedString(16)));'],
  );
});

test('Round-9 Schema Diff P1 & P2 fixes: failed metadata guard, non-overloaded routines, cross-namespace CHECKs/FKs, quoted CHECK whitespace, Databricks view drops', async () => {
  // 1. P1 #1: Source routine lookup failure must not emit executable drops for target routines.
  const failingSourceDriver = {
    engine: 'postgres' as const,
    listTables: async () => [{ name: 'new_tbl', schema: 'src', database: 'app', kind: 'table' as const }],
    getTableStructure: async () => ({
      database: 'app',
      schema: 'src',
      table: 'new_tbl',
      columns: [{ name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false }],
      indexes: [],
      foreignKeys: [],
      checkConstraints: [],
      createDdl: '',
    }),
    listViews: async () => [],
    listRoutines: async () => { throw new Error('permission denied for pg_proc'); },
    listTriggers: async () => [],
    listSequences: async () => [],
  };
  const healthyTargetDriver = {
    engine: 'postgres' as const,
    listTables: async () => [],
    getTableStructure: async () => { throw new Error('unused'); },
    listViews: async () => [],
    listRoutines: async () => [
      { name: 'keep_fn', database: 'app', schema: 'tgt', kind: 'function' as const, arguments: 'integer', definition: 'CREATE FUNCTION tgt.keep_fn(integer) RETURNS integer AS $$ SELECT $1 $$ LANGUAGE sql;' },
      { name: 'keep_proc', database: 'app', schema: 'tgt', kind: 'procedure' as const, arguments: '', definition: 'CREATE PROCEDURE tgt.keep_proc() AS $$ BEGIN END; $$ LANGUAGE plpgsql;' },
    ],
    listTriggers: async () => [],
    listSequences: async () => [],
    diffSchemas: (left: SchemaSnapshot, right: SchemaSnapshot) => diffSchemas(left, right),
  };
  const srcSnap = await loadSchemaSnapshotForDiff(failingSourceDriver, 'postgres', 'app', 'src');
  const tgtSnap = await loadSchemaSnapshotForDiff(healthyTargetDriver, 'postgres', 'app', 'tgt');
  assert.deepEqual(srcSnap.unavailableMetadata, ['routines']);
  const guardedDiff = diffSourceToTarget(healthyTargetDriver, srcSnap, tgtSnap);
  assert.deepEqual(guardedDiff.skippedMetadata, ['routines']);
  assert.equal(guardedDiff.items.some((i) => i.kind === 'routine'), false);
  assert.doesNotMatch(guardedDiff.migrationSql, /DROP\s+(?:FUNCTION|PROCEDURE)/i);
  assert.deepEqual(guardedDiff.addedTables, ['new_tbl']);

  // 2. P1 #2: Non-overloading engines (BigQuery, Databricks) match routines by name so parameter changes are modifications, not drops.
  const bqDriver = new HttpSqlDriver('bigquery');
  const bqParamChangeDiff = diffSourceToTarget(
    bqDriver,
    {
      dialect: 'postgres',
      engine: 'bigquery',
      database: 'proj',
      schema: 'src_ds',
      tables: [],
      routines: [
        {
          name: 'score',
          database: 'proj',
          schema: 'src_ds',
          kind: 'function',
          arguments: 'IN x FLOAT64',
          returnType: 'FLOAT64',
          definition: 'CREATE FUNCTION `proj`.`src_ds`.`score`(x FLOAT64) RETURNS FLOAT64 AS (x * 2);',
        },
      ],
    },
    {
      dialect: 'postgres',
      engine: 'bigquery',
      database: 'proj',
      schema: 'tgt_ds',
      tables: [],
      routines: [
        {
          name: 'score',
          database: 'proj',
          schema: 'tgt_ds',
          kind: 'function',
          arguments: 'IN x INT64',
          returnType: 'INT64',
          definition: 'CREATE FUNCTION `proj`.`tgt_ds`.`score`(x INT64) RETURNS INT64 AS (x * 2);',
        },
      ],
    },
  );
  assert.equal(bqParamChangeDiff.items.length, 1);
  assert.equal(bqParamChangeDiff.items[0].kind, 'routine');
  assert.equal(bqParamChangeDiff.items[0].action, 'modify');
  assert.equal(bqParamChangeDiff.items[0].requiresManualRebuild, true);
  assert.deepEqual(bqParamChangeDiff.items[0].sql, []);
  assert.equal(bqParamChangeDiff.migrationStatements.length, 0);
  assert.doesNotMatch(bqParamChangeDiff.migrationSql, /DROP\s+FUNCTION/i);

  // Databricks body-only routine whose parameter type changed is also detected as modify (never a drop).
  const dbxDriver = new HttpSqlDriver('databricks');
  const dbxParamChangeDiff = diffSourceToTarget(
    dbxDriver,
    {
      dialect: 'postgres',
      engine: 'databricks',
      database: 'main',
      schema: 'src',
      tables: [],
      routines: [
        { name: 'bump', database: 'main', schema: 'src', kind: 'function', arguments: 'IN x BIGINT', returnType: 'BIGINT', definition: 'x + 1' },
      ],
    },
    {
      dialect: 'postgres',
      engine: 'databricks',
      database: 'main',
      schema: 'tgt',
      tables: [],
      routines: [
        { name: 'bump', database: 'main', schema: 'tgt', kind: 'function', arguments: 'IN x INT', returnType: 'INT', definition: 'x + 1' },
      ],
    },
  );
  assert.equal(dbxParamChangeDiff.items.length, 1);
  assert.equal(dbxParamChangeDiff.items[0].action, 'modify');
  assert.equal(dbxParamChangeDiff.items[0].requiresManualRebuild, true);
  assert.doesNotMatch(dbxParamChangeDiff.migrationSql, /DROP\s+FUNCTION/i);

  // 3. P2 #3 & P2 #4: Cross-namespace CREATE TABLE preserves CHECK constraints and ALTER TABLE ADD FK remaps source schema to target schema.
  const crossTableAndFkDiff = diffSourceToTarget(
    { diffSchemas },
    {
      dialect: 'postgres',
      engine: 'postgres',
      database: 'app',
      schema: 'src',
      tables: [
        {
          database: 'app',
          schema: 'src',
          table: 'parent',
          columns: [{ name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [],
          createDdl: '',
        },
        {
          database: 'app',
          schema: 'src',
          table: 'child',
          columns: [
            { name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false },
            { name: 'parent_id', dataType: 'integer', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false },
            { name: 'lookup_id', dataType: 'integer', nullable: true, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false },
          ],
          indexes: [],
          foreignKeys: [
            { name: 'fk_child_parent', columns: ['parent_id'], referencedSchema: 'src', referencedTable: 'parent', referencedColumns: ['id'] },
            { name: 'fk_child_shared', columns: ['lookup_id'], referencedSchema: 'shared', referencedTable: 'lookup', referencedColumns: ['id'] },
          ],
          checkConstraints: [],
          createDdl: '',
        },
        {
          database: 'app',
          schema: 'src',
          table: 'orders',
          columns: [{ name: 'n', dataType: 'integer', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [{ name: 'chk_positive_n', expression: 'n > 0' }],
          createDdl: 'CREATE TABLE "src"."orders" ("n" integer NOT NULL, CONSTRAINT "chk_positive_n" CHECK (n > 0));',
        },
      ],
    },
    {
      dialect: 'postgres',
      engine: 'postgres',
      database: 'app',
      schema: 'tgt',
      tables: [
        {
          database: 'app',
          schema: 'tgt',
          table: 'parent',
          columns: [{ name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [],
          createDdl: '',
        },
        {
          database: 'app',
          schema: 'tgt',
          table: 'child',
          columns: [
            { name: 'id', dataType: 'integer', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false },
            { name: 'parent_id', dataType: 'integer', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false },
            { name: 'lookup_id', dataType: 'integer', nullable: true, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false },
          ],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [],
          createDdl: '',
        },
      ],
    },
  );
  const addOrdersItem = crossTableAndFkDiff.items.find((i) => i.id === 'table:add:orders');
  assert.ok(addOrdersItem && addOrdersItem.sql.length === 1);
  assert.match(addOrdersItem.sql[0], /CREATE TABLE "tgt"\."orders"/);
  assert.match(addOrdersItem.sql[0], /CONSTRAINT "chk_positive_n" CHECK \(n > 0\)/);

  const addParentFkItem = crossTableAndFkDiff.items.find((i) => i.id === 'fk:add:child.fk_child_parent');
  assert.ok(addParentFkItem && addParentFkItem.sql.length === 1);
  assert.equal(
    addParentFkItem.sql[0],
    'ALTER TABLE "tgt"."child" ADD CONSTRAINT "fk_child_parent" FOREIGN KEY ("parent_id") REFERENCES "tgt"."parent" ("id");',
  );
  const addSharedFkItem = crossTableAndFkDiff.items.find((i) => i.id === 'fk:add:child.fk_child_shared');
  assert.ok(addSharedFkItem && addSharedFkItem.sql.length === 1);
  assert.equal(
    addSharedFkItem.sql[0],
    'ALTER TABLE "tgt"."child" ADD CONSTRAINT "fk_child_shared" FOREIGN KEY ("lookup_id") REFERENCES "shared"."lookup" ("id");',
  );

  // 4. P2 #6: CHECK whitespace normalization preserves whitespace inside quoted literals and quoted identifiers.
  const makeCheckSnap = (expr: string): SchemaSnapshot => ({
    dialect: 'postgres',
    database: 'app',
    schema: 'public',
    tables: [
      {
        database: 'app',
        schema: 'public',
        table: 'codes',
        columns: [{ name: 'code', dataType: 'text', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false }],
        indexes: [],
        foreignKeys: [],
        checkConstraints: [{ name: 'chk_code', expression: expr }],
        createDdl: '',
      },
    ],
  });
  const literalDiff = diffSchemas(makeCheckSnap("CHECK (code <> 'A  B')"), makeCheckSnap("CHECK (code <> 'A B')"));
  assert.equal(literalDiff.items.length, 1);
  assert.equal(literalDiff.items[0].kind, 'check_constraint');
  assert.equal(literalDiff.items[0].action, 'modify');

  const quotedIdentDiff = diffSchemas(makeCheckSnap('CHECK ("my  col" > 0)'), makeCheckSnap('CHECK ("my col" > 0)'));
  assert.equal(quotedIdentDiff.items.length, 1);
  assert.equal(quotedIdentDiff.items[0].action, 'modify');

  const outsideWsSame = diffSchemas(makeCheckSnap("CHECK (  code   <>   'A  B'  )"), makeCheckSnap("CHECK (code <> 'A  B')"));
  assert.equal(outsideWsSame.items.length, 0);

  // 5. P2 #7: Databricks view drops emit backtick-quoted 3-part catalog.schema.view SQL via buildEngineDropObjectSql.
  const dbxViewDropDiff = dbxDriver.diffSchemas(
    {
      dialect: 'postgres',
      database: 'main',
      schema: 'analytics',
      tables: [],
      views: [
        { name: 'old_view', database: 'main', schema: 'analytics', definition: 'SELECT 1' },
        { name: 'old_mv', database: 'main', schema: 'analytics', definition: 'SELECT 2', isMaterialized: true },
      ],
    },
    {
      dialect: 'postgres',
      database: 'main',
      schema: 'analytics',
      tables: [],
      views: [],
    },
  );
  const dropViewItem = dbxViewDropDiff.items.find((i) => i.id === 'view:drop:old_view');
  const dropMvItem = dbxViewDropDiff.items.find((i) => i.id === 'materialized_view:drop:old_mv');
  assert.ok(dropViewItem);
  assert.ok(dropMvItem);
  assert.deepEqual(dropViewItem.sql, ['DROP VIEW IF EXISTS `main`.`analytics`.`old_view`;']);
  assert.deepEqual(dropMvItem.sql, ['DROP MATERIALIZED VIEW IF EXISTS `main`.`analytics`.`old_mv`;']);
});

test('Round-9 SQLite cross-table trigger rebuild fingerprint and SQL Server multi-column default batch scoping', async () => {
  // 1. P2 #5: Creating a trigger on another table referencing the rebuilt table after preview invalidates apply.
  const driver = new SqliteDriver();
  await driver.connect({ engine: 'sqlite' });
  try {
    await driver.query(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, x TEXT, y TEXT);
      CREATE TABLE events (id INTEGER PRIMARY KEY, note TEXT);
      CREATE TABLE audit (val TEXT);
      INSERT INTO items VALUES (1, 'keep', 'val');
    `);
    const struct = await driver.getTableStructure('main', 'main', 'items');
    const previewStmts = driver.generateAlterTableDdl(
      'main',
      'main',
      'items',
      {
        dropColumns: ['x'],
        alterColumns: [{ name: 'y', dataType: 'TEXT', nullable: false }],
      },
      struct,
    );
    // Create a trigger on another table reading items.x after the rebuild preview was generated.
    await driver.query(`
      CREATE TRIGGER tr_events_reads_items AFTER INSERT ON events BEGIN
        INSERT INTO audit (val) SELECT x FROM items;
      END;
    `);
    await assert.rejects(
      driver.applyBatchMutations(previewStmts),
      /changed since this rebuild preview was generated/i,
    );
    // items.x remains intact and the trigger still executes without "no such column".
    await driver.query("INSERT INTO events VALUES (1, 'ping');");
    assert.deepEqual((await driver.query('SELECT val FROM audit;')).results[0].rows, [['keep']]);

    // A fresh preview now refuses because of the cross-table trigger.
    const freshStruct = await driver.getTableStructure('main', 'main', 'items');
    assert.throws(
      () =>
        driver.generateAlterTableDdl(
          'main',
          'main',
          'items',
          {
            dropColumns: ['x'],
            alterColumns: [{ name: 'y', dataType: 'TEXT', nullable: false }],
          },
          freshStruct,
        ),
      /triggers on other tables/i,
    );

    // Dropping the dependent trigger and adding an unrelated trigger on events allows a fresh rebuild to succeed.
    await driver.query('DROP TRIGGER tr_events_reads_items;');
    const preview2 = driver.generateAlterTableDdl(
      'main',
      'main',
      'items',
      { alterColumns: [{ name: 'y', dataType: 'TEXT', nullable: false }] },
      freshStruct,
    );
    await driver.query(`
      CREATE TRIGGER tr_events_unrelated AFTER INSERT ON events BEGIN
        INSERT INTO audit (val) VALUES ('unrelated');
      END;
    `);
    await driver.applyBatchMutations(preview2);
  } finally {
    await driver.close();
  }

  // 2. P2 #8: SQL Server default changes on multiple columns use unique variable names per block and GO batch boundaries in scripts.
  const multiAlter = buildAlterTableDdl('mssql', 'app', 'dbo', 'orders', {
    alterColumns: [
      { name: 'a', defaultValue: '1' },
      { name: 'b', defaultValue: '2' },
    ],
  });
  const declareBlocks = multiAlter.filter((s) => /DECLARE\s+@ndb_default/i.test(s));
  assert.equal(declareBlocks.length, 2);
  assert.match(declareBlocks[0], /DECLARE @ndb_default sysname, @ndb_drop_sql nvarchar\(max\)/);
  assert.match(declareBlocks[1], /DECLARE @ndb_default_2 sysname, @ndb_drop_sql_2 nvarchar\(max\)/);

  const mssqlDiff = diffSchemas(
    {
      dialect: 'mssql',
      engine: 'sqlserver',
      database: 'app',
      schema: 'dbo',
      tables: [
        {
          database: 'app',
          schema: 'dbo',
          table: 'orders',
          columns: [
            { name: 'a', dataType: 'INT', nullable: false, defaultValue: '0', isPrimaryKey: false, isAutoIncrement: false },
            { name: 'b', dataType: 'INT', nullable: false, defaultValue: '0', isPrimaryKey: false, isAutoIncrement: false },
          ],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [],
          createDdl: '',
        },
      ],
    },
    {
      dialect: 'mssql',
      engine: 'sqlserver',
      database: 'app',
      schema: 'dbo',
      tables: [
        {
          database: 'app',
          schema: 'dbo',
          table: 'orders',
          columns: [
            { name: 'a', dataType: 'INT', nullable: false, defaultValue: '1', isPrimaryKey: false, isAutoIncrement: false },
            { name: 'b', dataType: 'INT', nullable: false, defaultValue: '2', isPrimaryKey: false, isAutoIncrement: false },
          ],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [],
          createDdl: '',
        },
      ],
    },
  );
  assert.match(mssqlDiff.migrationSql, /\nGO\n/);
  const migrationBatches = mssqlDiff.migrationSql.split(/^\s*GO\s*$/gim).filter((b) => b.trim());
  assert.ok(migrationBatches.length >= 4);
  for (const batch of migrationBatches) {
    const declMatches = batch.match(/DECLARE\s+@ndb_default\b/gi) ?? [];
    assert.ok(declMatches.length <= 1, `Batch declared @ndb_default more than once:\n${batch}`);
  }
  const exportedPreview = joinSqlScriptStatements(mssqlDiff.migrationStatements, 'mssql', '\n\n');
  assert.match(exportedPreview, /\nGO\n\n/);
  const previewBatches = exportedPreview.split(/^\s*GO\s*$/gim).filter((b) => b.trim());
  for (const batch of previewBatches) {
    const declMatches = batch.match(/DECLARE\s+@ndb_default\b/gi) ?? [];
    assert.ok(declMatches.length <= 1, `Exported preview batch declared @ndb_default more than once:\n${batch}`);
  }
});

test('Round-10 P1 #1: PostgreSQL routine identity uses input types (not param names) and drops require exact signatures', async (t) => {
  // 1. Signature formatter strips parameter names, DEFAULTs, and function OUT params while handling PG multi-word types.
  assert.equal(formatPostgresRoutineDropSignature('a integer, b text'), '(integer, text)');
  assert.equal(formatPostgresRoutineDropSignature('x integer, y text'), '(integer, text)');
  assert.equal(formatPostgresRoutineDropSignature('integer, text'), '(integer, text)');
  assert.equal(formatPostgresRoutineDropSignature(''), '()');
  assert.equal(formatPostgresRoutineDropSignature('()'), '()');
  assert.equal(formatPostgresRoutineDropSignature(undefined), null);
  assert.equal(formatPostgresRoutineDropSignature('a integer; DROP TABLE users'), null);
  assert.equal(
    formatPostgresRoutineDropSignature(
      "IN double double precision, time timestamp(6) with time zone[], \"my arg\" numeric(10, 2) DEFAULT '1, 2', OUT ignored text",
      'function',
    ),
    '(double precision, timestamp(6) with time zone[], numeric(10, 2))',
  );
  assert.equal(
    formatPostgresRoutineDropSignature('IN a integer, OUT b character varying', 'procedure'),
    '(integer, OUT character varying)',
  );

  // 2. Cross-schema PG diff with different parameter names matches the same function instead of dropping target.
  const pgRenameParamDiff = diffSourceToTarget(
    { diffSchemas },
    {
      dialect: 'postgres',
      engine: 'postgres',
      database: 'app',
      schema: 'src',
      tables: [],
      routines: [
        {
          name: 'calc',
          database: 'app',
          schema: 'src',
          kind: 'function',
          arguments: 'a integer, b double precision',
          returnType: 'double precision',
          definition:
            'CREATE OR REPLACE FUNCTION src.calc(a integer, b double precision) RETURNS double precision AS $$ SELECT a + b $$ LANGUAGE sql;',
        },
      ],
    },
    {
      dialect: 'postgres',
      engine: 'postgres',
      database: 'app',
      schema: 'tgt',
      tables: [],
      routines: [
        {
          name: 'calc',
          database: 'app',
          schema: 'tgt',
          kind: 'function',
          arguments: 'x integer, y double precision',
          returnType: 'double precision',
          definition:
            'CREATE OR REPLACE FUNCTION tgt.calc(x integer, y double precision) RETURNS double precision AS $$ SELECT x + y $$ LANGUAGE sql;',
        },
      ],
    },
  );
  assert.equal(pgRenameParamDiff.items.length, 1);
  assert.equal(pgRenameParamDiff.items[0].kind, 'routine');
  assert.equal(pgRenameParamDiff.items[0].action, 'modify');
  assert.equal(pgRenameParamDiff.items[0].requiresManualRebuild, true);
  assert.deepEqual(pgRenameParamDiff.items[0].sql, []);
  assert.equal(pgRenameParamDiff.migrationStatements.length, 0);
  assert.doesNotMatch(pgRenameParamDiff.migrationSql, /DROP\s+FUNCTION/i);

  // 3. Target-only overloads emit exact argument-type signatures; missing/unsafe signatures stay manual.
  const pgOverloadDropDiff = diffSourceToTarget(
    { diffSchemas },
    {
      dialect: 'postgres',
      engine: 'postgres',
      database: 'app',
      schema: 'src',
      tables: [],
      routines: [
        {
          name: 'fmt',
          database: 'app',
          schema: 'src',
          kind: 'function',
          arguments: 'val integer',
          definition: 'CREATE FUNCTION src.fmt(val integer) RETURNS text AS $$ SELECT val::text $$ LANGUAGE sql;',
        },
      ],
    },
    {
      dialect: 'postgres',
      engine: 'postgres',
      database: 'app',
      schema: 'tgt',
      tables: [],
      routines: [
        {
          name: 'fmt',
          database: 'app',
          schema: 'tgt',
          kind: 'function',
          arguments: 'n integer',
          definition: 'CREATE FUNCTION tgt.fmt(n integer) RETURNS text AS $$ SELECT n::text $$ LANGUAGE sql;',
        },
        {
          name: 'fmt',
          database: 'app',
          schema: 'tgt',
          kind: 'function',
          arguments: 'label text, ts timestamp with time zone',
          definition:
            'CREATE FUNCTION tgt.fmt(label text, ts timestamp with time zone) RETURNS text AS $$ SELECT label $$ LANGUAGE sql;',
        },
        {
          name: 'zero_arg',
          database: 'app',
          schema: 'tgt',
          kind: 'function',
          arguments: '',
          definition: 'CREATE FUNCTION tgt.zero_arg() RETURNS integer AS $$ SELECT 1 $$ LANGUAGE sql;',
        },
        {
          name: 'unknown_sig_fn',
          database: 'app',
          schema: 'tgt',
          kind: 'function',
          arguments: undefined,
        },
      ],
    },
  );
  const dropTextOverload = pgOverloadDropDiff.items.find(
    (i) => i.action === 'drop' && i.table === 'fmt' && i.name.includes('text'),
  );
  const dropZeroArg = pgOverloadDropDiff.items.find((i) => i.action === 'drop' && i.table === 'zero_arg');
  const dropUnknownSig = pgOverloadDropDiff.items.find((i) => i.action === 'drop' && i.table === 'unknown_sig_fn');
  const modIntOverload = pgOverloadDropDiff.items.find(
    (i) => i.action === 'modify' && i.table === 'fmt' && i.name.includes('integer'),
  );
  assert.ok(modIntOverload && modIntOverload.requiresManualRebuild === true);
  assert.ok(dropTextOverload);
  assert.deepEqual(dropTextOverload.sql, [
    'DROP FUNCTION IF EXISTS "tgt"."fmt"(text, timestamp with time zone);',
  ]);
  assert.ok(dropZeroArg);
  assert.deepEqual(dropZeroArg.sql, ['DROP FUNCTION IF EXISTS "tgt"."zero_arg"();']);
  assert.ok(dropUnknownSig);
  assert.equal(dropUnknownSig.requiresManualRebuild, true);
  assert.deepEqual(dropUnknownSig.sql, []);
  // Never drop the integer overload or emit an unqualified DROP FUNCTION.
  assert.equal(
    pgOverloadDropDiff.items.some((i) => i.action === 'drop' && i.table === 'fmt' && i.name.includes('integer')),
    false,
  );
  assert.doesNotMatch(pgOverloadDropDiff.migrationSql, /DROP FUNCTION IF EXISTS "tgt"\."unknown_sig_fn"/);

  // 4. PostgresDriver preserves 0-arg "" from pg_get_function_identity_arguments and enforces exact drop signatures.
  assert.equal(canDropRoutineObject('postgres', { kind: 'function', arguments: '' }), true);
  assert.equal(canDropRoutineObject('postgres', { kind: 'function', arguments: 'a integer' }), true);
  assert.equal(canDropRoutineObject('postgres', { kind: 'function', arguments: undefined }), false);
  const pgDriver = new PostgresDriver();
  const executedSql: string[] = [];
  t.mock.method(pgDriver, 'query', async (sql: string) => {
    executedSql.push(sql);
    if (/pg_get_function_identity_arguments/i.test(sql)) {
      return {
        results: [{
          columns: [],
          rows: [['zero_arg', 'f', 'integer', '', 'sql', 'CREATE FUNCTION public.zero_arg() RETURNS integer AS $$ SELECT 1 $$ LANGUAGE sql;']],
          rowCount: 1,
          affectedRows: 0,
          executionMs: 0,
          sql,
        }],
        totalExecutionMs: 0,
      };
    }
    return { results: [], totalExecutionMs: 0 };
  });
  const pgRoutines = await pgDriver.listRoutines('app', 'public');
  assert.equal(pgRoutines.length, 1);
  assert.equal(pgRoutines[0].arguments, '');
  await pgDriver.dropObject('app', 'public', 'zero_arg', 'function', false, undefined, '');
  await pgDriver.dropObject('app', 'public', 'calc', 'function', false, undefined, 'a integer, b text');
  assert.equal(executedSql.at(-2), 'DROP FUNCTION IF EXISTS "public"."zero_arg"();');
  assert.equal(executedSql.at(-1), 'DROP FUNCTION IF EXISTS "public"."calc"(integer, text);');
  await assert.rejects(
    () => pgDriver.dropObject('app', 'public', 'calc', 'function'),
    /argument-type signature/i,
  );
});

test('Round-10 P1 #2: SQLite cross-file/cross-schema table creation preserves STRICT and generated columns or marks manual', async () => {
  // 1. Two real SQLite files with different database labels both using schema `main`.
  const srcDriver = new SqliteDriver();
  const tgtDriver = new SqliteDriver();
  await srcDriver.connect({ engine: 'sqlite', sqliteFileName: 'source.db' });
  await tgtDriver.connect({ engine: 'sqlite', sqliteFileName: 'target.db' });
  try {
    await srcDriver.query(`
      CREATE TABLE metrics (
        id INTEGER PRIMARY KEY,
        price INTEGER NOT NULL,
        total INTEGER GENERATED ALWAYS AS (price * 2) STORED,
        label TEXT GENERATED ALWAYS AS ('p=' || price) VIRTUAL
      ) STRICT;
      CREATE TABLE kv (
        k TEXT PRIMARY KEY,
        v INT NOT NULL
      ) WITHOUT ROWID, STRICT;
    `);
    const srcSnap = await loadSchemaSnapshotForDiff(srcDriver, 'sqlite', 'source.db', 'main');
    const tgtSnap = await loadSchemaSnapshotForDiff(tgtDriver, 'sqlite', 'target.db', 'main');
    const diff = diffSourceToTarget(tgtDriver, srcSnap, tgtSnap);

    assert.deepEqual(diff.addedTables.sort(), ['kv', 'metrics']);
    const metricsAdd = diff.items.find((i) => i.id === 'table:add:metrics');
    const kvAdd = diff.items.find((i) => i.id === 'table:add:kv');
    assert.ok(metricsAdd && !metricsAdd.requiresManualRebuild && metricsAdd.sql.length === 1);
    assert.ok(kvAdd && !kvAdd.requiresManualRebuild && kvAdd.sql.length === 1);
    assert.match(metricsAdd.sql[0], /GENERATED\s+ALWAYS\s+AS/i);
    assert.match(metricsAdd.sql[0], /\bSTRICT\b/i);
    assert.match(kvAdd.sql[0], /WITHOUT\s+ROWID/i);
    assert.match(kvAdd.sql[0], /\bSTRICT\b/i);

    // Apply generated migration statements on target.db and verify STRICT + generated columns are live.
    for (const stmt of diff.migrationStatements) {
      await tgtDriver.query(stmt);
    }
    await tgtDriver.query('INSERT INTO metrics (id, price) VALUES (1, 21);');
    const metricRow = (await tgtDriver.query('SELECT id, price, total, label FROM metrics WHERE id = 1;')).results[0].rows[0];
    assert.deepEqual(metricRow, [1, 21, 42, 'p=21']);
    await assert.rejects(
      () => tgtDriver.query("INSERT INTO metrics (id, price) VALUES (2, 'not_an_int');"),
      /cannot store TEXT value in INT|datatype mismatch|constraint/i,
    );

    // 2. Qualifying the same SQLite source table for a non-main attached schema (`aux`) preserves semantics and targets `aux`.
    const auxTargetSnap: SchemaSnapshot = {
      dialect: 'sqlite',
      engine: 'sqlite',
      database: 'target.db',
      schema: 'aux',
      tables: [],
    };
    const auxDiff = diffSourceToTarget(tgtDriver, srcSnap, auxTargetSnap);
    const auxMetricsAdd = auxDiff.items.find((i) => i.id === 'table:add:metrics');
    assert.ok(auxMetricsAdd && !auxMetricsAdd.requiresManualRebuild && auxMetricsAdd.sql.length === 1);
    assert.match(auxMetricsAdd.sql[0], /^CREATE TABLE "aux"\."metrics"\s*\(/i);
    assert.match(auxMetricsAdd.sql[0], /GENERATED\s+ALWAYS\s+AS/i);
    assert.match(auxMetricsAdd.sql[0], /\bSTRICT\b/i);
  } finally {
    await srcDriver.close();
    await tgtDriver.close();
  }

  // 3. Source SQLite DDL with a source schema prefix targeting `main` strips the source schema while keeping STRICT.
  const strippedSchemaDiff = diffSourceToTarget(
    { diffSchemas },
    {
      dialect: 'sqlite',
      engine: 'sqlite',
      database: 'source.db',
      schema: 'src_aux',
      tables: [
        {
          database: 'source.db',
          schema: 'src_aux',
          table: 'strict_tbl',
          columns: [{ name: 'id', dataType: 'INTEGER', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [],
          createDdl: 'CREATE TABLE "src_aux"."strict_tbl" (id INTEGER PRIMARY KEY) STRICT',
        },
      ],
    },
    {
      dialect: 'sqlite',
      engine: 'sqlite',
      database: 'target.db',
      schema: 'main',
      tables: [],
    },
  );
  const strippedItem = strippedSchemaDiff.items.find((i) => i.id === 'table:add:strict_tbl');
  assert.ok(strippedItem && !strippedItem.requiresManualRebuild);
  assert.deepEqual(strippedItem.sql, ['CREATE TABLE "strict_tbl" (id INTEGER PRIMARY KEY) STRICT;']);

  // 4. When metadata cannot reproduce table semantics (missing DDL with generated columns, or unqualifiable/virtual DDL), mark manual instead of weakening.
  const manualFallbackDiff = diffSourceToTarget(
    { diffSchemas },
    {
      dialect: 'sqlite',
      engine: 'sqlite',
      database: 'source.db',
      schema: 'main',
      tables: [
        {
          database: 'source.db',
          schema: 'main',
          table: 'gen_no_ddl',
          columns: [{ name: 'id', dataType: 'INTEGER', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [],
          createDdl: '',
          hasGeneratedColumns: true,
        },
        {
          database: 'source.db',
          schema: 'main',
          table: 'fts_docs',
          columns: [{ name: 'body', dataType: 'TEXT', nullable: true, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false }],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [],
          createDdl: 'CREATE VIRTUAL TABLE fts_docs USING fts5(body);',
        },
      ],
    },
    {
      dialect: 'sqlite',
      engine: 'sqlite',
      database: 'target.db',
      schema: 'main',
      tables: [],
    },
  );
  const genManual = manualFallbackDiff.items.find((i) => i.id === 'table:add:gen_no_ddl');
  const ftsManual = manualFallbackDiff.items.find((i) => i.id === 'table:add:fts_docs');
  assert.ok(genManual && genManual.requiresManualRebuild === true);
  assert.deepEqual(genManual.sql, []);
  assert.ok(ftsManual && ftsManual.requiresManualRebuild === true);
  assert.deepEqual(ftsManual.sql, []);
  assert.equal(manualFallbackDiff.migrationStatements.length, 0);
});

test('Round-11 A1: SQLite resyncs _inTransaction after implicit rollback so later batches remain atomic', async () => {
  const driver = await sqlite();
  try {
    await driver.query('CREATE TABLE ledger (id INTEGER PRIMARY KEY, note TEXT NOT NULL);');
    await driver.query("INSERT INTO ledger VALUES (1, 'seed');");

    await driver.query('BEGIN;');
    assert.equal(driver.inTransaction, true);
    await driver.query("INSERT INTO ledger VALUES (2, 'pending');");
    // INSERT OR ROLLBACK hits UNIQUE violation and implicitly rolls back the SQLite transaction.
    await assert.rejects(
      () => driver.query("INSERT OR ROLLBACK INTO ledger VALUES (1, 'dup');"),
      /UNIQUE constraint failed/i,
    );
    // Transaction flag must be resynced to false after the implicit rollback.
    assert.equal(driver.inTransaction, false);
    assert.deepEqual(
      (await driver.query('SELECT id, note FROM ledger ORDER BY id')).results[0].rows,
      [[1, 'seed']],
    );

    // Subsequent batch with two inserts (second fails) must start its own transaction and roll back the first insert.
    await assert.rejects(
      () =>
        driver.applyBatchMutations([
          "INSERT INTO ledger VALUES (3, 'should_rollback');",
          "INSERT INTO ledger VALUES (1, 'boom_dup');",
        ]),
      /UNIQUE constraint failed/i,
    );
    assert.equal(driver.inTransaction, false);
    assert.deepEqual(
      (await driver.query('SELECT id, note FROM ledger ORDER BY id')).results[0].rows,
      [[1, 'seed']],
    );
  } finally {
    await driver.close();
  }
});

test('Round-11 A2: listViews lookup failures propagate so Schema Diff never plans target DROP VIEW', async (t) => {
  // 1. Trino, PrestoSQL, Databend listViews must propagate query errors rather than returning [].
  for (const engine of ['trino', 'prestosql', 'databend'] as const) {
    const drv = new HttpSqlDriver(engine);
    Object.assign(drv as unknown as Record<string, unknown>, {
      _connected: true,
      endpoint: { host: '127.0.0.1', port: 8080, protocol: 'http' },
      transport: {},
      config: { engine },
    });
    t.mock.method(drv, 'query', async () => {
      throw new Error(`${engine} permission denied on information_schema.views`);
    });
    await assert.rejects(() => drv.listViews('cat', 'app'), /permission denied/i);
  }

  // 2. BigQuery HTTP 4xx and network errors propagate rather than returning [].
  const bq = new HttpSqlDriver('bigquery');
  Object.assign(bq as unknown as Record<string, unknown>, {
    _connected: true,
    endpoint: { host: 'bigquery.googleapis.com', port: 443, protocol: 'https', basePath: '' },
    transport: {
      httpRequest: async () => ({ status: 403, headers: {}, body: new TextEncoder().encode('{"error":"forbidden"}') }),
    },
    config: { engine: 'bigquery', accountId: 'proj', apiKey: 'tok' },
  });
  await assert.rejects(() => bq.listViews('proj', 'ds'), /HTTP 403/);

  // 3. Cassandra listViews propagates query errors instead of returning [].
  const cql = new CassandraDriver();
  t.mock.method(cql as unknown as { executeSingle(sql: string): Promise<object> }, 'executeSingle', async () => {
    throw new Error('system_schema.views unavailable');
  });
  await assert.rejects(() => cql.listViews('ks'), /system_schema\.views unavailable/);

  // 4. loadSchemaSnapshotForDiff marks views unavailable on failure -> diff emits zero DROP VIEW.
  const failingSource: Pick<
    RelationalDriver,
    'engine' | 'listTables' | 'getTableStructure' | 'listViews' | 'listRoutines' | 'listTriggers' | 'listSequences'
  > = {
    engine: 'trino',
    listTables: async () => [],
    getTableStructure: async () => {
      throw new Error('unused');
    },
    listViews: async () => {
      throw new Error('catalog views denied');
    },
    listRoutines: async () => [],
    listTriggers: async () => [],
    listSequences: async () => [],
  };
  const srcSnap = await loadSchemaSnapshotForDiff(failingSource, 'trino', 'cat', 'app');
  assert.deepEqual(srcSnap.unavailableMetadata, ['views']);
  const tgtSnap: SchemaSnapshot = {
    dialect: 'trino',
    engine: 'trino',
    database: 'cat',
    schema: 'app',
    tables: [],
    views: [{ name: 'keep_me', database: 'cat', schema: 'app', definition: 'SELECT 1', readOnlyDefinition: true }],
  };
  const plan = diffSourceToTarget({ diffSchemas }, srcSnap, tgtSnap);
  assert.deepEqual(plan.skippedMetadata, ['views']);
  assert.equal(plan.items.some((i) => i.kind === 'view' && i.action === 'drop'), false);
  assert.doesNotMatch(plan.migrationSql, /DROP VIEW/i);
});

test('Round-11 A3: PostgreSQL procedures match by input types only (no DROP without replacement on OUT mismatch)', () => {
  assert.equal(formatPostgresRoutineIdentitySignature('IN a integer, OUT b text'), '(integer)');
  assert.equal(formatPostgresRoutineIdentitySignature('IN a integer, OUT b integer'), '(integer)');
  assert.equal(formatPostgresRoutineDropSignature('IN a integer, OUT b text', 'procedure'), '(integer, OUT text)');

  const src: SchemaSnapshot = {
    dialect: 'postgres',
    engine: 'postgres',
    database: 'app',
    schema: 'src',
    tables: [],
    routines: [
      {
        name: 'calc_total',
        database: 'app',
        schema: 'src',
        kind: 'procedure',
        arguments: 'IN p_id integer, OUT p_out numeric',
        definition: 'CREATE PROCEDURE src.calc_total(IN p_id integer, OUT p_out numeric) LANGUAGE plpgsql AS $$ BEGIN p_out := p_id; END; $$;',
      },
    ],
  };
  const tgt: SchemaSnapshot = {
    dialect: 'postgres',
    engine: 'postgres',
    database: 'app',
    schema: 'dst',
    tables: [],
    routines: [
      {
        name: 'calc_total',
        database: 'app',
        schema: 'dst',
        kind: 'procedure',
        arguments: 'IN p_id integer, OUT p_out text',
        definition: 'CREATE PROCEDURE dst.calc_total(IN p_id integer, OUT p_out text) LANGUAGE plpgsql AS $$ BEGIN p_out := p_id::text; END; $$;',
      },
    ],
  };

  const plan = diffSourceToTarget({ diffSchemas }, src, tgt);
  // Must match as one manual modify item, never emitting an executable DROP PROCEDURE on dst.
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].action, 'modify');
  assert.equal(plan.items[0].requiresManualRebuild, true);
  assert.deepEqual(plan.items[0].sql, []);
  assert.equal(plan.migrationStatements.length, 0);
  assert.doesNotMatch(plan.migrationSql, /DROP PROCEDURE/i);
});

test('Round-11 A4: Cross-schema view bodies and unusable view summaries stay manual', () => {
  // 1. PostgreSQL cross-schema body-only view (e.g. pg_get_viewdef returning SELECT ... FROM src.orders)
  const pgCross = diffSourceToTarget(
    { diffSchemas },
    {
      dialect: 'postgres',
      engine: 'postgres',
      database: 'app',
      schema: 'src',
      tables: [],
      views: [{ name: 'v_orders', database: 'app', schema: 'src', definition: 'SELECT id FROM src.orders' }],
    },
    {
      dialect: 'postgres',
      engine: 'postgres',
      database: 'app',
      schema: 'dst',
      tables: [],
      views: [{ name: 'v_orders', database: 'app', schema: 'dst', definition: 'SELECT id FROM dst.orders' }],
    },
  );
  assert.equal(pgCross.items.length, 1);
  assert.equal(pgCross.items[0].requiresManualRebuild, true);
  assert.deepEqual(pgCross.items[0].sql, []);
  assert.equal(pgCross.migrationStatements.length, 0);

  // 2. BigQuery missing view definition must not queue `-- Missing definition ...` as executable SQL.
  const bqMissing = diffSourceToTarget(
    { diffSchemas },
    {
      dialect: 'postgres',
      engine: 'bigquery',
      database: 'proj',
      schema: 'ds',
      tables: [],
      views: [{ name: 'v_no_def', database: 'proj', schema: 'ds' }],
    },
    {
      dialect: 'postgres',
      engine: 'bigquery',
      database: 'proj',
      schema: 'ds',
      tables: [],
      views: [],
    },
  );
  assert.equal(bqMissing.items[0].requiresManualRebuild, true);
  assert.deepEqual(bqMissing.items[0].sql, []);
  assert.equal(bqMissing.migrationStatements.length, 0);

  // 3. Cassandra descriptive materialized view summary must not be wrapped in CREATE MATERIALIZED VIEW.
  const cqlView = diffSourceToTarget(
    { diffSchemas },
    {
      dialect: 'cql',
      engine: 'cassandra',
      database: 'ks',
      schema: 'ks',
      tables: [],
      views: [
        {
          name: 'mv_events',
          database: 'ks',
          schema: 'ks',
          isMaterialized: true,
          definition: 'Materialized view on events WHERE id IS NOT NULL',
        },
      ],
    },
    {
      dialect: 'cql',
      engine: 'cassandra',
      database: 'ks',
      schema: 'ks',
      tables: [],
      views: [],
    },
  );
  assert.equal(cqlView.items[0].requiresManualRebuild, true);
  assert.deepEqual(cqlView.items[0].sql, []);
  assert.doesNotMatch(cqlView.migrationSql, /CREATE MATERIALIZED VIEW/i);
});

test('Round-11 A5 & A6: MySQL FK cross-db qualifiers and generated columns are preserved safely', async (t) => {
  // A5: MySQL child table in `src` referencing `shared.parent` copied to `dst` must reference `shared.parent` (not `dst.parent`).
  const createSql = buildCreateTableDdl('mysql', 'dst', 'dst', {
    name: 'child',
    columns: [
      { name: 'id', dataType: 'INT', nullable: false, isPrimaryKey: true },
      { name: 'shared_id', dataType: 'INT', nullable: false },
    ],
    foreignKeys: [
      {
        name: 'fk_child_shared',
        columns: ['shared_id'],
        referencedSchema: 'shared',
        referencedTable: 'parent',
        referencedColumns: ['id'],
      },
    ],
  });
  assert.match(createSql, /REFERENCES `shared`\.`parent`/);
  assert.doesNotMatch(createSql, /REFERENCES `dst`\.`parent`/);

  const alterSql = buildAlterTableDdl('mysql', 'dst', 'dst', 'child', {
    addForeignKeys: [
      {
        name: 'fk_child_shared',
        columns: ['shared_id'],
        referencedSchema: 'shared',
        referencedTable: 'parent',
        referencedColumns: ['id'],
      },
    ],
  });
  assert.match(alterSql[0], /REFERENCES `shared`\.`parent`/);
  assert.doesNotMatch(alterSql[0], /REFERENCES `dst`\.`parent`/);

  // Also test end-to-end through diffSourceToTarget (`src` -> `dst` with both `shared.parent` and `src.local_parent`).
  const fkDiff = diffSourceToTarget(
    { diffSchemas },
    {
      dialect: 'mysql',
      engine: 'mysql',
      database: 'src',
      schema: 'src',
      tables: [
        {
          database: 'src',
          schema: 'src',
          table: 'orders',
          columns: [
            { name: 'id', dataType: 'int', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false },
            { name: 'shared_id', dataType: 'int', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false },
            { name: 'local_id', dataType: 'int', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false },
          ],
          indexes: [],
          foreignKeys: [
            { name: 'fk_shared', columns: ['shared_id'], referencedSchema: 'shared', referencedTable: 'parent', referencedColumns: ['id'] },
            { name: 'fk_local', columns: ['local_id'], referencedSchema: 'src', referencedTable: 'local_parent', referencedColumns: ['id'] },
          ],
          checkConstraints: [],
          createDdl: '',
        },
      ],
    },
    {
      dialect: 'mysql',
      engine: 'mysql',
      database: 'dst',
      schema: 'dst',
      tables: [],
    },
  );
  assert.match(fkDiff.migrationSql, /REFERENCES `shared`\.`parent`/);
  assert.match(fkDiff.migrationSql, /REFERENCES `dst`\.`local_parent`/);

  // A6: MySQL cross-database table with STORED/VIRTUAL GENERATED column must be marked manual, never reconstructed as writable.
  const genDiff = diffSourceToTarget(
    { diffSchemas },
    {
      dialect: 'mysql',
      engine: 'mysql',
      database: 'src',
      schema: 'src',
      tables: [
        {
          database: 'src',
          schema: 'src',
          table: 'invoices',
          columns: [
            { name: 'id', dataType: 'int', nullable: false, defaultValue: null, isPrimaryKey: true, isAutoIncrement: false },
            { name: 'qty', dataType: 'int', nullable: false, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false },
            { name: 'total', dataType: 'int', nullable: true, defaultValue: null, isPrimaryKey: false, isAutoIncrement: false, extra: 'STORED GENERATED' },
          ],
          indexes: [],
          foreignKeys: [],
          checkConstraints: [],
          createDdl: 'CREATE TABLE `invoices` (`id` int PRIMARY KEY, `qty` int NOT NULL, `total` int GENERATED ALWAYS AS (`qty` * 2) STORED);',
        },
      ],
    },
    {
      dialect: 'mysql',
      engine: 'mysql',
      database: 'dst',
      schema: 'dst',
      tables: [],
    },
  );
  const invItem = genDiff.items.find((i) => i.id === 'table:add:invoices');
  assert.ok(invItem && invItem.requiresManualRebuild === true);
  assert.deepEqual(invItem.sql, []);
  assert.equal(genDiff.migrationStatements.length, 0);

  // MysqlDriver.getTableStructure sets hasGeneratedColumns for VIRTUAL/STORED GENERATED but not DEFAULT_GENERATED.
  const my = new MysqlDriver('mysql');
  t.mock.method(my, 'query', async (sql: string) => {
    if (sql.includes('INFORMATION_SCHEMA.TABLES')) return { results: [{ rows: [['BASE TABLE', 'InnoDB', null]] }], totalExecutionMs: 0 } as never;
    if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
      return {
        results: [{
          rows: [
            ['id', 'int', 'NO', null, 'PRI', 'auto_increment', null, null, 10, 0],
            ['created_at', 'datetime', 'NO', 'CURRENT_TIMESTAMP', '', 'DEFAULT_GENERATED', null, null, null, null],
            ['full_name', 'varchar(200)', 'YES', null, '', 'VIRTUAL GENERATED', null, 200, null, null],
          ],
        }],
        totalExecutionMs: 0,
      } as never;
    }
    return { results: [{ rows: [] }], totalExecutionMs: 0 } as never;
  });
  const struct = await my.getTableStructure('src', 'src', 'users');
  assert.equal(struct.hasGeneratedColumns, true);
});

test('Round-11 A7, A8, A9, A10, A11: stale diff target guard, partial Data Compare DELETE block, self-transfer refusal, dump truncation warning, and EXPLAIN ANALYZE guard', async () => {
  // A7: Stale Schema Diff plan invalidation & freshness guard
  const { buildSchemaDiffScope, isSchemaDiffPlanFresh, invalidateSchemaDiffPatch } = await import('../src/ui/components/SchemaDiffTab');
  const scopeB = buildSchemaDiffScope({
    leftConnectionId: 'conn-a',
    leftDatabase: 'db_a',
    leftSchema: 'public',
    rightConnectionId: 'conn-b',
    rightDatabase: 'db_b',
    rightSchema: 'public',
  });
  const fakePlan = { dialect: 'postgres' as const, addedTables: [], droppedTables: [], modifiedTables: [], items: [], migrationStatements: [], migrationSql: '' };
  assert.equal(
    isSchemaDiffPlanFresh({
      diffResult: fakePlan,
      diffScope: scopeB,
      leftConnectionId: 'conn-a',
      leftDatabase: 'db_a',
      leftSchema: 'public',
      rightConnectionId: 'conn-b',
      rightDatabase: 'db_b',
      rightSchema: 'public',
    }),
    true,
  );
  // Switching target from server B to server C invalidates freshness even if diffResult were still present.
  assert.equal(
    isSchemaDiffPlanFresh({
      diffResult: fakePlan,
      diffScope: scopeB,
      leftConnectionId: 'conn-a',
      leftDatabase: 'db_a',
      leftSchema: 'public',
      rightConnectionId: 'conn-c',
      rightDatabase: 'db_c',
      rightSchema: 'public',
    }),
    false,
  );
  const patch = invalidateSchemaDiffPatch({ rightConnectionId: 'conn-c', rightDatabase: 'db_c', rightSchema: 'public' });
  assert.equal(patch.diffResult, null);
  assert.equal(patch.diffScope, null);
  assert.deepEqual(patch.selectedItemIds, []);

  // A8: Data Compare partial first-page sample must NEVER emit DELETEs and must warn explicitly.
  const partialDiff = compareTableData({
    columns: ['id', 'name'],
    keyColumns: ['id'],
    sourceRows: [[1, 'Alice'], [2, 'Bob']],
    targetRows: [[1, 'Alice'], [999, 'PastPageBoundary']],
    sourceTotalRows: 5000,
    targetTotalRows: 5000,
    rowLimit: 1000,
  });
  assert.equal(partialDiff.isPartialSample, true);
  const partialPlan = generateDataSyncSql({
    dialect: 'postgres',
    schema: 'public',
    tableName: 'users',
    diff: partialDiff,
    includeInserts: true,
    includeUpdates: true,
    includeDeletes: true,
  });
  assert.equal(partialPlan.isPartialSample, true);
  assert.equal(partialPlan.deletesBlockedByPartialSample, true);
  assert.equal(partialPlan.deleteCount, 0);
  assert.doesNotMatch(partialPlan.sql, /DELETE FROM/i);
  assert.match(partialPlan.sql, /-- WARNING: Partial first-page sample/i);

  // A9: Same-connection + same-table transfer with dropTargetIfExists must refuse BEFORE wiping source rows.
  const driver = await sqlite();
  try {
    await driver.query('CREATE TABLE important_data (id INTEGER PRIMARY KEY, val TEXT);');
    await driver.query("INSERT INTO important_data VALUES (1, 'do_not_wipe'), (2, 'precious');");
    await assert.rejects(
      () =>
        transferTables(driver, driver, ['important_data'], {
          sourceConnectionId: 'conn-1',
          targetConnectionId: 'conn-1',
          sourceDatabase: 'main',
          sourceSchema: 'main',
          targetDatabase: 'main',
          targetSchema: 'main',
          createTables: true,
          dropTargetIfExists: true,
          includeData: true,
        }),
      /Refusing to transfer "important_data".*Drop if exists/i,
    );
    // Source rows must still be completely intact!
    assert.deepEqual(
      (await driver.query('SELECT id, val FROM important_data ORDER BY id')).results[0].rows,
      [[1, 'do_not_wipe'], [2, 'precious']],
    );

    // A10: SQL Dump truncation warning in generateSqlDump & driver dump path.
    const dumpStruct = await driver.getTableStructure('main', 'main', 'important_data');
    const truncatedDump = generateSqlDump(
      'sqlite',
      'main',
      'main',
      [{ structure: dumpStruct, columns: ['id', 'val'], rows: [[1, 'do_not_wipe']], truncated: true, rowLimit: 50000 }],
      true,
    );
    assert.match(truncatedDump, /-- WARNING: SQL dump data is TRUNCATED/i);
    assert.match(truncatedDump, /-- WARNING: Table important_data dump truncated at 1 row\(s\)/i);

    const untruncatedDump = await driver.dumpDatabaseSql('main', 'main', ['important_data'], true);
    assert.doesNotMatch(untruncatedDump, /-- WARNING: SQL dump data is TRUNCATED/i);
  } finally {
    await driver.close();
  }

  // A11: PostgreSQL / MySQL / MSSQL / Trino EXPLAIN ANALYZE executes SQL and must honor Read-Only & destructive confirmation.
  assert.equal(explainExecutesStatement('postgres', 'postgres', true), true);
  assert.equal(explainExecutesStatement('postgres', 'postgres', false), false);
  assert.equal(explainExecutesStatement('sqlite', 'sqlite', true), false);

  const roBlock = evaluateExplainRiskGuard({
    sql: 'DELETE FROM orders WHERE id = 1;',
    dialect: 'postgres',
    engine: 'postgres',
    analyze: true,
    readOnly: true,
  });
  assert.equal(roBlock.action, 'block_readonly');

  const destructiveGate = evaluateExplainRiskGuard({
    sql: 'DELETE FROM orders;',
    dialect: 'postgres',
    engine: 'postgres',
    analyze: true,
    readOnly: false,
  });
  assert.equal(destructiveGate.action, 'confirm_destructive');

  const plainExplainAllow = evaluateExplainRiskGuard({
    sql: 'DELETE FROM orders;',
    dialect: 'postgres',
    engine: 'postgres',
    analyze: false,
    readOnly: true,
  });
  assert.equal(plainExplainAllow.action, 'allow');

  // UI DBX visual contract check: zero corner radii and ReadOnlySessionControl-style lock/unlock toggle.
  const css = readFileSync('src/style.css', 'utf8');
  assert.match(css, /--plugin-radius:\s*0px;/);
  assert.match(css, /--plugin-radius-sm:\s*0px;/);
  assert.match(css, /--plugin-radius-lg:\s*0px;/);
  assert.match(css, /\.ndb-rw-toggle\s*\{/);
  const workbenchSrc = readFileSync('src/ui/DatabaseWorkbench.tsx', 'utf8');
  assert.match(workbenchSrc, /className=\{`ndb-rw-toggle/);
  assert.match(workbenchSrc, /name=\{activeSession\.connection\.readOnly \? 'lock' : 'unlock'\}/);
  assert.doesNotMatch(workbenchSrc, /ndb-btn-amber[\s\S]{0,200}name="shield"/);
});
