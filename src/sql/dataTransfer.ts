/**
 * SQL Dump Restore & Cross-Connection Table Data Transfer Engine (P0-8).
 * Translates column types across dialects (PostgreSQL <-> MySQL <-> SQLite <-> ClickHouse)
 * and copies table structure + batched rows with live progress callbacks.
 */

import {
  buildCreateTableDdl,
  buildDropObjectSql,
  dialectSupportsAutoIncrement,
  qualifiedTableName,
  quoteIdent,
  quoteSqlLiteral,
} from '../drivers/sqlDialect';
import type {
  AddForeignKeySpec,
  CellValue,
  ForeignKeyStructure,
  RelationalDriver,
  SqlDialect,
  TableStructureDiff,
} from '../drivers/types';
import { splitSqlStatements } from './splitter';

/** Dialects whose CREATE TABLE column definition accepts an inline COMMENT clause. */
const COLUMN_COMMENT_DIALECTS: readonly SqlDialect[] = ['postgres', 'mysql', 'clickhouse'];
/** Dialects where a plain CREATE [UNIQUE] INDEX statement is valid. */
const SECONDARY_INDEX_DIALECTS: readonly SqlDialect[] = ['postgres', 'mysql', 'sqlite', 'mssql'];
/** Dialects where ALTER TABLE ... ADD CONSTRAINT ... FOREIGN KEY is valid. */
const FOREIGN_KEY_DIALECTS: readonly SqlDialect[] = ['postgres', 'mysql', 'mssql'];

/**
 * MySQL `INFORMATION_SCHEMA.COLUMNS.COLUMN_DEFAULT` returns string/default-expression
 * values without quoting (e.g. `abc`, `CURRENT_TIMESTAMP`, `(uuid())`), so a raw copy
 * into a DDL statement produces invalid SQL. Normalise those values into a SQL expression.
 */
function normalizeTransferDefault(
  raw: string | null | undefined,
  sourceDialect: SqlDialect,
  targetDialect: SqlDialect,
): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  // Only MySQL metadata is unquoted; PostgreSQL/SQLite already return a SQL expression.
  if (sourceDialect !== 'mysql') return raw === '' ? undefined : raw;
  if (raw === '') return quoteSqlLiteral('', targetDialect);
  const value = raw.trim();
  if (!value || /^null$/i.test(value)) return undefined;
  if (/^(?:current_(?:timestamp|date|time|user)\b.*|now\(\)|uuid\(\)|localtime(?:stamp)?\b.*|\(.*\))$/i.test(value)) {
    return value;
  }
  if (/^(?:-?\d+(?:\.\d+)?(?:e[-+]?\d+)?)$/i.test(value)) return value;
  // Date/time literals must stay quoted even though MySQL omits the quotes.
  if (/^\d{4}-\d{2}-\d{2}(?:[ t]\d{2}:\d{2}:\d{2}(?:\.\d+)?)?$/i.test(value)) {
    return quoteSqlLiteral(value, targetDialect);
  }
  if (/^(?:b'[01]+'|x'[0-9a-f]*'|0x[0-9a-f]+|true|false)$/i.test(value)) return value;
  return quoteSqlLiteral(value, targetDialect);
}

export interface RestoreProgress {
  completed: number;
  total: number;
  succeeded: number;
  failed: number;
  currentStatement: string;
}

export interface RestoreOptions {
  continueOnError?: boolean;
  signal?: AbortSignal;
}

export interface RestoreResult {
  totalStatements: number;
  succeeded: number;
  failed: number;
  errors: Array<{ index: number; sql: string; message: string }>;
  executionMs: number;
}

function resolveDriverDialect(driver: RelationalDriver): SqlDialect {
  if (
    driver.family === 'postgres' ||
    driver.family === 'mysql' ||
    driver.family === 'sqlite' ||
    driver.family === 'clickhouse' ||
    driver.family === 'mssql'
  ) {
    return driver.family;
  }
  if (driver.engine === 'trino' || driver.engine === 'prestosql') return 'trino';
  if (driver.engine === 'tdengine') return 'tdengine';
  if (driver.engine === 'influxdb' || driver.engine === 'influxdb3' || driver.engine === 'victoriametrics') {
    return 'influx';
  }
  if (driver.engine === 'rqlite' || driver.engine === 'turso') return 'sqlite';
  return 'postgres';
}

