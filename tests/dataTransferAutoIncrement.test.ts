import test from 'node:test';
import assert from 'node:assert/strict';
import { transferTables } from '../src/sql/dataTransfer';
import type {
  ColumnStructure,
  EngineFamily,
  RelationalDriver,
  TableStructure,
} from '../src/drivers/types';

function makeFakeSourceDriver(
  family: EngineFamily,
  columns: ColumnStructure[],
  autoIncrement?: number,
): RelationalDriver {
  return {
    family,
    engine: family,
    async getTableStructure(db: string, schema: string, table: string): Promise<TableStructure> {
      return {
        database: db,
        schema,
        table,
        columns,
        autoIncrement,
        indexes: [],
        foreignKeys: [],
        checkConstraints: [],
        createDdl: '',
      };
    },
    async browseTable() {
      return {
        columns: [],
        rows: [],
        totalRows: 0,
        page: 1,
        pageSize: 500,
        executionMs: 0,
      };
    },
  } as unknown as RelationalDriver;
}

function makeFakeTargetDriver(family: EngineFamily): {
  driver: RelationalDriver;
  queries: string[];
} {
  const queries: string[] = [];
  const driver = {
    family,
    engine: family,
    async query(sql: string) {
      queries.push(sql);
      return { results: [], executionMs: 0 };
    },
  } as unknown as RelationalDriver;
  return { driver, queries };
}

test('transferTables preserves AUTO_INCREMENT on MySQL to MySQL table creation', async () => {
  const src = makeFakeSourceDriver('mysql', [
    {
      name: 'id',
      dataType: 'int(11)',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isAutoIncrement: true,
    },
    {
      name: 'name',
      dataType: 'varchar(50)',
      nullable: true,
      defaultValue: null,
      isPrimaryKey: false,
      isAutoIncrement: false,
    },
  ]);
  const { driver: tgt, queries } = makeFakeTargetDriver('mysql');

  await transferTables(src, tgt, ['t'], {
    sourceDatabase: 'a',
    targetDatabase: 'b',
    createTables: true,
    dropTargetIfExists: true,
    includeData: true,
  });

  const createSql = queries.find((q) => /^CREATE TABLE\b/i.test(q));
  assert.ok(createSql, 'expected a CREATE TABLE statement to be executed on target');
  assert.match(createSql, /`id`\s+int\(11\)\s+PRIMARY KEY\s+AUTO_INCREMENT/i);
  assert.doesNotMatch(createSql, /`name`[^\n]*AUTO_INCREMENT/i);
});

test('transferTables drops AUTO_INCREMENT when target dialect does not support it (MySQL to ClickHouse)', async () => {
  const src = makeFakeSourceDriver('mysql', [
    {
      name: 'id',
      dataType: 'int(11)',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isAutoIncrement: true,
    },
    {
      name: 'name',
      dataType: 'varchar(50)',
      nullable: true,
      defaultValue: null,
      isPrimaryKey: false,
      isAutoIncrement: false,
    },
  ]);
  const { driver: tgt, queries } = makeFakeTargetDriver('clickhouse');

  await transferTables(src, tgt, ['t'], {
    sourceDatabase: 'a',
    targetDatabase: 'b',
    createTables: true,
    dropTargetIfExists: true,
    includeData: true,
  });

  const createSql = queries.find((q) => /^CREATE TABLE\b/i.test(q));
  assert.ok(createSql, 'expected a CREATE TABLE statement to be executed on target');
  assert.doesNotMatch(createSql, /AUTO_INCREMENT/i);
});

