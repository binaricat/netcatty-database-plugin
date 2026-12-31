/**
 * Dialect-aware SQL quoting, DDL generation, and batch mutation SQL builder.
 * Pure TypeScript — shared across PostgreSQL, MySQL/MariaDB, SQLite, and ClickHouse.
 */

import type {
  BatchMutationChanges,
  BatchMutationPreview,
  CellValue,
  CreateColumnSpec,
  CreateTableSpec,
  DropObjectKind,
  SqlDialect,
  TableStructure,
  TableStructureDiff,
} from './types';

export function quoteIdent(name: string, dialect: SqlDialect): string {
  if (dialect === 'mysql' || dialect === 'clickhouse' || dialect === 'tdengine') {
    return '`' + name.replaceAll('`', '``') + '`';
  }
  if (dialect === 'mssql') {
    return '[' + name.replaceAll(']', ']]') + ']';
  }
  return '"' + name.replaceAll('"', '""') + '"';
}

export function qualifiedTableName(
  db: string,
  schema: string,
  table: string,
  dialect: SqlDialect,
): string {
  if (dialect === 'mysql' || dialect === 'clickhouse' || dialect === 'tdengine') {
    const dbPart = db || schema;
    return dbPart ? `${quoteIdent(dbPart, dialect)}.${quoteIdent(table, dialect)}` : quoteIdent(table, dialect);
  }
  if (dialect === 'sqlite' || dialect === 'influx') {
    return schema && schema !== 'main'
      ? `${quoteIdent(schema, dialect)}.${quoteIdent(table, dialect)}`
      : quoteIdent(table, dialect);
  }
  if (dialect === 'mssql') {
    const s = schema || 'dbo';
    return db
      ? `${quoteIdent(db, dialect)}.${quoteIdent(s, dialect)}.${quoteIdent(table, dialect)}`
      : `${quoteIdent(s, dialect)}.${quoteIdent(table, dialect)}`;
  }
  if (dialect === 'trino') {
    if (db && schema) return `${quoteIdent(db, dialect)}.${quoteIdent(schema, dialect)}.${quoteIdent(table, dialect)}`;
    return schema ? `${quoteIdent(schema, dialect)}.${quoteIdent(table, dialect)}` : quoteIdent(table, dialect);
  }
  // PostgreSQL
  return schema ? `${quoteIdent(schema, dialect)}.${quoteIdent(table, dialect)}` : quoteIdent(table, dialect);
}

export function quoteSqlLiteral(value: CellValue, dialect: SqlDialect): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') {
    if (dialect === 'sqlite' || dialect === 'mssql') return value ? '1' : '0';
    return value ? 'TRUE' : 'FALSE';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'NULL';
    return String(value);
  }
  if (value instanceof Uint8Array) {
    const hex = Array.from(value, (b) => b.toString(16).padStart(2, '0')).join('');
    if (dialect === 'postgres') return `'\\x${hex}'::bytea`;
    if (dialect === 'clickhouse') return `unhex('${hex}')`;
    if (dialect === 'mssql') return `0x${hex}`;
    return `X'${hex}'`;
  }
  if (typeof value === 'object') {
    const json = JSON.stringify(value);
    return quoteString(json, dialect);
  }
  return quoteString(String(value), dialect);
}

function quoteString(text: string, dialect: SqlDialect): string {
  if (dialect === 'mysql' || dialect === 'clickhouse') {
    return (
      "'" +
      text
        .replaceAll('\\', '\\\\')
        .replaceAll("'", "\\'")
        .replaceAll('\0', '\\0')
        .replaceAll('\n', '\\n')
        .replaceAll('\r', '\\r') +
      "'"
    );
  }
  return "'" + text.replaceAll("'", "''") + "'";
}

function quoteMssqlUnicodeString(text: string): string {
  return `N'${text.replaceAll("'", "''")}'`;
}

function buildWhereClause(
  keyValues: Record<string, CellValue>,
  dialect: SqlDialect,
): string {
  const entries = Object.entries(keyValues);
  if (entries.length === 0) {
    throw new Error('Cannot generate row mutation without key column values');
  }
  return entries
    .map(([col, val]) => {
      const qCol = quoteIdent(col, dialect);
      if (val === null || val === undefined) return `${qCol} IS NULL`;
      return `${qCol} = ${quoteSqlLiteral(val, dialect)}`;
    })
    .join(' AND ');
}