export async function restoreSqlDump(
  driver: RelationalDriver,
  sqlText: string,
  options?: RestoreOptions,
  onProgress?: (progress: RestoreProgress) => void,
): Promise<RestoreResult> {
  const started = performance.now();
  const statements = splitSqlStatements(sqlText, resolveDriverDialect(driver));
  const total = statements.length;
  let succeeded = 0;
  let failed = 0;
  const errors: RestoreResult['errors'] = [];

  for (let i = 0; i < total; i++) {
    if (options?.signal?.aborted) {
      throw new Error('SQL restore aborted');
    }
    const stmt = statements[i].sql;
    onProgress?.({
      completed: i,
      total,
      succeeded,
      failed,
      currentStatement: stmt.slice(0, 140),
    });

    try {
      await driver.query(stmt, { signal: options?.signal });
      succeeded++;
    } catch (err) {
      failed++;
      const message = err instanceof Error ? err.message : String(err);
      errors.push({ index: i, sql: stmt, message });
      if (!options?.continueOnError) {
        return {
          totalStatements: total,
          succeeded,
          failed,
          errors,
          executionMs: Math.round(performance.now() - started),
        };
      }
    }
  }

  onProgress?.({
    completed: total,
    total,
    succeeded,
    failed,
    currentStatement: '',
  });

  return {
    totalStatements: total,
    succeeded,
    failed,
    errors,
    executionMs: Math.round(performance.now() - started),
  };
}

/**
 * Translates a column data type from source dialect to a compatible target dialect type.
 */
export function translateColumnType(
  sourceType: string,
  sourceDialect: SqlDialect,
  targetDialect: SqlDialect,
  nullable = true,
): string {
  if (sourceDialect === targetDialect) return sourceType;
  const raw = sourceType.trim();
  const lower = raw.toLowerCase();

  // Base semantic category
  const isBool = /\bbool(?:ean)?\b/.test(lower) || lower === 'tinyint(1)';
  const isBigInt = /\b(?:bigint|int8|int64|uint64|bigserial)\b/.test(lower);
  const isInt = !isBigInt && /\b(?:int|integer|int2|int4|int32|int16|smallint|mediumint|tinyint|serial|smallserial)\b/.test(lower);
  const isDecimal = /\b(?:numeric|decimal|money)\b/.test(lower);
  const isFloat = /\b(?:float|double|real|float4|float8|float32|float64)\b/.test(lower);
  const isJson = /\bjsonb?\b/.test(lower);
  const isBinary = /\b(?:bytea|blob|varbinary|binary|mediumblob|longblob)\b/.test(lower);
  const isTimestamp = /\b(?:timestamp|datetime)\b/.test(lower);
  const isDate = !isTimestamp && /\bdate\b/.test(lower);
  const isUuid = /\buuid\b/.test(lower);

  let mapped: string;
  if (targetDialect === 'sqlite') {
    if (isBool || isBigInt || isInt) mapped = 'INTEGER';
    else if (isDecimal || isFloat) mapped = 'REAL';
    else if (isBinary) mapped = 'BLOB';
    else mapped = 'TEXT';
  } else if (targetDialect === 'postgres') {
    if (isBool) mapped = 'BOOLEAN';
    else if (isBigInt) mapped = 'BIGINT';
    else if (isInt) mapped = 'INTEGER';
    else if (isDecimal) mapped = 'NUMERIC';
    else if (isFloat) mapped = 'DOUBLE PRECISION';
    else if (isJson) mapped = 'JSONB';
    else if (isBinary) mapped = 'BYTEA';
    else if (isTimestamp) mapped = 'TIMESTAMPTZ';
    else if (isDate) mapped = 'DATE';
    else if (isUuid) mapped = 'UUID';
    else mapped = 'TEXT';
  } else if (targetDialect === 'mysql') {
    if (isBool) mapped = 'TINYINT(1)';
    else if (isBigInt) mapped = 'BIGINT';
    else if (isInt) mapped = 'INT';
    else if (isDecimal) mapped = 'DECIMAL(18, 4)';
    else if (isFloat) mapped = 'DOUBLE';
    else if (isJson) mapped = 'JSON';
    else if (isBinary) mapped = 'LONGBLOB';
    else if (isTimestamp) mapped = 'DATETIME';
    else if (isDate) mapped = 'DATE';
    else if (isUuid) mapped = 'CHAR(36)';
    else mapped = 'TEXT';
  } else if (targetDialect === 'mssql') {
    if (isBool) mapped = 'BIT';
    else if (isBigInt) mapped = 'BIGINT';
    else if (isInt) mapped = 'INT';
    else if (isDecimal) mapped = 'DECIMAL(18, 4)';
    else if (isFloat) mapped = 'FLOAT';
    else if (isBinary) mapped = 'VARBINARY(MAX)';
    else if (isTimestamp) mapped = 'DATETIME2';
    else if (isDate) mapped = 'DATE';
    else if (isUuid) mapped = 'UNIQUEIDENTIFIER';
    else mapped = 'NVARCHAR(MAX)';
  } else if (targetDialect === 'trino' || targetDialect === 'tdengine' || targetDialect === 'influx') {
    if (isBool) mapped = 'BOOLEAN';
    else if (isBigInt) mapped = 'BIGINT';
    else if (isInt) mapped = 'INTEGER';
    else if (isDecimal || isFloat) mapped = 'DOUBLE';
    else if (isTimestamp) mapped = 'TIMESTAMP';
    else if (isDate) mapped = 'DATE';
    else mapped = 'VARCHAR';
  } else {
    // ClickHouse
    if (isBool) mapped = 'Bool';
    else if (isBigInt) mapped = 'Int64';
    else if (isInt) mapped = 'Int32';
    else if (isDecimal || isFloat) mapped = 'Float64';
    else if (isTimestamp) mapped = 'DateTime64(3)';
    else if (isDate) mapped = 'Date';
    else mapped = 'String';
    if (nullable) mapped = `Nullable(${mapped})`;
  }

  return mapped;
}

