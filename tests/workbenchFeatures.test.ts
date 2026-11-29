import assert from 'node:assert/strict';
import test from 'node:test';
import { SqliteDriver, parseSqliteCheckConstraints } from '../src/drivers/sqliteDriver';
import { ClickHouseDriver } from '../src/drivers/clickhouseDriver';
import { CassandraDriver } from '../src/drivers/cassandraDriver';
import { HttpSqlDriver } from '../src/drivers/httpSqlDriver';
import type { RelationalDriver } from '../src/drivers/types';
import { executeMultiDatabaseQuery } from '../src/ui/multiDatabaseQuery';
import { executeTableImport } from '../src/ui/tableImport';
import { createModalBridge, makeDefaultConnection } from '../src/ui/sessionManager';
import { importCsv, importJson, importXlsx, exportXlsx } from '../src/sql/exportImport';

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

test('multi-database execution switches back to the original target within the batch and restores after failure', async () => {
  let current = 'original';
  const calls: string[] = [];
  const driver = {
    async switchDatabase(database: string) { current = database; calls.push(`use:${database}`); },
    async query(sql: string, options: { database: string }) {
      assert.equal(current, options.database);
      calls.push(`query:${current}`);
      if (current === 'bad') throw new Error('query failed');
      return { results: [{ sql, rows: [[current]] }], totalExecutionMs: 1 };
    },
  } as unknown as RelationalDriver;
  const result = await executeMultiDatabaseQuery(driver, 'SELECT 1', ['other', 'original'], 'original');
  assert.deepEqual(calls, ['use:other', 'query:other', 'use:original', 'query:original', 'use:original']);
  assert.equal(result.results[0].sql, '[other] SELECT 1');
  await assert.rejects(executeMultiDatabaseQuery(driver, 'bad', ['other', 'bad'], 'original'), /query failed/);
  assert.equal(current, 'original');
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
    await driver.query('CREATE TABLE parent (id INTEGER PRIMARY KEY, value TEXT); CREATE TABLE child (parent_id INTEGER REFERENCES parent(id)); INSERT INTO parent VALUES (1, NULL); INSERT INTO child VALUES (1);');
    const statements = driver.generateAlterTableDdl('main', 'main', 'parent', {
      alterColumns: [{ name: 'value', dataType: 'BLOB' }], renameTableTo: 'renamed_parent',
    }, await driver.getTableStructure('main', 'main', 'parent'));
    await assert.rejects(driver.applyBatchMutations(statements), /foreign key/i);
    assert.deepEqual((await driver.query('SELECT * FROM parent')).results[0].rows, [[1, null]]);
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
      return { results: [{ rows: [['backend_function', 'FUNCTION', 'INT', 'backend_definition', '(x INT)']] }], totalExecutionMs: 0 } as never;
    });
    const routines = await driver.listRoutines('project', 'schema');
    assert.equal(routines[0].name, 'backend_function');
    assert.ok(queries[0].includes(engine === 'trino' || engine === 'prestosql' ? 'SHOW FUNCTIONS' : 'information_schema') || queries[0].includes('INFORMATION_SCHEMA'));
    if (engine === 'snowflake' || engine === 'databricks') {
      const views = await driver.listViews('project', 'schema');
      assert.equal(views[0].name, 'backend_function');
      assert.match(queries[1], /information_schema.views/);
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