export function buildBatchMutations(
  dialect: SqlDialect,
  db: string,
  schema: string,
  table: string,
  structure: TableStructure,
  changes: BatchMutationChanges,
): BatchMutationPreview {
  const qTable = qualifiedTableName(db, schema, table, dialect);
  const validCols = new Set(structure.columns.map((c) => c.name));
  const pkCols = structure.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
  const statements: string[] = [];

  const inserts = changes.inserts ?? [];
  const updates = changes.updates ?? [];
  const deletes = changes.deletes ?? [];

  for (const ins of inserts) {
    const entries = Object.entries(ins.values).filter(([k]) => validCols.size === 0 || validCols.has(k));
    if (entries.length === 0) continue;
    const cols = entries.map(([k]) => quoteIdent(k, dialect)).join(', ');
    const vals = entries.map(([, v]) => quoteSqlLiteral(v, dialect)).join(', ');
    statements.push(`INSERT INTO ${qTable} (${cols}) VALUES (${vals});`);
  }

  for (const upd of updates) {
    const setEntries = Object.entries(upd.changes).filter(([k]) => validCols.size === 0 || validCols.has(k));
    if (setEntries.length === 0) continue;
    const keyEntries: Record<string, CellValue> = {};
    if (pkCols.length > 0 && pkCols.every((pk) => Object.prototype.hasOwnProperty.call(upd.keyValues, pk))) {
      for (const pk of pkCols) keyEntries[pk] = upd.keyValues[pk];
    } else {
      Object.assign(keyEntries, upd.keyValues);
    }
    const setSql = setEntries
      .map(([k, v]) => `${quoteIdent(k, dialect)} = ${quoteSqlLiteral(v, dialect)}`)
      .join(', ');
    const whereSql = buildWhereClause(keyEntries, dialect);
    if (dialect === 'clickhouse') {
      statements.push(`ALTER TABLE ${qTable} UPDATE ${setSql} WHERE ${whereSql};`);
    } else {
      statements.push(`UPDATE ${qTable} SET ${setSql} WHERE ${whereSql};`);
    }
  }

  for (const del of deletes) {
    const keyEntries: Record<string, CellValue> = {};
    if (pkCols.length > 0 && pkCols.every((pk) => Object.prototype.hasOwnProperty.call(del.keyValues, pk))) {
      for (const pk of pkCols) keyEntries[pk] = del.keyValues[pk];
    } else {
      Object.assign(keyEntries, del.keyValues);
    }
    const whereSql = buildWhereClause(keyEntries, dialect);
    if (dialect === 'clickhouse') {
      statements.push(`ALTER TABLE ${qTable} DELETE WHERE ${whereSql};`);
    } else {
      statements.push(`DELETE FROM ${qTable} WHERE ${whereSql};`);
    }
  }

  return {
    dialect,
    statements,
    sql: statements.join('\n'),
    insertCount: inserts.length,
    updateCount: updates.length,
    deleteCount: deletes.length,
  };
}

export function dialectSupportsAutoIncrement(dialect: SqlDialect): boolean {
  return ['postgres', 'mysql', 'sqlite', 'mssql'].includes(dialect);
}

function formatColumnDef(col: CreateColumnSpec, dialect: SqlDialect, inlinePk: boolean): string {
  if (col.comment && !['postgres', 'mysql', 'clickhouse'].includes(dialect)) throw new Error(`Column comments are unsupported for ${dialect}.`);
  if (col.isAutoIncrement && !dialectSupportsAutoIncrement(dialect)) throw new Error(`Auto-increment columns are unsupported for ${dialect}.`);
  if (col.unique && ['clickhouse', 'cql', 'influx'].includes(dialect)) throw new Error(`Unique column constraints are unsupported for ${dialect}.`);
  const parts: string[] = [quoteIdent(col.name, dialect)];
  let dataType = col.dataType;
  if (col.isAutoIncrement) {
    if (dialect === 'postgres') {
      const upper = dataType.toUpperCase();
      if (upper === 'BIGINT' || upper === 'INT8') dataType = 'BIGSERIAL';
      else if (upper === 'SMALLINT' || upper === 'INT2') dataType = 'SMALLSERIAL';
      else if (!upper.includes('SERIAL')) dataType = 'SERIAL';
    } else if (dialect === 'sqlite') {
      dataType = 'INTEGER';
    }
  }
  if (dataType) {
    parts.push(dataType);
  }

  if (inlinePk) {
    parts.push('PRIMARY KEY');
    if (col.isAutoIncrement && dialect === 'sqlite') {
      parts.push('AUTOINCREMENT');
    }
  }
  if (col.isAutoIncrement && dialect === 'mysql') {
    parts.push('AUTO_INCREMENT');
  }
  if (col.isAutoIncrement && dialect === 'mssql') {
    parts.push('IDENTITY(1,1)');
  }
  if (col.nullable === false && (!inlinePk || (dialect === 'sqlite' && !/^INTEGER$/i.test(dataType)))) {
    parts.push('NOT NULL');
  } else if (col.nullable === true && !inlinePk && dialect === 'mssql') {
    parts.push('NULL');
  }
  if (col.unique && !inlinePk) {
    parts.push('UNIQUE');
  }
  if (col.defaultValue !== undefined && col.defaultValue !== null && col.defaultValue !== '') {
    parts.push(`DEFAULT ${col.defaultValue}`);
  }
  if (col.comment && (dialect === 'mysql' || dialect === 'clickhouse')) {
    parts.push(`COMMENT ${quoteString(col.comment, dialect)}`);
  }
  return parts.join(' ');
}