test('transferTables omits AUTO_INCREMENT on MySQL when source column is not auto-increment', async () => {
  const src = makeFakeSourceDriver('mysql', [
    {
      name: 'id',
      dataType: 'int(11)',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isAutoIncrement: false,
    },
    {
      name: 'name',
      dataType: 'varchar(50)',
      nullable: true,
      defaultValue: null,
      isPrimaryKey: false,
      isAutoIncrement: false,
    },
  ]);
  const { driver: tgt, queries } = makeFakeTargetDriver('mysql');

  await transferTables(src, tgt, ['t'], {
    sourceDatabase: 'a',
    targetDatabase: 'b',
    createTables: true,
    dropTargetIfExists: true,
    includeData: true,
  });

  const createSql = queries.find((q) => /^CREATE TABLE\b/i.test(q));
  assert.ok(createSql, 'expected a CREATE TABLE statement to be executed on target');
  assert.doesNotMatch(createSql, /AUTO_INCREMENT/i);
});

test('transferTables adds a supporting key and preserves the MySQL counter for a non-leading ID', async () => {
  const src = makeFakeSourceDriver('mysql', [
    {
      name: 'tenant',
      dataType: 'int(11)',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isAutoIncrement: false,
    },
    {
      name: 'id',
      dataType: 'int(11)',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isAutoIncrement: true,
    },
    {
      name: 'name',
      dataType: 'varchar(50)',
      nullable: true,
      defaultValue: null,
      isPrimaryKey: false,
      isAutoIncrement: false,
    },
  ], 91);
  const { driver: tgt, queries } = makeFakeTargetDriver('mysql');

  await transferTables(src, tgt, ['comp_ai'], {
    sourceDatabase: 'a',
    targetDatabase: 'b',
    createTables: true,
    dropTargetIfExists: true,
    includeData: true,
  });

  const createSql = queries.find((q) => /^CREATE TABLE\b/i.test(q));
  assert.ok(createSql, 'expected a CREATE TABLE statement to be executed on target');
  assert.match(createSql, /PRIMARY KEY \(`tenant`, `id`\)/i);
  assert.match(createSql, /`id` int\(11\) AUTO_INCREMENT/i);
  assert.match(createSql, /^\s*KEY \(`id`\)/im);
  assert.match(createSql, /AUTO_INCREMENT=91;/i);
});

test('transferTables preserves AUTO_INCREMENT on MySQL composite PK when auto-increment column is first', async () => {
  const src = makeFakeSourceDriver('mysql', [
    {
      name: 'id',
      dataType: 'int(11)',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isAutoIncrement: true,
    },
    {
      name: 'tenant',
      dataType: 'int(11)',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isAutoIncrement: false,
    },
    {
      name: 'name',
      dataType: 'varchar(50)',
      nullable: true,
      defaultValue: null,
      isPrimaryKey: false,
      isAutoIncrement: false,
    },
  ]);
  const { driver: tgt, queries } = makeFakeTargetDriver('mysql');

  await transferTables(src, tgt, ['comp_ai_first'], {
    sourceDatabase: 'a',
    targetDatabase: 'b',
    createTables: true,
    dropTargetIfExists: true,
    includeData: true,
  });

  const createSql = queries.find((q) => /^CREATE TABLE\b/i.test(q));
  assert.ok(createSql, 'expected a CREATE TABLE statement to be executed on target');
  assert.match(createSql, /`id`\s+int\(11\)\s+AUTO_INCREMENT\b/i);
  assert.doesNotMatch(createSql, /`tenant`[^\n]*AUTO_INCREMENT/i);
  assert.match(createSql, /PRIMARY KEY \(`id`, `tenant`\)/i);
});

test('transferTables omits IDENTITY when target dialect is MSSQL', async () => {
  const src = makeFakeSourceDriver('mysql', [
    {
      name: 'id',
      dataType: 'int(11)',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isAutoIncrement: true,
    },
    {
      name: 'name',
      dataType: 'varchar(50)',
      nullable: true,
      defaultValue: null,
      isPrimaryKey: false,
      isAutoIncrement: false,
    },
  ]);
  const { driver: tgt, queries } = makeFakeTargetDriver('mssql');

  await transferTables(src, tgt, ['t'], {
    sourceDatabase: 'a',
    targetDatabase: 'b',
    createTables: true,
    dropTargetIfExists: true,
    includeData: true,
  });

  const createSql = queries.find((q) => /^CREATE TABLE\b/i.test(q));
  assert.ok(createSql, 'expected a CREATE TABLE statement to be executed on target');
  assert.doesNotMatch(createSql, /IDENTITY/i);
});