export interface TransferTablesOptions {
  sourceConnectionId?: string;
  targetConnectionId?: string;
  sourceDatabase?: string;
  sourceSchema?: string;
  targetDatabase?: string;
  targetSchema?: string;
  createTables?: boolean;
  dropTargetIfExists?: boolean;
  includeData?: boolean;
  batchSize?: number;
  pageSize?: number;
  signal?: AbortSignal;
}

export interface TransferProgress {
  table: string;
  tableIndex: number;
  totalTables: number;
  rowsCopied: number;
  totalRowsEstimate: number;
  stage: 'ddl' | 'data' | 'done';
}

export interface TransferTableResult {
  table: string;
  rowsCopied: number;
  ddlExecuted?: string;
  /** Non-fatal attribute losses or post-DDL failures (indexes, foreign keys, ...). */
  warnings?: string[];
  error?: string;
}

export interface TransferResult {
  tables: TransferTableResult[];
  totalRowsCopied: number;
  executionMs: number;
}

export async function transferTables(
  sourceDriver: RelationalDriver,
  targetDriver: RelationalDriver,
  tables: readonly string[],
  options?: TransferTablesOptions,
  onProgress?: (progress: TransferProgress) => void,
): Promise<TransferResult> {
  const started = performance.now();
  const srcDb = options?.sourceDatabase ?? '';
  const srcSchema = options?.sourceSchema ?? (sourceDriver.family === 'postgres' ? 'public' : sourceDriver.family === 'sqlite' ? 'main' : srcDb);
  const tgtDb = options?.targetDatabase ?? '';
  const tgtSchema = options?.targetSchema ?? (targetDriver.family === 'postgres' ? 'public' : targetDriver.family === 'sqlite' ? 'main' : tgtDb);
  const createTables = options?.createTables ?? true;
  const includeData = options?.includeData ?? true;
  const batchSize = Math.max(1, Math.min(500, options?.batchSize ?? 100));
  const pageSize = Math.max(batchSize, Math.min(2000, options?.pageSize ?? 500));

  const results: TransferTableResult[] = [];
  let totalRowsCopied = 0;
  const sameConnection =
    sourceDriver === targetDriver ||
    Boolean(
      options?.sourceConnectionId &&
      options?.targetConnectionId &&
      options.sourceConnectionId === options.targetConnectionId,
    );
  const srcDialect = resolveDriverDialect(sourceDriver);
  const tgtDialect = resolveDriverDialect(targetDriver);

  if (sameConnection) {
    for (const tableName of tables) {
      const srcQualified = qualifiedTableName(srcDb, srcSchema, tableName, srcDialect).toLowerCase();
      const tgtQualified = qualifiedTableName(tgtDb, tgtSchema, tableName, tgtDialect).toLowerCase();
      if (srcQualified === tgtQualified) {
        if (createTables && options?.dropTargetIfExists) {
          throw new Error(
            `Refusing to transfer "${tableName}" to the same table on the same connection with "Drop if exists" enabled: dropping the target would destroy the source table before reading its rows.`,
          );
        }
        throw new Error(
          `Refusing to transfer "${tableName}" onto itself on the same connection (${srcQualified}). Choose a different target connection, database, or schema.`,
        );
      }
    }
  }

  const supportsColumnComment = COLUMN_COMMENT_DIALECTS.includes(tgtDialect);
  const supportsAutoIncrement = dialectSupportsAutoIncrement(tgtDialect);
  const canCreateIndexes = createTables && SECONDARY_INDEX_DIALECTS.includes(tgtDialect);
  const transfersForeignKeys = createTables && FOREIGN_KEY_DIALECTS.includes(tgtDialect);
  const pendingForeignKeys: Array<{ tableIndex: number; foreignKeys: ForeignKeyStructure[] }> = [];

  for (let tIdx = 0; tIdx < tables.length; tIdx++) {
    if (options?.signal?.aborted) throw new Error('Data transfer aborted');
    const tableName = tables[tIdx];
    const structure = await sourceDriver.getTableStructure(srcDb, srcSchema, tableName);

    const warnings: string[] = [];
    const runGeneratedDdl = async (diff: TableStructureDiff, label: string) => {
      let statements: string[];
      try {
        statements = targetDriver.generateAlterTableDdl(tgtDb, tgtSchema, tableName, diff);
      } catch (err) {
        warnings.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      for (const stmt of statements) {
        try {
          await targetDriver.query(stmt, { signal: options?.signal });
        } catch (err) {
          warnings.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };

    let ddlExecuted: string | undefined;
    if (createTables) {
      onProgress?.({
        table: tableName,
        tableIndex: tIdx,
        totalTables: tables.length,
        rowsCopied: 0,
        totalRowsEstimate: 0,
        stage: 'ddl',
      });

      if (options?.dropTargetIfExists) {
        const dropSql = buildDropObjectSql(tgtDialect, tgtDb, tgtSchema, tableName, 'table', false);
        await targetDriver.query(dropSql, { signal: options?.signal });
      }

      const tableComment = structure.comment ?? undefined;
      const ddl = buildCreateTableDdl(tgtDialect, tgtDb, tgtSchema, {
        name: tableName,
        ifNotExists: !options?.dropTargetIfExists,
        ...(tableComment ? { comment: tableComment } : {}),
        columns: structure.columns.map((c) => {
          const isAutoIncrement = Boolean(c.isAutoIncrement) && supportsAutoIncrement;
          return {
            name: c.name,
            dataType: translateColumnType(c.dataType, srcDialect, tgtDialect, c.nullable),
            nullable: c.isPrimaryKey ? false : c.nullable,
            // Auto-increment columns derive their default from the sequence identity.
            defaultValue: isAutoIncrement
              ? undefined
              : normalizeTransferDefault(c.defaultValue, srcDialect, tgtDialect),
            isPrimaryKey: c.isPrimaryKey,
            isAutoIncrement,
            ...(supportsColumnComment && c.comment ? { comment: c.comment } : {}),
          };
        }),
      });
      await targetDriver.query(ddl, { signal: options?.signal });
      ddlExecuted = ddl;

      if (structure.hasGeneratedColumns) {
        warnings.push('Generated column expressions are not recreated; their computed values were copied as plain columns.');
      }

      // Physical table options (engine / charset / collation) must be in place before rows land.
      if (tgtDialect === 'mysql') {
        const physical: TableStructureDiff = {};
        if (structure.engine) physical.tableEngine = structure.engine;
        if (structure.charset) physical.tableCharset = structure.charset;
        if (structure.collation) physical.tableCollation = structure.collation;
        if (Object.keys(physical).length > 0) await runGeneratedDdl(physical, 'Table options');
      }
    }

    let rowsCopied = 0;
    if (includeData) {
      const qTarget = qualifiedTableName(tgtDb, tgtSchema, tableName, tgtDialect);
      let page = 1;
      let totalEstimate = 0;

      while (true) {
        if (options?.signal?.aborted) throw new Error('Data transfer aborted');
        const batch = await sourceDriver.browseTable(srcDb, srcSchema, tableName, {
          page,
          pageSize,
          signal: options?.signal,
        });
        totalEstimate = batch.totalRows;
        if (batch.rows.length === 0) break;

        const colNames = batch.columns.map((c) => c.name);
        const qCols = colNames.map((c) => quoteIdent(c, tgtDialect)).join(', ');

        for (let offset = 0; offset < batch.rows.length; offset += batchSize) {
          const slice = batch.rows.slice(offset, offset + batchSize);
          const valuesSql = slice
            .map((row) => '(' + row.map((cell) => normalizeTransferCell(cell, tgtDialect)).join(', ') + ')')
            .join(', ');
          const insertSql = `INSERT INTO ${qTarget} (${qCols}) VALUES ${valuesSql};`;
          await targetDriver.query(insertSql, { signal: options?.signal });
          rowsCopied += slice.length;
          totalRowsCopied += slice.length;
          onProgress?.({
            table: tableName,
            tableIndex: tIdx,
            totalTables: tables.length,
            rowsCopied,
            totalRowsEstimate: totalEstimate,
            stage: 'data',
          });
        }

        if (batch.rows.length < pageSize || rowsCopied >= totalEstimate) break;
        page++;
      }
    }

    if (createTables && tgtDialect === 'mysql' && typeof structure.autoIncrement === 'number' && structure.autoIncrement > 0) {
      await runGeneratedDdl({ tableAutoIncrement: structure.autoIncrement }, 'AUTO_INCREMENT');
    }

    // Secondary indexes are rebuilt after the rows land (cheaper and avoids unique conflicts).
    if (canCreateIndexes && structure.indexes.length > 0) {
      const addIndexes: Array<{ name: string; columns: string[]; unique?: boolean }> = [];
      for (const idx of structure.indexes) {
        if (idx.primary || idx.columns.length === 0) continue;
        // SQLite internal indexes cannot be created explicitly; they come from the constraints.
        if (idx.name.startsWith('sqlite_autoindex_')) continue;
        if (idx.type && /^(?:fulltext|spatial)$/i.test(idx.type)) {
          warnings.push(`Index "${idx.name}" skipped: ${idx.type.toUpperCase()} indexes cannot be recreated with CREATE INDEX.`);
          continue;
        }
        addIndexes.push({ name: idx.name, columns: idx.columns, unique: idx.unique });
      }
      if (addIndexes.length > 0) await runGeneratedDdl({ addIndexes }, 'Indexes');
    }

    // Foreign keys are deferred until every selected table exists in the target.
    if (transfersForeignKeys && structure.foreignKeys.length > 0) {
      pendingForeignKeys.push({ tableIndex: tIdx, foreignKeys: structure.foreignKeys });
    }

    onProgress?.({
      table: tableName,
      tableIndex: tIdx,
      totalTables: tables.length,
      rowsCopied,
      totalRowsEstimate: rowsCopied,
      stage: 'done',
    });

    results.push({
      table: tableName,
      rowsCopied,
      ddlExecuted,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  }

  if (transfersForeignKeys && pendingForeignKeys.length > 0) {
    const transferred = new Set(tables);
    for (const pending of pendingForeignKeys) {
      const tableName = tables[pending.tableIndex];
      const result = results[pending.tableIndex];
      if (!result) continue;
      const applicable: AddForeignKeySpec[] = [];
      for (const fk of pending.foreignKeys) {
        if (!transferred.has(fk.referencedTable)) {
          (result.warnings ??= []).push(
            `Foreign key "${fk.name}" skipped: referenced table "${fk.referencedTable}" is not part of this transfer.`,
          );
          continue;
        }
        applicable.push({
          name: fk.name,
          columns: fk.columns,
          referencedSchema: tgtDialect === 'mysql' ? tgtDb : tgtSchema,
          referencedTable: fk.referencedTable,
          referencedColumns: fk.referencedColumns,
          ...(fk.onDelete ? { onDelete: fk.onDelete } : {}),
          ...(fk.onUpdate ? { onUpdate: fk.onUpdate } : {}),
        });
      }
      if (applicable.length === 0) continue;
      let statements: string[];
      try {
        statements = targetDriver.generateAlterTableDdl(tgtDb, tgtSchema, tableName, {
          addForeignKeys: applicable,
        });
      } catch (err) {
        (result.warnings ??= []).push(`Foreign keys: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      for (const stmt of statements) {
        try {
          await targetDriver.query(stmt, { signal: options?.signal });
        } catch (err) {
          (result.warnings ??= []).push(`Foreign key: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  return {
    tables: results,
    totalRowsCopied,
    executionMs: Math.round(performance.now() - started),
  };
}

function normalizeTransferCell(cell: CellValue, targetDialect: SqlDialect): string {
  if (cell === null || cell === undefined) return 'NULL';
  if (typeof cell === 'object' && !(cell instanceof Uint8Array)) {
    return quoteSqlLiteral(JSON.stringify(cell), targetDialect);
  }
  return quoteSqlLiteral(cell, targetDialect);
}