export function buildCreateTableDdl(
  dialect: SqlDialect,
  db: string,
  schema: string,
  spec: CreateTableSpec,
): string {
  const qTable = qualifiedTableName(db, schema, spec.name, dialect);
  const explicitPk = spec.primaryKey?.length
    ? spec.primaryKey
    : spec.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
  const useInlinePk = explicitPk.length === 1;

  const lines: string[] = [];
  for (const col of spec.columns) {
    const inlinePk = useInlinePk && explicitPk[0] === col.name;
    lines.push(`  ${formatColumnDef(col, dialect, inlinePk)}`);
  }
  if (explicitPk.length > 1) {
    const pkCols = explicitPk.map((c) => quoteIdent(c, dialect)).join(', ');
    lines.push(`  PRIMARY KEY (${pkCols})`);
  }
  // MySQL requires a leading key. A non-unique key also permits repeated IDs
  // when a different column leads the composite primary key.
  const auto = dialect === 'mysql' && spec.columns.find((c) => c.isAutoIncrement);
  const indexes = dialect === 'mysql' ? spec.mysql?.indexes ?? [] : [];
  for (const idx of indexes) {
    const cols = idx.columns.map((c) => quoteIdent(c, dialect)).join(', ');
    lines.push(`  ${idx.unique ? 'UNIQUE ' : ''}KEY ${quoteIdent(idx.name, dialect)} (${cols})`);
  }
  if (auto && explicitPk[0] !== auto.name && !auto.unique && !indexes.some((idx) => idx.columns[0] === auto.name)) {
    lines.push(`  KEY (${quoteIdent(auto.name, dialect)})`);
  }
  for (const fk of spec.foreignKeys ?? []) {
    const fkCols = fk.columns.map((c) => quoteIdent(c, dialect)).join(', ');
    const refDb =
      dialect === 'mysql' || dialect === 'clickhouse' || dialect === 'tdengine'
        ? (fk.referencedSchema || db)
        : db;
    const refTable = dialect === 'sqlite' ? quoteIdent(fk.referencedTable, dialect)
      : qualifiedTableName(refDb, fk.referencedSchema ?? schema, fk.referencedTable, dialect);
    const refCols = fk.referencedColumns.filter(Boolean).map((c) => quoteIdent(c, dialect)).join(', ');
    const refColsSql = refCols ? ` (${refCols})` : '';
    const constraintPrefix = fk.name ? `CONSTRAINT ${quoteIdent(fk.name, dialect)} ` : '';
    let fkLine = `  ${constraintPrefix}FOREIGN KEY (${fkCols}) REFERENCES ${refTable}${refColsSql}`;
    if (fk.onDelete) fkLine += ` ON DELETE ${fk.onDelete}`;
    if (fk.onUpdate) fkLine += ` ON UPDATE ${fk.onUpdate}`;
    lines.push(fkLine);
  }

  for (const check of spec.checkConstraints ?? []) {
    const prefix = check.name ? `CONSTRAINT ${quoteIdent(check.name, dialect)} ` : '';
    const expression = /^\s*CHECK\s*\(/i.test(check.expression) ? check.expression : `CHECK (${check.expression})`;
    lines.push(`  ${prefix}${expression}`);
  }
  const ifNotExists = spec.ifNotExists && dialect !== 'mssql' ? 'IF NOT EXISTS ' : '';
  let suffix = '';
  if (dialect === 'clickhouse') {
    const orderKey = explicitPk.length > 0 ? explicitPk.map((c) => quoteIdent(c, dialect)).join(', ') : 'tuple()';
    suffix = ` ENGINE = MergeTree() ORDER BY (${orderKey})`;
  } else if (dialect === 'mysql' && spec.comment) {
    suffix = ` COMMENT=${quoteString(spec.comment, dialect)}`;
  }
  if (dialect === 'mysql' && spec.mysql) {
    const { engine, charset, collation } = spec.mysql;
    if (engine && /^(?:InnoDB|MyISAM)$/i.test(engine)) suffix += ` ENGINE = ${engine}`;
    if (charset && /^\w+$/.test(charset)) suffix += ` DEFAULT CHARACTER SET = ${charset}`;
    if (collation && /^\w+$/.test(collation)) suffix += ` COLLATE = ${collation}`;
  }
  if (auto && spec.autoIncrement && Number.isSafeInteger(spec.autoIncrement) && spec.autoIncrement > 0) {
    suffix += ` AUTO_INCREMENT=${spec.autoIncrement}`;
  }

  const ddl = `CREATE TABLE ${ifNotExists}${qTable} (\n${lines.join(',\n')}\n)${suffix};`;
  const comments = dialect === 'postgres' ? [
    ...(spec.comment !== undefined ? [`COMMENT ON TABLE ${qTable} IS ${quoteString(spec.comment, dialect)};`] : []),
    ...spec.columns.filter((column) => column.comment).map((column) => `COMMENT ON COLUMN ${qTable}.${quoteIdent(column.name, dialect)} IS ${quoteString(column.comment!, dialect)};`),
  ] : [];
  if (spec.ifNotExists && dialect === 'mssql') {
    return `IF OBJECT_ID(${quoteMssqlUnicodeString(qTable)}, N'U') IS NULL\n${ddl}`;
  }
  if (spec.ifNotExists && dialect === 'postgres' && comments.length > 0) {
    const plainCreate = `CREATE TABLE ${qTable} (\n${lines.join(',\n')}\n)${suffix};`;
    const body = `BEGIN\n  IF to_regclass(${quoteString(qTable, dialect)}) IS NULL THEN\n${[plainCreate, ...comments].join('\n')}\n  END IF;\nEND`;
    let tag = '$ndb$';
    let suffixIdx = 1;
    while (body.includes(tag)) tag = `$ndb_${suffixIdx++}$`;
    return `DO ${tag}\n${body}\n${tag};`;
  }
  return [ddl, ...comments].join('\n');
}

function unwrapClickHouseWrapper(
  dataType: string,
  wrapper: 'Nullable' | 'LowCardinality',
): string | null {
  const trimmed = dataType.trim();
  const prefixMatch = trimmed.match(new RegExp(`^${wrapper}\\s*\\(`, 'i'));
  if (!prefixMatch || !trimmed.endsWith(')')) return null;
  let depth = 0;
  let inSingle = false;
  for (let i = prefixMatch[0].length - 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inSingle) {
      if (ch === '\\' && i + 1 < trimmed.length) {
        i++;
      } else if (ch === "'" && trimmed[i + 1] === "'") {
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0 && i < trimmed.length - 1) return null;
    }
  }
  if (depth !== 0 || inSingle) return null;
  return trimmed.slice(prefixMatch[0].length, -1).trim();
}