test('transferTables omits AUTO_INCREMENT on MySQL when translated target type is non-integer (MSSQL numeric IDENTITY)', async () => {
  const src = makeFakeSourceDriver('mssql', [
    {
      name: 'id',
      dataType: 'numeric(18,0)',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isAutoIncrement: true,
    },
    {
      name: 'name',
      dataType: 'nvarchar(50)',
      nullable: true,
      defaultValue: null,
      isPrimaryKey: false,
      isAutoIncrement: false,
    },
  ]);
  const { driver: tgt, queries } = makeFakeTargetDriver('mysql');

  await transferTables(src, tgt, ['t'], {
    sourceDatabase: 'a',
    targetDatabase: 'b',
    createTables: true,
    dropTargetIfExists: true,
    includeData: true,
  });

  const createSql = queries.find((q) => /^CREATE TABLE\b/i.test(q));
  assert.ok(createSql, 'expected a CREATE TABLE statement to be executed on target');
  assert.match(createSql, /`id`\s+DECIMAL\(18,\s*4\)\s+PRIMARY KEY\b/i);
  assert.doesNotMatch(createSql, /AUTO_INCREMENT/i);
});

test('transferTables omits SERIAL when target dialect is PostgreSQL (MySQL to PostgreSQL)', async () => {
  const src = makeFakeSourceDriver('mysql', [
    {
      name: 'id',
      dataType: 'int(11)',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isAutoIncrement: true,
    },
    {
      name: 'name',
      dataType: 'varchar(50)',
      nullable: true,
      defaultValue: null,
      isPrimaryKey: false,
      isAutoIncrement: false,
    },
  ]);
  const { driver: tgt, queries } = makeFakeTargetDriver('postgres');

  await transferTables(src, tgt, ['t'], {
    sourceDatabase: 'a',
    targetDatabase: 'b',
    createTables: true,
    dropTargetIfExists: true,
    includeData: true,
  });

  const createSql = queries.find((q) => /^CREATE TABLE\b/i.test(q));
  assert.ok(createSql, 'expected a CREATE TABLE statement to be executed on target');
  assert.match(createSql, /"id"\s+INTEGER\s+PRIMARY KEY\b/i);
  assert.doesNotMatch(createSql, /SERIAL/i);
});

test('transferTables omits AUTOINCREMENT when target dialect is SQLite (MySQL to SQLite)', async () => {
  const src = makeFakeSourceDriver('mysql', [
    {
      name: 'id',
      dataType: 'int(11)',
      nullable: false,
      defaultValue: null,
      isPrimaryKey: true,
      isAutoIncrement: true,
    },
    {
      name: 'name',
      dataType: 'varchar(50)',
      nullable: true,
      defaultValue: null,
      isPrimaryKey: false,
      isAutoIncrement: false,
    },
  ]);
  const { driver: tgt, queries } = makeFakeTargetDriver('sqlite');

  await transferTables(src, tgt, ['t'], {
    sourceDatabase: 'a',
    targetDatabase: 'b',
    createTables: true,
    dropTargetIfExists: true,
    includeData: true,
  });

  const createSql = queries.find((q) => /^CREATE TABLE\b/i.test(q));
  assert.ok(createSql, 'expected a CREATE TABLE statement to be executed on target');
  assert.match(createSql, /"id"\s+INTEGER\s+PRIMARY KEY\b/i);
  assert.doesNotMatch(createSql, /AUTOINCREMENT/i);
});