/** Detect ClickHouse nullability, including `LowCardinality(Nullable(T))`. */
export function isClickHouseNullableType(dataType: string): boolean {
  if (unwrapClickHouseWrapper(dataType, 'Nullable') !== null) return true;
  const lcInner = unwrapClickHouseWrapper(dataType, 'LowCardinality');
  return lcInner !== null && unwrapClickHouseWrapper(lcInner, 'Nullable') !== null;
}

/**
 * Toggle ClickHouse nullability while keeping `LowCardinality(...)` as the outer wrapper
 * (`LowCardinality(Nullable(T))` instead of invalid `Nullable(LowCardinality(T))`).
 */
export function formatClickHouseColumnType(
  dataType: string,
  nullable: boolean | undefined,
): string {
  const trimmed = dataType.trim();
  if (nullable === undefined) return trimmed;
  const lcInner = unwrapClickHouseWrapper(trimmed, 'LowCardinality');
  if (lcInner !== null) {
    const innerNullable = unwrapClickHouseWrapper(lcInner, 'Nullable');
    if (nullable) {
      return innerNullable !== null ? trimmed : `LowCardinality(Nullable(${lcInner}))`;
    }
    return innerNullable !== null ? `LowCardinality(${innerNullable})` : trimmed;
  }
  const nullableInner = unwrapClickHouseWrapper(trimmed, 'Nullable');
  if (nullable) {
    return nullableInner !== null ? trimmed : `Nullable(${trimmed})`;
  }
  return nullableInner !== null ? nullableInner : trimmed;
}

/**
 * Join multiple executable DDL/migration statements into a single script.
 * For SQL Server (`mssql`), inserts `GO` batch separators so repeated `DECLARE`
 * blocks and batch-scoped DDL statements execute cleanly in SSMS, `sqlcmd`, and `MssqlDriver`.
 */
export function joinSqlScriptStatements(
  statements: readonly string[],
  dialect: SqlDialect,
  separator = '\n',
): string {
  const nonEmpty = statements.map((s) => s.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return '';
  if (dialect === 'mssql' && nonEmpty.length > 1) {
    const batchSep = separator.includes('\n\n') ? '\nGO\n\n' : '\nGO\n';
    return nonEmpty.join(batchSep);
  }
  return nonEmpty.join(separator);
}

export function buildAlterTableDdl(
  dialect: SqlDialect,
  db: string,
  schema: string,
  table: string,
  diff: TableStructureDiff,
): string[] {
  if (diff.tableComment !== undefined && !['postgres', 'mysql', 'clickhouse'].includes(dialect)) {
    throw new Error(`Table comments are unsupported by the ${dialect} structure designer.`);
  }
  if (dialect !== 'mysql' && (diff.tableEngine || diff.tableCharset || diff.tableCollation || diff.tableAutoIncrement !== undefined)) {
    throw new Error(`Physical table options are unsupported by the ${dialect} structure designer.`);
  }
  if (!['postgres', 'mysql', 'mssql'].includes(dialect) &&
    (diff.addForeignKeys?.length || diff.dropForeignKeys?.length)) {
    throw new Error(`Foreign key changes require a table rebuild or are unsupported for ${dialect}.`);
  }
  if (!['postgres', 'mysql', 'mssql', 'clickhouse'].includes(dialect) &&
    (diff.addCheckConstraints?.length || diff.dropCheckConstraints?.length)) {
    throw new Error(`CHECK changes require a table rebuild or are unsupported for ${dialect}.`);
  }
  if (dialect === 'cql' && (diff.renameTableTo || diff.alterColumns?.length)) {
    throw new Error('CQL table renames and column definition edits are unsupported by this driver.');
  }
  const stmts: string[] = [];
  let currentTable = table;
  const qCurrent = () => qualifiedTableName(db, schema, currentTable, dialect);

  if (diff.renameTableTo && diff.renameTableTo !== table) {
    if (dialect === 'mysql') {
      stmts.push(`RENAME TABLE ${qCurrent()} TO ${qualifiedTableName(db, schema, diff.renameTableTo, dialect)};`);
    } else if (dialect === 'mssql') {
      stmts.push(`EXEC sp_rename ${quoteMssqlUnicodeString(qCurrent())}, ${quoteMssqlUnicodeString(diff.renameTableTo)};`);
    } else {
      stmts.push(`ALTER TABLE ${qCurrent()} RENAME TO ${quoteIdent(diff.renameTableTo, dialect)};`);
    }
    currentTable = diff.renameTableTo;
  }

  for (const col of diff.addColumns ?? []) {
    stmts.push(`ALTER TABLE ${qCurrent()} ADD ${dialect === 'mssql' ? '' : 'COLUMN '}${formatColumnDef(col, dialect, false)};`);
    if (col.comment && dialect === 'postgres') {
      stmts.push(
        `COMMENT ON COLUMN ${qCurrent()}.${quoteIdent(col.name, dialect)} IS ${quoteString(col.comment, dialect)};`,
      );
    }
  }

  for (const ren of diff.renameColumns ?? []) {
    if (dialect === 'mssql') {
      const renameProc = db ? `${quoteIdent(db, dialect)}.sys.sp_rename` : 'sp_rename';
      const qThreePart = `${quoteIdent(schema || 'dbo', dialect)}.${quoteIdent(currentTable, dialect)}.${quoteIdent(ren.from, dialect)}`;
      stmts.push(`EXEC ${renameProc} ${quoteMssqlUnicodeString(qThreePart)}, ${quoteMssqlUnicodeString(ren.to)}, N'COLUMN';`);
      continue;
    }
    stmts.push(
      `ALTER TABLE ${qCurrent()} RENAME COLUMN ${quoteIdent(ren.from, dialect)} TO ${quoteIdent(ren.to, dialect)};`,
    );
  }

  let mssqlDefaultBlockIdx = 0;
  for (const alt of diff.alterColumns ?? []) {
    const qCol = quoteIdent(alt.name, dialect);
    if (alt.unique === false && dialect !== 'sqlite') {
      throw new Error('Remove the named unique index or constraint explicitly instead of clearing the column Unique option.');
    }
    if (dialect === 'postgres') {
      if (alt.dataType) {
        stmts.push(`ALTER TABLE ${qCurrent()} ALTER COLUMN ${qCol} TYPE ${alt.dataType};`);
      }
      if (alt.nullable === false) {
        stmts.push(`ALTER TABLE ${qCurrent()} ALTER COLUMN ${qCol} SET NOT NULL;`);
      } else if (alt.nullable === true) {
        stmts.push(`ALTER TABLE ${qCurrent()} ALTER COLUMN ${qCol} DROP NOT NULL;`);
      }
      if (alt.defaultValue !== undefined) {
        if (alt.defaultValue === null || alt.defaultValue === '') {
          stmts.push(`ALTER TABLE ${qCurrent()} ALTER COLUMN ${qCol} DROP DEFAULT;`);
        } else {
          stmts.push(`ALTER TABLE ${qCurrent()} ALTER COLUMN ${qCol} SET DEFAULT ${alt.defaultValue};`);
        }
      }
      if (alt.unique === true) {
        const uqName = quoteIdent(`uq_${currentTable}_${alt.name}`, dialect);
        stmts.push(`ALTER TABLE ${qCurrent()} ADD CONSTRAINT ${uqName} UNIQUE (${qCol});`);
      }
      if (alt.comment !== undefined) {
        stmts.push(`COMMENT ON COLUMN ${qCurrent()}.${qCol} IS ${quoteString(alt.comment, dialect)};`);
      }
    } else if (dialect === 'mysql') {
      const colDef = formatColumnDef(
        {
          name: alt.name,
          dataType: alt.dataType ?? 'VARCHAR(255)',
          nullable: alt.nullable,
          defaultValue: alt.defaultValue,
          unique: alt.unique,
          isAutoIncrement: alt.isAutoIncrement,
          comment: alt.comment,
        },
        dialect,
        false,
      );
      stmts.push(`ALTER TABLE ${qCurrent()} MODIFY COLUMN ${colDef};`);
    } else if (dialect === 'clickhouse') {
      if (alt.dataType || alt.nullable !== undefined) {
        if (!alt.dataType) throw new Error('ClickHouse nullability changes require the current column data type.');
        const type = formatClickHouseColumnType(alt.dataType, alt.nullable);
        const defaultSql = alt.defaultValue ? ` DEFAULT ${alt.defaultValue}` : '';
        stmts.push(`ALTER TABLE ${qCurrent()} MODIFY COLUMN ${qCol} ${type}${defaultSql};`);
      } else if (alt.defaultValue) {
        stmts.push(`ALTER TABLE ${qCurrent()} MODIFY COLUMN ${qCol} DEFAULT ${alt.defaultValue};`);
      }
      if (alt.defaultValue === null || alt.defaultValue === '') {
        stmts.push(`ALTER TABLE ${qCurrent()} MODIFY COLUMN ${qCol} REMOVE DEFAULT;`);
      }
      if (alt.comment !== undefined) {
        stmts.push(`ALTER TABLE ${qCurrent()} COMMENT COLUMN ${qCol} ${quoteString(alt.comment, dialect)};`);
      }
      if (alt.unique !== undefined) throw new Error('ClickHouse does not enforce unique column constraints.');
    } else if (dialect === 'mssql') {
      if (alt.dataType) stmts.push(`ALTER TABLE ${qCurrent()} ALTER COLUMN ${qCol} ${alt.dataType}${alt.nullable === false ? ' NOT NULL' : alt.nullable === true ? ' NULL' : ''};`);
      else if (alt.nullable !== undefined) throw new Error('SQL Server nullability changes require the current column data type.');
      if (alt.defaultValue !== undefined) {
        const objectName = quoteMssqlUnicodeString(qCurrent());
        const colName = quoteMssqlUnicodeString(alt.name);
        const dropPrefix = quoteMssqlUnicodeString(`ALTER TABLE ${qCurrent()} DROP CONSTRAINT `);
        const sysPrefix = db ? `${quoteIdent(db, dialect)}.` : '';
        mssqlDefaultBlockIdx += 1;
        const varSuffix = mssqlDefaultBlockIdx === 1 ? '' : `_${mssqlDefaultBlockIdx}`;
        const defaultVar = `@ndb_default${varSuffix}`;
        const dropSqlVar = `@ndb_drop_sql${varSuffix}`;
        // Keep DECLARE/SELECT/SET/IF in one T-SQL batch (no internal semicolons) so statement splitters keep variables in scope.
        stmts.push(`DECLARE ${defaultVar} sysname, ${dropSqlVar} nvarchar(max)
SELECT ${defaultVar} = dc.name FROM ${sysPrefix}sys.default_constraints dc JOIN ${sysPrefix}sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id
WHERE dc.parent_object_id = OBJECT_ID(${objectName}) AND c.name = ${colName}
SET ${dropSqlVar} = ${dropPrefix} + QUOTENAME(${defaultVar})
IF ${defaultVar} IS NOT NULL EXEC(${dropSqlVar});`);
        if (alt.defaultValue !== null && alt.defaultValue !== '') stmts.push(`ALTER TABLE ${qCurrent()} ADD DEFAULT ${alt.defaultValue} FOR ${qCol};`);
      }
      if (alt.unique) stmts.push(`ALTER TABLE ${qCurrent()} ADD CONSTRAINT ${quoteIdent(`uq_${currentTable}_${alt.name}`, dialect)} UNIQUE (${qCol});`);
      if (alt.comment !== undefined) throw new Error('Edit SQL Server extended properties explicitly to change column comments.');
    } else {
      throw new Error(`Column definition edits require a table rebuild or are unsupported for ${dialect}.`);
    }
  }

  for (const colName of diff.dropColumns ?? []) {
    stmts.push(`ALTER TABLE ${qCurrent()} DROP COLUMN ${quoteIdent(colName, dialect)};`);
  }

  for (const fkName of diff.dropForeignKeys ?? []) {
    if (dialect === 'mysql') {
      stmts.push(`ALTER TABLE ${qCurrent()} DROP FOREIGN KEY ${quoteIdent(fkName, dialect)};`);
    } else if (dialect === 'postgres' || dialect === 'mssql') {
      stmts.push(`ALTER TABLE ${qCurrent()} DROP CONSTRAINT IF EXISTS ${quoteIdent(fkName, dialect)};`);
    }
  }

  for (const fk of diff.addForeignKeys ?? []) {
    if (dialect === 'postgres' || dialect === 'mysql' || dialect === 'mssql') {
      const constraintName =
        fk.name || `fk_${currentTable}_${fk.columns.join('_')}_${fk.referencedTable}`;
      const srcCols = fk.columns.map((c) => quoteIdent(c, dialect)).join(', ');
      const refDb = dialect === 'mysql' ? (fk.referencedSchema || db) : db;
      const refTbl = qualifiedTableName(
        refDb,
        fk.referencedSchema ?? schema,
        fk.referencedTable,
        dialect,
      );
      const refCols = fk.referencedColumns.map((c) => quoteIdent(c, dialect)).join(', ');
      let stmt = `ALTER TABLE ${qCurrent()} ADD CONSTRAINT ${quoteIdent(constraintName, dialect)} FOREIGN KEY (${srcCols}) REFERENCES ${refTbl} (${refCols})`;
      if (fk.onDelete && fk.onDelete !== 'NO ACTION') stmt += ` ON DELETE ${fk.onDelete}`;
      if (fk.onUpdate && fk.onUpdate !== 'NO ACTION') stmt += ` ON UPDATE ${fk.onUpdate}`;
      stmts.push(`${stmt};`);
    }
  }

  for (const chkName of diff.dropCheckConstraints ?? []) {
    if (dialect === 'mysql') {
      stmts.push(`ALTER TABLE ${qCurrent()} DROP CHECK ${quoteIdent(chkName, dialect)};`);
    } else if (dialect === 'postgres' || dialect === 'mssql' || dialect === 'clickhouse') {
      stmts.push(`ALTER TABLE ${qCurrent()} DROP CONSTRAINT IF EXISTS ${quoteIdent(chkName, dialect)};`);
    }
  }

  for (const chk of diff.addCheckConstraints ?? []) {
    if (dialect === 'postgres' || dialect === 'mysql' || dialect === 'mssql' || dialect === 'clickhouse') {
      const name = chk.name || `chk_${currentTable}_${stmts.length + 1}`;
      const expr = /^\s*CHECK\s*\(/i.test(chk.expression)
        ? chk.expression.trim()
        : `CHECK (${chk.expression.trim()})`;
      stmts.push(
        `ALTER TABLE ${qCurrent()} ADD CONSTRAINT ${quoteIdent(name, dialect)} ${expr};`,
      );
    }
  }

  for (const idx of diff.addIndexes ?? []) {
    const uniqueKw = idx.unique ? 'UNIQUE ' : '';
    const cols = idx.columns.map((c) => quoteIdent(c, dialect)).join(', ');
    const indexName = dialect === 'sqlite' && schema ? `${quoteIdent(schema, dialect)}.${quoteIdent(idx.name, dialect)}` : quoteIdent(idx.name, dialect);
    const indexTable = dialect === 'sqlite' ? quoteIdent(currentTable, dialect) : qCurrent();
    stmts.push(`CREATE ${uniqueKw}INDEX ${indexName} ON ${indexTable} (${cols});`);
  }

  for (const idxName of diff.dropIndexes ?? []) {
    if (dialect === 'mysql' || dialect === 'mssql') {
      stmts.push(`DROP INDEX ${quoteIdent(idxName, dialect)} ON ${qCurrent()};`);
    } else {
      const qIdx =
        (dialect === 'postgres' || dialect === 'sqlite') && schema
          ? `${quoteIdent(schema, dialect)}.${quoteIdent(idxName, dialect)}`
          : quoteIdent(idxName, dialect);
      stmts.push(`DROP INDEX IF EXISTS ${qIdx};`);
    }
  }

  // Table physical options (full workbench parity: comment, storage engine, charset, collation, auto_increment)
  if (dialect === 'mysql') {
    const opts: string[] = [];
    if (diff.tableEngine) opts.push(`ENGINE = ${diff.tableEngine.replace(/[^a-zA-Z0-9_]/g, '')}`);
    if (diff.tableCharset) opts.push(`DEFAULT CHARACTER SET = ${diff.tableCharset.replace(/[^a-zA-Z0-9_]/g, '')}`);
    if (diff.tableCollation) opts.push(`COLLATE = ${diff.tableCollation.replace(/[^a-zA-Z0-9_]/g, '')}`);
    if (typeof diff.tableAutoIncrement === 'number' && Number.isFinite(diff.tableAutoIncrement)) {
      opts.push(`AUTO_INCREMENT = ${Math.max(1, Math.floor(diff.tableAutoIncrement))}`);
    }
    if (diff.tableComment !== undefined) {
      opts.push(`COMMENT = ${quoteString(diff.tableComment ?? '', dialect)}`);
    }
    if (opts.length > 0) {
      stmts.push(`ALTER TABLE ${qCurrent()} ${opts.join(' ')};`);
    }
  } else if (dialect === 'postgres') {
    if (diff.tableComment !== undefined) {
      const val = diff.tableComment === null ? 'NULL' : quoteString(diff.tableComment, dialect);
      stmts.push(`COMMENT ON TABLE ${qCurrent()} IS ${val};`);
    }
  } else if (dialect === 'clickhouse') {
    if (diff.tableComment !== undefined) {
      stmts.push(`ALTER TABLE ${qCurrent()} MODIFY COMMENT ${quoteString(diff.tableComment ?? '', dialect)};`);
    }
  }

  return stmts;
}

export function buildDropObjectSql(
  dialect: SqlDialect,
  db: string,
  schema: string,
  name: string,
  kind: DropObjectKind,
  cascade = false,
  tableName?: string,
  routineSignature?: string,
): string {
  const qName = qualifiedTableName(db, schema, name, dialect);
  const qSimple = quoteIdent(name, dialect);
  const cascadeSql = cascade && dialect === 'postgres' ? ' CASCADE' : '';
  const sigSql = routineSignature ?? '';
  switch (kind) {
    case 'table':
      return `DROP TABLE IF EXISTS ${qName}${cascadeSql};`;
    case 'view':
      return `DROP VIEW IF EXISTS ${qName}${cascadeSql};`;
    case 'materialized_view':
      return dialect === 'postgres' || dialect === 'cql'
        ? `DROP MATERIALIZED VIEW IF EXISTS ${qName}${cascadeSql};`
        : `DROP VIEW IF EXISTS ${qName}${cascadeSql};`;
    case 'index':
      return `DROP INDEX IF EXISTS ${qName}${cascadeSql};`;
    case 'trigger':
      if ((dialect === 'postgres' || dialect === 'cql') && tableName) {
        const qTable = qualifiedTableName(db, schema, tableName, dialect);
        return `DROP TRIGGER IF EXISTS ${quoteIdent(name, dialect)} ON ${qTable}${cascadeSql};`;
      }
      return `DROP TRIGGER IF EXISTS ${qName}${cascadeSql};`;
    case 'procedure':
      return `DROP PROCEDURE IF EXISTS ${qName}${sigSql}${cascadeSql};`;
    case 'table_function':
      return `DROP TABLE FUNCTION IF EXISTS ${qName}${sigSql}${cascadeSql};`;
    case 'function':
    case 'routine':
      return `DROP FUNCTION IF EXISTS ${qName}${sigSql}${cascadeSql};`;
    case 'sequence':
      return `DROP SEQUENCE IF EXISTS ${qName}${cascadeSql};`;
    case 'event':
      return `DROP EVENT IF EXISTS ${qName};`;
    case 'extension':
      return `DROP EXTENSION IF EXISTS ${qSimple}${cascadeSql};`;
    case 'synonym':
      return `DROP SYNONYM IF EXISTS ${qName};`;
    case 'custom_type':
      return `DROP TYPE IF EXISTS ${qName}${cascadeSql};`;
    case 'database':
      return `DROP DATABASE IF EXISTS ${qSimple};`;
    case 'schema':
      return `DROP SCHEMA IF EXISTS ${qSimple}${cascadeSql};`;
  }
}

export function buildTruncateTableSql(
  dialect: SqlDialect,
  db: string,
  schema: string,
  table: string,
  cascade = false,
): string {
  const qName = qualifiedTableName(db, schema, table, dialect);
  if (dialect === 'sqlite') {
    return `DELETE FROM ${qName};`;
  }
  const cascadeSql = cascade && dialect === 'postgres' ? ' CASCADE' : '';
  return `TRUNCATE TABLE ${qName}${cascadeSql};`;
}
