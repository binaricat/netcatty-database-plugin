/**
 * Schema diff engine (with FK diffing & structured diff tree items) & SQL dump generator
 * across PostgreSQL, MySQL, SQLite, and ClickHouse.
 */

import {
  resolveEngineFamily,
  type CellValue,
  type CheckConstraintStructure,
  type CreateTableSpec,
  type DatabaseEngineId,
  type DropObjectKind,
  type ForeignKeyStructure,
  type RelationalDriver,
  type RoutineSummary,
  type SchemaDiffItem,
  type SchemaDiffResult,
  type SchemaMetadataKind,
  type SchemaSnapshot,
  type SchemaTableDiff,
  type SqlDialect,
  type TableStructure,
  type TableStructureDiff,
  type ViewSummary,
} from '../drivers/types';
import {
  buildAlterTableDdl,
  buildCreateTableDdl,
  buildDropObjectSql,
  joinSqlScriptStatements,
  qualifiedTableName,
  quoteIdent,
  quoteSqlLiteral,
} from '../drivers/sqlDialect';
import {
  buildEngineDropObjectSql,
  formatPostgresRoutineDropSignature,
  formatPostgresRoutineIdentitySignature,
  formatSnowflakeRoutineDropSignature,
  formatTrinoRoutineDropSignature,
  isPostgresRoutineEngine,
  resolveRoutineDropKind,
} from './routineSql';

function isGeneratedColumnExtra(extra: string | null | undefined): boolean {
  if (!extra) return false;
  const cleaned = extra.replace(/\bDEFAULT_GENERATED\b/gi, '');
  return /\b(?:VIRTUAL|STORED|PERSISTENT)\s+GENERATED\b|\bGENERATED\b/i.test(cleaned);
}

function isUsableViewSqlBody(rawDef: string): boolean {
  const cleaned = stripLeadingSqlComments(rawDef);
  if (!cleaned) return false;
  return /^(?:CREATE|SELECT|WITH|VALUES|TABLE|\()/i.test(cleaned);
}

function fkSignature(fk: ForeignKeyStructure): string {
  return `${fk.columns.join(',')}->${fk.referencedTable}(${fk.referencedColumns.join(',')})`;
}

const READ_ONLY_BODY_VIEW_ENGINES = new Set<string>([
  'snowflake',
  'databricks',
  'trino',
  'prestosql',
  'databend',
  'bigquery',
]);

function stripLeadingSqlComments(sql: string): string {
  return sql.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '').trim();
}

function isCompleteRoutineCreateDdl(definition: string | undefined): boolean {
  const cleaned = stripLeadingSqlComments(definition ?? '');
  if (!cleaned) return false;
  return /^CREATE\s+(?:OR\s+(?:REPLACE|ALTER)\s+)?(?:DEFINER\s*=\s*(?:'(?:[^']|'')*'|`(?:[^`]|``)*`|"(?:[^"]|"")*"|\S+)\s+)?(?:(?:TEMP|TEMPORARY|SECURE|EXTERNAL|AGGREGATE|WINDOW|TABLE|VOLATILE)\s+)*(?:FUNCTION|PROCEDURE)\b/i.test(
    cleaned,
  );
}

function collapseWhitespaceOutsideQuotes(text: string): string {
  let out = '';
  let inQuote: "'" | '"' | '`' | ']' | null = null;
  let pendingSpace = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuote) {
      out += ch;
      if (ch === inQuote) {
        if (text[i + 1] === inQuote) {
          out += text[++i];
        } else {
          inQuote = null;
        }
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out += ' ';
      pendingSpace = false;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inQuote = ch;
    } else if (ch === '[') {
      inQuote = ']';
    }
    out += ch;
  }
  return out;
}

function normalizeCheckExpression(expression: string): string {
  let normalized = collapseWhitespaceOutsideQuotes(expression);
  const checkMatch = normalized.match(/^CHECK\s*\(([\s\S]*)\)$/i);
  if (checkMatch) normalized = checkMatch[1].trim();
  while (normalized.startsWith('(') && normalized.endsWith(')')) {
    let depth = 0;
    let inQuote: string | null = null;
    let wrapsAll = true;
    for (let i = 0; i < normalized.length; i++) {
      const ch = normalized[i];
      if (inQuote) {
        if (ch === inQuote) {
          if (normalized[i + 1] === inQuote) i++;
          else inQuote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        inQuote = ch;
        continue;
      }
      if (ch === '[') {
        inQuote = ']';
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0 && i < normalized.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    normalized = normalized.slice(1, -1).trim();
  }
  return normalized;
}

/**
 * Load a SchemaSnapshot for Schema Diff without turning failed optional metadata
 * lookups (views/routines/triggers/sequences) into silent empty lists that would
 * cause destructive drops on the target.
 */
export async function loadSchemaSnapshotForDiff(
  driver: Pick<
    RelationalDriver,
    'engine' | 'listTables' | 'getTableStructure' | 'listViews' | 'listRoutines' | 'listTriggers' | 'listSequences'
  >,
  dialect: SqlDialect,
  db: string,
  schema: string,
): Promise<SchemaSnapshot> {
  const unavailableMetadata: SchemaMetadataKind[] = [];
  const loadOptional = async <T>(kind: SchemaMetadataKind, loader: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await loader();
    } catch {
      unavailableMetadata.push(kind);
      return [];
    }
  };
  const [tbls, views, routines, triggers, sequences] = await Promise.all([
    driver.listTables(db, schema),
    loadOptional('views', () => driver.listViews(db, schema)),
    loadOptional('routines', () => driver.listRoutines(db, schema)),
    loadOptional('triggers', () => driver.listTriggers(db, schema)),
    driver.listSequences
      ? loadOptional('sequences', () => driver.listSequences!(db, schema))
      : Promise.resolve([]),
  ]);
  const structs = await Promise.all(tbls.map((tb) => driver.getTableStructure(db, schema, tb.name)));
  return {
    dialect,
    engine: driver.engine,
    database: db,
    schema,
    tables: structs,
    views,
    routines,
    triggers,
    sequences,
    ...(unavailableMetadata.length > 0 ? { unavailableMetadata } : {}),
  };
}

/**
 * Generate a migration plan to update `targetSchema` (current state) to match
 * `sourceSchema` (desired state).
 */
export function diffSourceToTarget(
  driver: { diffSchemas(leftSchema: SchemaSnapshot, rightSchema: SchemaSnapshot): SchemaDiffResult },
  sourceSchema: SchemaSnapshot,
  targetSchema: SchemaSnapshot,
): SchemaDiffResult {
  return driver.diffSchemas(targetSchema, sourceSchema);
}

function isReadOnlyBodyOnlyView(view: ViewSummary, snap: SchemaSnapshot): boolean {
  if (view.readOnlyDefinition) return true;
  const def = view.definition?.trim();
  if (!def) return false;
  if (/^(?:CREATE|ALTER)\b/i.test(stripLeadingSqlComments(def))) return false;
  return snap.dialect === 'trino' || (snap.engine !== undefined && READ_ONLY_BODY_VIEW_ENGINES.has(snap.engine));
}

function resolveSnapshotEngine(snap: SchemaSnapshot): DatabaseEngineId | undefined {
  if (snap.engine) return snap.engine;
  if (snap.dialect === 'trino') return 'trino';
  return undefined;
}

function normalizeRoutineSignature(
  routine: RoutineSummary,
  dialect: SqlDialect,
  engine?: DatabaseEngineId,
): string {
  if (routine.arguments === undefined) return '';
  if (engine === 'snowflake') {
    const sfSig = formatSnowflakeRoutineDropSignature(routine.arguments);
    if (sfSig) return sfSig;
  } else if (engine === 'trino' || engine === 'prestosql') {
    const trinoSig = formatTrinoRoutineDropSignature(routine.arguments);
    if (trinoSig) return trinoSig;
  } else if (isPostgresRoutineEngine(dialect, engine)) {
    const pgSig = formatPostgresRoutineDropSignature(routine.arguments, routine.kind);
    if (pgSig) return pgSig;
  }
  const trimmed = routine.arguments.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '()';
  return trimmed.startsWith('(') && trimmed.endsWith(')') ? trimmed : `(${trimmed})`;
}

function supportsRoutineOverloading(dialect: SqlDialect, engine?: DatabaseEngineId): boolean {
  if (engine) {
    if (
      engine === 'snowflake' ||
      engine === 'trino' ||
      engine === 'prestosql' ||
      engine === 'cassandra' ||
      engine === 'scylladb'
    ) {
      return true;
    }
    return resolveEngineFamily(engine) === 'postgres';
  }
  return dialect === 'postgres' || dialect === 'trino' || dialect === 'cql';
}

function routineIdentityKey(
  routine: RoutineSummary,
  dialect: SqlDialect,
  engine?: DatabaseEngineId,
): string {
  if (!supportsRoutineOverloading(dialect, engine)) {
    return `${routine.kind}:${routine.name}`;
  }
  const sig = isPostgresRoutineEngine(dialect, engine)
    ? (formatPostgresRoutineIdentitySignature(routine.arguments) ?? normalizeRoutineSignature(routine, dialect, engine))
    : normalizeRoutineSignature(routine, dialect, engine);
  return sig ? `${routine.kind}:${routine.name}${sig}` : `${routine.kind}:${routine.name}`;
}

function routineDisplayName(
  routine: RoutineSummary,
  dialect: SqlDialect,
  engine?: DatabaseEngineId,
): string {
  const sig = normalizeRoutineSignature(routine, dialect, engine);
  return sig ? `${routine.name}${sig}` : routine.name;
}

function skipSqliteWsAndComments(sql: string, start: number): number | null {
  let i = start;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) return null;
      i = end + 2;
      continue;
    }
    break;
  }
  return i;
}

function inspectSingleSqliteStatement(sql: string): {
  valid: boolean;
  hasSemicolon: boolean;
  endsInLineComment: boolean;
} {
  let i = 0;
  let seenSemi = false;
  let endsInLineComment = false;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      if (ch === '\n') endsInLineComment = false;
      i++;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      endsInLineComment = i >= sql.length;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) return { valid: false, hasSemicolon: false, endsInLineComment: false };
      endsInLineComment = false;
      i = end + 2;
      continue;
    }
    if (seenSemi) return { valid: false, hasSemicolon: false, endsInLineComment: false };
    endsInLineComment = false;
    if (ch === "'" || ch === '"' || ch === '`') {
      i++;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return { valid: false, hasSemicolon: false, endsInLineComment: false };
      continue;
    }
    if (ch === '[') {
      const end = sql.indexOf(']', i + 1);
      if (end < 0) return { valid: false, hasSemicolon: false, endsInLineComment: false };
      i = end + 1;
      continue;
    }
    if (ch === ';') {
      seenSemi = true;
      i++;
      continue;
    }
    i++;
  }
  return { valid: true, hasSemicolon: seenSemi, endsInLineComment };
}

function readSqliteKeyword(sql: string, pos: number): { word: string; end: number } | null {
  const start = skipSqliteWsAndComments(sql, pos);
  if (start === null || start >= sql.length) return null;
  if (!/[A-Za-z_]/.test(sql[start])) return null;
  let end = start + 1;
  while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end])) end++;
  return { word: sql.slice(start, end).toUpperCase(), end };
}

function readSqliteIdentifier(
  sql: string,
  pos: number,
): { start: number; end: number; name: string } | null {
  const start = skipSqliteWsAndComments(sql, pos);
  if (start === null || start >= sql.length) return null;
  const ch = sql[start];
  if (ch === '"' || ch === '`') {
    let i = start + 1;
    let name = '';
    while (i < sql.length) {
      if (sql[i] === ch) {
        if (sql[i + 1] === ch) {
          name += ch;
          i += 2;
          continue;
        }
        return { start, end: i + 1, name };
      }
      name += sql[i++];
    }
    return null;
  }
  if (ch === '[') {
    const end = sql.indexOf(']', start + 1);
    if (end < 0) return null;
    return { start, end: end + 1, name: sql.slice(start + 1, end) };
  }
  if (/[A-Za-z_\u0080-\uFFFF]/.test(ch)) {
    let end = start + 1;
    while (end < sql.length && /[A-Za-z0-9_$\u0080-\uFFFF]/.test(sql[end])) end++;
    return { start, end, name: sql.slice(start, end) };
  }
  return null;
}

/**
 * Preserve an original SQLite `CREATE TABLE (...)` statement (including `STRICT`,
 * `WITHOUT ROWID`, generated columns, collations, conflict clauses, etc.) while
 * safely qualifying (or unqualifying for `main`) the table target for `targetSchema`.
 * Returns `null` when the DDL cannot be safely qualified so callers mark the migration manual.
 */
function tryQualifySqliteCreateTableDdl(
  createDdl: string,
  targetSchema: string,
  expectedTableName: string,
): string | null {
  const trimmed = createDdl.trim();
  if (!trimmed) return null;
  const stmtInfo = inspectSingleSqliteStatement(trimmed);
  if (!stmtInfo.valid) return null;

  const createKw = readSqliteKeyword(trimmed, 0);
  if (!createKw || createKw.word !== 'CREATE') return null;

  // Reject TEMP / TEMPORARY / VIRTUAL tables; keep them manual rather than rewriting or weakening.
  const tableKw = readSqliteKeyword(trimmed, createKw.end);
  if (!tableKw || tableKw.word !== 'TABLE') return null;

  let cursor = tableKw.end;
  const maybeIf = readSqliteKeyword(trimmed, cursor);
  if (maybeIf?.word === 'IF') {
    const notKw = readSqliteKeyword(trimmed, maybeIf.end);
    const existsKw = notKw?.word === 'NOT' ? readSqliteKeyword(trimmed, notKw.end) : null;
    if (!existsKw || existsKw.word !== 'EXISTS') return null;
    cursor = existsKw.end;
  }

  const firstIdent = readSqliteIdentifier(trimmed, cursor);
  if (!firstIdent) return null;

  const afterFirst = skipSqliteWsAndComments(trimmed, firstIdent.end);
  if (afterFirst === null) return null;

  const nameStart = firstIdent.start;
  let nameEnd = firstIdent.end;
  let hasSchemaPrefix = false;
  let parsedTableName = firstIdent.name;

  if (trimmed[afterFirst] === '.') {
    hasSchemaPrefix = true;
    const secondIdent = readSqliteIdentifier(trimmed, afterFirst + 1);
    if (!secondIdent) return null;
    nameEnd = secondIdent.end;
    parsedTableName = secondIdent.name;
  }

  if (parsedTableName.toLowerCase() !== expectedTableName.toLowerCase()) {
    return null;
  }

  const afterName = skipSqliteWsAndComments(trimmed, nameEnd);
  if (afterName === null || trimmed[afterName] !== '(') {
    return null;
  }

  const normalizedTargetSchema = targetSchema.trim();
  const isMainTarget = !normalizedTargetSchema || normalizedTargetSchema.toLowerCase() === 'main';
  let result: string;
  if (isMainTarget) {
    result = hasSchemaPrefix
      ? `${trimmed.slice(0, nameStart)}${quoteIdent(expectedTableName, 'sqlite')}${trimmed.slice(nameEnd)}`
      : trimmed;
  } else {
    const qualified = `${quoteIdent(normalizedTargetSchema, 'sqlite')}.${quoteIdent(expectedTableName, 'sqlite')}`;
    result = `${trimmed.slice(0, nameStart)}${qualified}${trimmed.slice(nameEnd)}`;
  }

  if (stmtInfo.hasSemicolon) return result;
  return stmtInfo.endsInLineComment ? `${result}\n;` : `${result};`;
}

function tryBuildCreateTableDdl(
  dialect: SqlDialect,
  db: string,
  schema: string,
  spec: CreateTableSpec,
): { sql: string[]; requiresManualRebuild?: boolean; manualNote?: string } {
  try {
    return { sql: [buildCreateTableDdl(dialect, db, schema, spec)] };
  } catch (err) {
    return {
      sql: [],
      requiresManualRebuild: true,
      manualNote: err instanceof Error ? err.message : String(err),
    };
  }
}

function tryBuildAlterTableDdl(
  dialect: SqlDialect,
  db: string,
  schema: string,
  table: string,
  diff: TableStructureDiff,
): { sql: string[]; requiresManualRebuild?: boolean; manualNote?: string } {
  try {
    return { sql: buildAlterTableDdl(dialect, db, schema, table, diff) };
  } catch (err) {
    return {
      sql: [],
      requiresManualRebuild: true,
      manualNote: err instanceof Error ? err.message : String(err),
    };
  }
}

export function diffSchemas(
  leftSchema: SchemaSnapshot,
  rightSchema: SchemaSnapshot,
): SchemaDiffResult {
  // Generates a migration from leftSchema (current/target state) toward rightSchema (desired/source state).
  // All emitted SQL must be qualified with the target (leftSchema) namespace, never rightSchema.
  const dialect = leftSchema.dialect ?? rightSchema.dialect;
  const targetDb = leftSchema.database;
  const targetSchema = leftSchema.schema;
  const leftEngine = resolveSnapshotEngine(leftSchema);
  const rightEngine = resolveSnapshotEngine(rightSchema);
  const targetEngine = leftEngine ?? rightEngine;
  const sameNamespace =
    (leftSchema.database || '') === (rightSchema.database || '') &&
    (leftSchema.schema || '') === (rightSchema.schema || '');
  const remapForeignKeyReferencedSchema = (
    fk: ForeignKeyStructure,
    sourceTableSchema: string,
    sourceTableDatabase?: string,
  ): string | undefined => {
    const dbIsSchema = dialect === 'mysql' || dialect === 'clickhouse' || dialect === 'tdengine';
    const effectiveSourceSchema = dbIsSchema
      ? (sourceTableDatabase || sourceTableSchema || rightSchema.database || rightSchema.schema)
      : (sourceTableSchema || rightSchema.schema);
    const effectiveTargetSchema = dbIsSchema
      ? (targetDb || targetSchema || leftSchema.database || leftSchema.schema)
      : (targetSchema || leftSchema.schema);
    if (!sameNamespace && effectiveTargetSchema && fk.referencedSchema === effectiveSourceSchema) {
      return effectiveTargetSchema;
    }
    return fk.referencedSchema;
  };
  const leftMap = new Map(leftSchema.tables.map((t) => [t.table, t]));
  const rightMap = new Map(rightSchema.tables.map((t) => [t.table, t]));

  const addedTables: string[] = [];
  const droppedTables: string[] = [];
  const modifiedTables: SchemaTableDiff[] = [];
  const items: SchemaDiffItem[] = [];
  const migrationStatements: string[] = [];

  // Tables in right but not in left -> CREATE TABLE (qualified with target namespace)
  for (const [name, rightTable] of rightMap) {
    if (!leftMap.has(name)) {
      addedTables.push(name);
      const pkCols = rightTable.columns
        .filter((c) => c.isPrimaryKey)
        .sort((a, b) => (a.primaryKeyOrdinal ?? 0) - (b.primaryKeyOrdinal ?? 0))
        .map((c) => c.name);
      const rawCreateDdl = rightTable.createDdl?.trim() ?? '';
      const hasGeneratedColumns = Boolean(
        rightTable.hasGeneratedColumns ||
        rightTable.columns.some((c) => isGeneratedColumnExtra(c.extra)),
      );
      let built: { sql: string[]; requiresManualRebuild?: boolean; manualNote?: string };
      if (dialect === 'sqlite' && rawCreateDdl.length > 0) {
        const qualifiedDdl = tryQualifySqliteCreateTableDdl(rawCreateDdl, targetSchema, rightTable.table);
        built = qualifiedDdl
          ? { sql: [qualifiedDdl] }
          : {
              sql: [],
              requiresManualRebuild: true,
              manualNote: `Original SQLite CREATE TABLE DDL for ${rightTable.table} could not be safely qualified for target schema "${targetSchema || 'main'}"; migrate manually to preserve table semantics.`,
            };
      } else if (sameNamespace && rawCreateDdl.length > 0) {
        built = {
          sql: [rawCreateDdl.endsWith(';') ? rawCreateDdl : `${rawCreateDdl};`],
        };
      } else if (hasGeneratedColumns) {
        built = {
          sql: [],
          requiresManualRebuild: true,
          manualNote: `Table ${rightTable.table} has generated columns that cannot be safely reproduced across schemas/databases from partial metadata; migrate manually with its original CREATE TABLE DDL.`,
        };
      } else {
        built = tryBuildCreateTableDdl(dialect, targetDb, targetSchema, {
          name: rightTable.table,
          ...(pkCols.length > 0 ? { primaryKey: pkCols } : {}),
          columns: rightTable.columns.map((c) => ({
            name: c.name,
            dataType: c.dataType,
            nullable: c.nullable,
            defaultValue: c.defaultValue,
            isPrimaryKey: c.isPrimaryKey,
            isAutoIncrement: c.isAutoIncrement,
            comment: c.comment ?? undefined,
          })),
          foreignKeys: rightTable.foreignKeys.map((fk) => ({
            name: fk.name,
            columns: fk.columns,
            referencedSchema: remapForeignKeyReferencedSchema(fk, rightTable.schema, rightTable.database),
            referencedTable: fk.referencedTable,
            referencedColumns: fk.referencedColumns,
            onDelete: fk.onDelete,
            onUpdate: fk.onUpdate,
          })),
          checkConstraints: (rightTable.checkConstraints ?? []).map((chk) => ({
            name: chk.name,
            expression: chk.expression,
          })),
        });
      }
      migrationStatements.push(...built.sql);
      items.push({
        id: `table:add:${name}`,
        kind: 'table',
        action: 'add',
        table: name,
        name,
        summary: built.requiresManualRebuild
          ? `Create table ${name} (${rightTable.columns.length} columns) (requires manual rebuild)`
          : `Create table ${name} (${rightTable.columns.length} columns)`,
        sql: built.sql,
        ...(built.requiresManualRebuild
          ? { requiresManualRebuild: true, manualNote: built.manualNote }
          : {}),
      });
    }
  }

  // Tables in left but not in right -> DROP TABLE (qualified with target namespace)
  for (const [name, leftTable] of leftMap) {
    if (!rightMap.has(name)) {
      droppedTables.push(name);
      const stmt = buildDropObjectSql(
        dialect,
        targetDb || leftTable.database,
        targetSchema || leftTable.schema,
        name,
        'table',
        false,
      );
      migrationStatements.push(stmt);
      items.push({
        id: `table:drop:${name}`,
        kind: 'table',
        action: 'drop',
        table: name,
        name,
        summary: `Drop table ${name}`,
        sql: [stmt],
      });
    }
  }

  // Tables in both -> compare columns, indexes, and foreign keys
  for (const [name, rightTable] of rightMap) {
    const leftTable = leftMap.get(name);
    if (!leftTable) continue;

    const leftCols = new Map(leftTable.columns.map((c) => [c.name, c]));
    const rightCols = new Map(rightTable.columns.map((c) => [c.name, c]));

    const addedColumns = rightTable.columns.filter((c) => !leftCols.has(c.name));
    const droppedColumns = leftTable.columns.filter((c) => !rightCols.has(c.name));
    const modifiedColumns: SchemaTableDiff['modifiedColumns'] = [];

    for (const rc of rightTable.columns) {
      const lc = leftCols.get(rc.name);
      if (!lc) continue;
      if (
        lc.dataType.toLowerCase() !== rc.dataType.toLowerCase() ||
        lc.nullable !== rc.nullable ||
        (lc.defaultValue ?? '') !== (rc.defaultValue ?? '')
      ) {
        modifiedColumns.push({ name: rc.name, before: lc, after: rc });
      }
    }

    const leftIdx = new Map(leftTable.indexes.filter((i) => !i.primary).map((i) => [i.name, i]));
    const rightIdx = new Map(rightTable.indexes.filter((i) => !i.primary).map((i) => [i.name, i]));

    const addedIndexes = rightTable.indexes.filter((i) => !i.primary && !leftIdx.has(i.name));
    const droppedIndexes = leftTable.indexes.filter((i) => !i.primary && !rightIdx.has(i.name));

    const leftFkBySig = new Map(leftTable.foreignKeys.map((fk) => [fkSignature(fk), fk]));
    const rightFkBySig = new Map(rightTable.foreignKeys.map((fk) => [fkSignature(fk), fk]));

    const addedForeignKeys = rightTable.foreignKeys.filter((fk) => !leftFkBySig.has(fkSignature(fk)));
    const droppedForeignKeys = leftTable.foreignKeys.filter((fk) => !rightFkBySig.has(fkSignature(fk)));

    const leftChkList = leftTable.checkConstraints ?? [];
    const rightChkList = rightTable.checkConstraints ?? [];
    const checkPairKey = (c: CheckConstraintStructure) => `${c.name}\0${normalizeCheckExpression(c.expression)}`;
    const rightExactCounts = new Map<string, number>();
    for (const c of rightChkList) {
      const k = checkPairKey(c);
      rightExactCounts.set(k, (rightExactCounts.get(k) ?? 0) + 1);
    }
    const unmatchedLeftChecks: CheckConstraintStructure[] = [];
    for (const c of leftChkList) {
      const k = checkPairKey(c);
      const count = rightExactCounts.get(k) ?? 0;
      if (count > 0) rightExactCounts.set(k, count - 1);
      else unmatchedLeftChecks.push(c);
    }
    const leftExactCounts = new Map<string, number>();
    for (const c of leftChkList) {
      const k = checkPairKey(c);
      leftExactCounts.set(k, (leftExactCounts.get(k) ?? 0) + 1);
    }
    const unmatchedRightChecks: CheckConstraintStructure[] = [];
    for (const c of rightChkList) {
      const k = checkPairKey(c);
      const count = leftExactCounts.get(k) ?? 0;
      if (count > 0) leftExactCounts.set(k, count - 1);
      else unmatchedRightChecks.push(c);
    }
    const unmatchedLeftByName = new Map<string, CheckConstraintStructure[]>();
    for (const c of unmatchedLeftChecks) {
      const list = unmatchedLeftByName.get(c.name) ?? [];
      list.push(c);
      unmatchedLeftByName.set(c.name, list);
    }
    const unmatchedRightByName = new Map<string, CheckConstraintStructure[]>();
    for (const c of unmatchedRightChecks) {
      const list = unmatchedRightByName.get(c.name) ?? [];
      list.push(c);
      unmatchedRightByName.set(c.name, list);
    }
    const modifiedCheckNames = new Set<string>();
    const modifiedCheckConstraints: Array<{
      before: CheckConstraintStructure;
      after: CheckConstraintStructure;
    }> = [];
    for (const [chkName, leftEntries] of unmatchedLeftByName) {
      const rightEntries = unmatchedRightByName.get(chkName);
      if (leftEntries.length === 1 && rightEntries?.length === 1) {
        modifiedCheckNames.add(chkName);
        modifiedCheckConstraints.push({ before: leftEntries[0], after: rightEntries[0] });
      }
    }
    const purelyDroppedCheckConstraints = unmatchedLeftChecks.filter((c) => !modifiedCheckNames.has(c.name));
    const purelyAddedCheckConstraints = unmatchedRightChecks.filter((c) => !modifiedCheckNames.has(c.name));
    const addedCheckConstraints = unmatchedRightChecks;
    const droppedCheckConstraints = unmatchedLeftChecks;

    if (
      addedColumns.length > 0 ||
      droppedColumns.length > 0 ||
      modifiedColumns.length > 0 ||
      addedIndexes.length > 0 ||
      droppedIndexes.length > 0 ||
      addedForeignKeys.length > 0 ||
      droppedForeignKeys.length > 0 ||
      addedCheckConstraints.length > 0 ||
      droppedCheckConstraints.length > 0
    ) {
      modifiedTables.push({
        table: name,
        status: 'modified',
        addedColumns,
        droppedColumns,
        modifiedColumns,
        addedIndexes,
        droppedIndexes,
        addedForeignKeys,
        droppedForeignKeys,
        addedCheckConstraints,
        droppedCheckConstraints,
      });

      const pushAlterDiffItem = (
        base: Omit<SchemaDiffItem, 'sql' | 'requiresManualRebuild' | 'manualNote'>,
        diffSpec: TableStructureDiff,
      ) => {
        const built = tryBuildAlterTableDdl(
          dialect,
          targetDb || leftTable.database,
          targetSchema || leftTable.schema,
          name,
          diffSpec,
        );
        migrationStatements.push(...built.sql);
        items.push({
          ...base,
          summary: built.requiresManualRebuild ? `${base.summary} (requires manual rebuild)` : base.summary,
          sql: built.sql,
          ...(built.requiresManualRebuild
            ? { requiresManualRebuild: true, manualNote: built.manualNote }
            : {}),
        });
      };

      for (const c of addedColumns) {
        if (isGeneratedColumnExtra(c.extra)) {
          items.push({
            id: `col:add:${name}.${c.name}`,
            kind: 'column',
            action: 'add',
            table: name,
            name: c.name,
            summary: `Add column ${c.name} ${c.dataType} (requires manual rebuild)`,
            sql: [],
            requiresManualRebuild: true,
            manualNote: `Column ${c.name} is a generated column (${c.extra}); migrate manually to preserve its generation expression.`,
          });
          continue;
        }
        pushAlterDiffItem(
          {
            id: `col:add:${name}.${c.name}`,
            kind: 'column',
            action: 'add',
            table: name,
            name: c.name,
            summary: `Add column ${c.name} ${c.dataType}`,
          },
          { addColumns: [{ name: c.name, dataType: c.dataType, nullable: c.nullable, defaultValue: c.defaultValue }] },
        );
      }

      for (const c of droppedColumns) {
        pushAlterDiffItem(
          {
            id: `col:drop:${name}.${c.name}`,
            kind: 'column',
            action: 'drop',
            table: name,
            name: c.name,
            summary: `Drop column ${c.name}`,
          },
          { dropColumns: [c.name] },
        );
      }

      for (const m of modifiedColumns) {
        if (isGeneratedColumnExtra(m.before.extra) || isGeneratedColumnExtra(m.after.extra)) {
          items.push({
            id: `col:modify:${name}.${m.name}`,
            kind: 'column',
            action: 'modify',
            table: name,
            name: m.name,
            summary: `Alter column ${m.name}: ${m.before.dataType} -> ${m.after.dataType} (requires manual rebuild)`,
            sql: [],
            requiresManualRebuild: true,
            manualNote: `Column ${m.name} involves a generated column; migrate manually to preserve its generation expression.`,
          });
          continue;
        }
        pushAlterDiffItem(
          {
            id: `col:modify:${name}.${m.name}`,
            kind: 'column',
            action: 'modify',
            table: name,
            name: m.name,
            summary: `Alter column ${m.name}: ${m.before.dataType} -> ${m.after.dataType}`,
          },
          {
            alterColumns: [{
              name: m.name,
              dataType: m.after.dataType,
              nullable: m.after.nullable,
              defaultValue: m.after.defaultValue,
            }],
          },
        );
      }

      for (const idx of droppedIndexes) {
        pushAlterDiffItem(
          {
            id: `idx:drop:${name}.${idx.name}`,
            kind: 'index',
            action: 'drop',
            table: name,
            name: idx.name,
            summary: `Drop index ${idx.name}`,
          },
          { dropIndexes: [idx.name] },
        );
      }

      for (const idx of addedIndexes) {
        pushAlterDiffItem(
          {
            id: `idx:add:${name}.${idx.name}`,
            kind: 'index',
            action: 'add',
            table: name,
            name: idx.name,
            summary: `Create ${idx.unique ? 'unique ' : ''}index ${idx.name} (${idx.columns.join(', ')})`,
          },
          { addIndexes: [{ name: idx.name, columns: idx.columns, unique: idx.unique }] },
        );
      }

      for (const fk of droppedForeignKeys) {
        pushAlterDiffItem(
          {
            id: `fk:drop:${name}.${fk.name}`,
            kind: 'foreign_key',
            action: 'drop',
            table: name,
            name: fk.name,
            summary: `Drop FK ${fk.name} (${fkSignature(fk)})`,
          },
          { dropForeignKeys: [fk.name] },
        );
      }

      for (const fk of addedForeignKeys) {
        pushAlterDiffItem(
          {
            id: `fk:add:${name}.${fk.name}`,
            kind: 'foreign_key',
            action: 'add',
            table: name,
            name: fk.name,
            summary: `Add FK ${fk.name} (${fkSignature(fk)})`,
          },
          {
            addForeignKeys: [{
              name: fk.name,
              columns: fk.columns,
              referencedSchema: remapForeignKeyReferencedSchema(fk, rightTable.schema, rightTable.database),
              referencedTable: fk.referencedTable,
              referencedColumns: fk.referencedColumns,
              onDelete: fk.onDelete,
              onUpdate: fk.onUpdate,
            }],
          },
        );
      }

      for (let i = 0; i < purelyDroppedCheckConstraints.length; i++) {
        const chk = purelyDroppedCheckConstraints[i];
        const dup = (unmatchedLeftByName.get(chk.name)?.length ?? 0) > 1;
        pushAlterDiffItem(
          {
            id: dup ? `chk:drop:${name}.${chk.name}#${i}` : `chk:drop:${name}.${chk.name}`,
            kind: 'check_constraint',
            action: 'drop',
            table: name,
            name: chk.name,
            summary: `Drop CHECK ${chk.name}`,
          },
          { dropCheckConstraints: [chk.name] },
        );
      }

      for (const mod of modifiedCheckConstraints) {
        pushAlterDiffItem(
          {
            id: `chk:modify:${name}.${mod.after.name}`,
            kind: 'check_constraint',
            action: 'modify',
            table: name,
            name: mod.after.name,
            summary: `Replace CHECK ${mod.after.name} (${mod.before.expression} -> ${mod.after.expression})`,
          },
          {
            dropCheckConstraints: [mod.before.name],
            addCheckConstraints: [{ name: mod.after.name, expression: mod.after.expression }],
          },
        );
      }

      for (let i = 0; i < purelyAddedCheckConstraints.length; i++) {
        const chk = purelyAddedCheckConstraints[i];
        const dup = (unmatchedRightByName.get(chk.name)?.length ?? 0) > 1;
        pushAlterDiffItem(
          {
            id: dup ? `chk:add:${name}.${chk.name}#${i}` : `chk:add:${name}.${chk.name}`,
            kind: 'check_constraint',
            action: 'add',
            table: name,
            name: chk.name,
            summary: `Add CHECK ${chk.name} (${chk.expression})`,
          },
          { addCheckConstraints: [{ name: chk.name, expression: chk.expression }] },
        );
      }
    }
  }

  // Diff Views & Materialized Views
  const normDef = (s?: string) => (s ?? '').replace(/\s+/g, ' ').trim();
  const unavailableSet = new Set<SchemaMetadataKind>([
    ...(leftSchema.unavailableMetadata ?? []),
    ...(rightSchema.unavailableMetadata ?? []),
  ]);
  const skippedMetadata: SchemaMetadataKind[] = [];
  if (unavailableSet.has('views')) {
    skippedMetadata.push('views');
  } else {
  const leftViews = new Map((leftSchema.views ?? []).map((v) => [v.name, v]));
  const rightViews = new Map((rightSchema.views ?? []).map((v) => [v.name, v]));
  for (const [vName, rv] of rightViews) {
    const lv = leftViews.get(vName);
    const kind = rv.isMaterialized ? 'materialized_view' : 'view';
    const label = rv.isMaterialized ? 'materialized view' : 'view';
    const isReadOnlyBody = isReadOnlyBodyOnlyView(rv, rightSchema);
    const qView = qualifiedTableName(targetDb, targetSchema, vName, dialect);
    const rawDef = rv.definition?.trim() ?? '';
    const cleanedDef = stripLeadingSqlComments(rawDef);
    const hasUsableDef = isUsableViewSqlBody(rawDef);
    const isRawCreateDdl = Boolean(cleanedDef) && /^CREATE\s+/i.test(cleanedDef);
    const isCrossNamespaceView = !sameNamespace;
    const requiresManualView = isReadOnlyBody || isCrossNamespaceView || !hasUsableDef;
    const viewManualNote = !rawDef || !cleanedDef
      ? `Definition unavailable for ${label} ${vName}; migrate manually.`
      : !hasUsableDef
        ? `View ${vName} only provides a non-executable summary ("${rawDef.slice(0, 80)}"); migrate manually with complete DDL.`
        : isReadOnlyBody
          ? 'Body-only view definition is read-only; migrate manually to preserve view properties, context, and privileges.'
          : isRawCreateDdl
            ? 'View DDL comes from a different database/schema namespace; review and qualify for the target schema manually.'
            : 'View body comes from a different database/schema namespace and may reference source-schema tables; review and qualify dependencies manually.';
    const createStmt = hasUsableDef
      ? isRawCreateDdl
        ? (rawDef.endsWith(';') ? rawDef : `${rawDef};`)
        : rv.isMaterialized
          ? `CREATE MATERIALIZED VIEW ${qView} AS\n${rawDef.replace(/;+\s*$/, '')};`
          : `CREATE OR REPLACE VIEW ${qView} AS\n${rawDef.replace(/;+\s*$/, '')};`
      : '';
    if (!lv) {
      if (requiresManualView) {
        items.push({
          id: `${kind}:add:${vName}`,
          kind,
          action: 'add',
          table: vName,
          name: vName,
          summary: `Create ${label} ${vName} (manual migration required)`,
          sql: [],
          requiresManualRebuild: true,
          manualNote: viewManualNote,
        });
      } else {
        migrationStatements.push(createStmt);
        items.push({ id: `${kind}:add:${vName}`, kind, action: 'add', table: vName, name: vName, summary: `Create ${label} ${vName}`, sql: [createStmt] });
      }
    } else if (normDef(lv.definition) !== normDef(rv.definition)) {
      if (requiresManualView) {
        items.push({
          id: `${kind}:modify:${vName}`,
          kind,
          action: 'modify',
          table: vName,
          name: vName,
          summary: `Update ${label} ${vName} (manual migration required)`,
          sql: [],
          requiresManualRebuild: true,
          manualNote: viewManualNote,
        });
      } else {
        const stmts = rv.isMaterialized
          ? [
              buildEngineDropObjectSql({
                dialect,
                engine: targetEngine,
                db: targetDb || lv.database,
                schema: targetSchema || lv.schema,
                name: vName,
                kind: 'materialized_view',
                cascade: false,
              }),
              createStmt,
            ]
          : [createStmt];
        migrationStatements.push(...stmts);
        items.push({ id: `${kind}:modify:${vName}`, kind, action: 'modify', table: vName, name: vName, summary: `Update ${label} ${vName}`, sql: stmts });
      }
    }
  }
  for (const [vName, lv] of leftViews) {
    if (!rightViews.has(vName)) {
      const kind = lv.isMaterialized ? 'materialized_view' : 'view';
      const stmt = buildEngineDropObjectSql({
        dialect,
        engine: targetEngine,
        db: targetDb || lv.database,
        schema: targetSchema || lv.schema,
        name: vName,
        kind,
        cascade: false,
      });
      migrationStatements.push(stmt);
      items.push({ id: `${kind}:drop:${vName}`, kind, action: 'drop', table: vName, name: vName, summary: `Drop ${lv.isMaterialized ? 'materialized view' : 'view'} ${vName}`, sql: [stmt] });
    }
  }
  }

  // Diff Routines (Functions & Procedures)
  const routineKeyEngine = targetEngine;
  if (unavailableSet.has('routines')) {
    skippedMetadata.push('routines');
  } else {
  const leftRoutines = new Map(
    (leftSchema.routines ?? []).map((r) => [routineIdentityKey(r, dialect, routineKeyEngine), r]),
  );
  const rightRoutines = new Map(
    (rightSchema.routines ?? []).map((r) => [routineIdentityKey(r, dialect, routineKeyEngine), r]),
  );
  for (const [key, rr] of rightRoutines) {
    const lr = leftRoutines.get(key);
    const display = routineDisplayName(rr, dialect, routineKeyEngine);
    const rawDef = rr.definition?.trim() ?? '';
    const hasCompleteDdl = isCompleteRoutineCreateDdl(rawDef);
    const canEmitRoutineDdl = hasCompleteDdl && sameNamespace;
    const stmt = canEmitRoutineDdl
      ? (rawDef.endsWith(';') ? rawDef : `${rawDef};`)
      : '';
    const manualNote = !rawDef
      ? `Definition unavailable for ${rr.kind} ${display}.`
      : !hasCompleteDdl
        ? `Body-only or incomplete routine definition for ${rr.kind} ${display}; migrate manually with a complete CREATE ${rr.kind.toUpperCase()} statement.`
        : `Routine DDL for ${rr.kind} ${display} comes from a different database/schema namespace; review and qualify for the target schema manually.`;
    const routineModified =
      lr !== undefined &&
      (normDef(lr.definition) !== normDef(rr.definition) ||
        (lr.arguments !== undefined &&
          rr.arguments !== undefined &&
          normalizeRoutineSignature(lr, dialect, routineKeyEngine) !== normalizeRoutineSignature(rr, dialect, routineKeyEngine)) ||
        (lr.returnType !== undefined &&
          rr.returnType !== undefined &&
          lr.returnType.trim().toLowerCase() !== rr.returnType.trim().toLowerCase()));
    if (!lr) {
      if (canEmitRoutineDdl) {
        migrationStatements.push(stmt);
        items.push({ id: `routine:add:${key}`, kind: 'routine', action: 'add', table: rr.name, name: display, summary: `Create ${rr.kind} ${display}`, sql: [stmt] });
      } else {
        items.push({
          id: `routine:add:${key}`,
          kind: 'routine',
          action: 'add',
          table: rr.name,
          name: display,
          summary: `Create ${rr.kind} ${display} (manual migration required)`,
          sql: [],
          requiresManualRebuild: true,
          manualNote,
        });
      }
    } else if (routineModified) {
      if (canEmitRoutineDdl) {
        migrationStatements.push(stmt);
        items.push({ id: `routine:modify:${key}`, kind: 'routine', action: 'modify', table: rr.name, name: display, summary: `Update ${rr.kind} ${display}`, sql: [stmt] });
      } else {
        items.push({
          id: `routine:modify:${key}`,
          kind: 'routine',
          action: 'modify',
          table: rr.name,
          name: display,
          summary: `Update ${rr.kind} ${display} (manual migration required)`,
          sql: [],
          requiresManualRebuild: true,
          manualNote,
        });
      }
    }
  }
  for (const [key, lr] of leftRoutines) {
    if (!rightRoutines.has(key)) {
      const display = routineDisplayName(lr, dialect, routineKeyEngine);
      const dropKind: DropObjectKind = resolveRoutineDropKind(targetEngine, lr);
      const dropDialect: SqlDialect =
        targetEngine === 'snowflake' || targetEngine === 'trino' || targetEngine === 'prestosql'
          ? 'trino'
          : dialect;
      try {
        const stmt = buildEngineDropObjectSql({
          dialect: dropDialect,
          engine: targetEngine,
          db: targetDb || lr.database,
          schema: targetSchema || lr.schema,
          name: lr.name,
          kind: dropKind,
          cascade: false,
          routineSignature: lr.arguments,
        });
        migrationStatements.push(stmt);
        items.push({ id: `routine:drop:${key}`, kind: 'routine', action: 'drop', table: lr.name, name: display, summary: `Drop ${lr.kind} ${display}`, sql: [stmt] });
      } catch (err) {
        items.push({
          id: `routine:drop:${key}`,
          kind: 'routine',
          action: 'drop',
          table: lr.name,
          name: display,
          summary: `Drop ${lr.kind} ${display} (manual migration required)`,
          sql: [],
          requiresManualRebuild: true,
          manualNote: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  }

  // Diff Triggers
  if (unavailableSet.has('triggers')) {
    skippedMetadata.push('triggers');
  } else {
  const leftTriggers = new Map((leftSchema.triggers ?? []).map((t) => [`${t.tableName}.${t.name}`, t]));
  const rightTriggers = new Map((rightSchema.triggers ?? []).map((t) => [`${t.tableName}.${t.name}`, t]));
  for (const [key, rt] of rightTriggers) {
    const lt = leftTriggers.get(key);
    const rawDef = rt.definition?.trim() ?? '';
    const stmt = rawDef
      ? (rawDef.endsWith(';') ? rawDef : `${rawDef};`)
      : `-- Definition unavailable for trigger ${rt.name}`;
    if (!lt) {
      if (!sameNamespace) {
        items.push({
          id: `trigger:add:${key}`,
          kind: 'trigger',
          action: 'add',
          table: rt.tableName,
          name: rt.name,
          summary: `Create trigger ${rt.name} on ${rt.tableName} (manual migration required)`,
          sql: [],
          requiresManualRebuild: true,
          manualNote: 'Trigger DDL comes from a different database/schema namespace; review and qualify for the target schema manually.',
        });
      } else {
        migrationStatements.push(stmt);
        items.push({ id: `trigger:add:${key}`, kind: 'trigger', action: 'add', table: rt.tableName, name: rt.name, summary: `Create trigger ${rt.name} on ${rt.tableName}`, sql: [stmt] });
      }
    } else if (normDef(lt.definition) !== normDef(rt.definition)) {
      if (!sameNamespace) {
        items.push({
          id: `trigger:modify:${key}`,
          kind: 'trigger',
          action: 'modify',
          table: rt.tableName,
          name: rt.name,
          summary: `Update trigger ${rt.name} on ${rt.tableName} (manual migration required)`,
          sql: [],
          requiresManualRebuild: true,
          manualNote: 'Trigger DDL comes from a different database/schema namespace; review and qualify for the target schema manually.',
        });
      } else {
        const trigSchema = dialect === 'cql'
          ? (targetSchema || lt.schema || targetDb || lt.database)
          : (targetSchema || lt.schema);
        const dropStmt = buildDropObjectSql(
          dialect,
          targetDb || lt.database,
          trigSchema,
          lt.name,
          'trigger',
          false,
          lt.tableName,
        );
        migrationStatements.push(dropStmt, stmt);
        items.push({ id: `trigger:modify:${key}`, kind: 'trigger', action: 'modify', table: rt.tableName, name: rt.name, summary: `Update trigger ${rt.name} on ${rt.tableName}`, sql: [dropStmt, stmt] });
      }
    }
  }
  for (const [key, lt] of leftTriggers) {
    if (!rightTriggers.has(key)) {
      const trigSchema = dialect === 'cql'
        ? (targetSchema || lt.schema || targetDb || lt.database)
        : (targetSchema || lt.schema);
      const stmt = buildDropObjectSql(
        dialect,
        targetDb || lt.database,
        trigSchema,
        lt.name,
        'trigger',
        false,
        lt.tableName,
      );
      migrationStatements.push(stmt);
      items.push({ id: `trigger:drop:${key}`, kind: 'trigger', action: 'drop', table: lt.tableName, name: lt.name, summary: `Drop trigger ${lt.name}`, sql: [stmt] });
    }
  }
  }

  // Diff Sequences
  if (unavailableSet.has('sequences')) {
    skippedMetadata.push('sequences');
  } else {
  const leftSeqs = new Map((leftSchema.sequences ?? []).map((s) => [s.name, s]));
  const rightSeqs = new Map((rightSchema.sequences ?? []).map((s) => [s.name, s]));
  for (const [sName, rs] of rightSeqs) {
    const ls = leftSeqs.get(sName);
    const qSeq = qualifiedTableName(targetDb, targetSchema, sName, dialect);
    const createStmt = sameNamespace && rs.definition?.trim()
      ? (rs.definition.trim().endsWith(';') ? rs.definition.trim() : `${rs.definition.trim()};`)
      : `CREATE SEQUENCE ${qSeq}${rs.increment ? ` INCREMENT BY ${rs.increment}` : ''}${rs.startValue ? ` START WITH ${rs.startValue}` : ''};`;
    if (!ls) {
      migrationStatements.push(createStmt);
      items.push({ id: `sequence:add:${sName}`, kind: 'sequence', action: 'add', table: sName, name: sName, summary: `Create sequence ${sName}`, sql: [createStmt] });
    } else if (ls.increment !== rs.increment || ls.maxValue !== rs.maxValue || ls.minValue !== rs.minValue || ls.cycle !== rs.cycle) {
      const alterStmt = `ALTER SEQUENCE ${qSeq}${rs.increment ? ` INCREMENT BY ${rs.increment}` : ''}${rs.cycle ? ' CYCLE' : ' NO CYCLE'};`;
      migrationStatements.push(alterStmt);
      items.push({ id: `sequence:modify:${sName}`, kind: 'sequence', action: 'modify', table: sName, name: sName, summary: `Alter sequence ${sName}`, sql: [alterStmt] });
    }
  }
  for (const [sName] of leftSeqs) {
    if (!rightSeqs.has(sName)) {
      const stmt = buildDropObjectSql(dialect, targetDb, targetSchema, sName, 'sequence', false);
      migrationStatements.push(stmt);
      items.push({ id: `sequence:drop:${sName}`, kind: 'sequence', action: 'drop', table: sName, name: sName, summary: `Drop sequence ${sName}`, sql: [stmt] });
    }
  }
  }

  return {
    dialect,
    addedTables,
    droppedTables,
    modifiedTables,
    items,
    migrationStatements,
    migrationSql: joinSqlScriptStatements(migrationStatements, dialect, '\n'),
    ...(skippedMetadata.length > 0 ? { skippedMetadata } : {}),
  };
}

export interface TableDumpData {
  structure: TableStructure;
  columns: string[];
  rows: CellValue[][];
  truncated?: boolean;
  rowLimit?: number;
  totalRows?: number;
  truncationNote?: string;
}

export function generateSqlDump(
  dialect: SqlDialect,
  database: string,
  schema: string,
  tables: TableDumpData[],
  includeData = true,
): string {
  const truncatedTables = includeData ? tables.filter((item) => item.truncated) : [];
  const lines: string[] = [
    `-- Netcatty Database SQL Dump`,
    `-- Dialect: ${dialect}`,
    `-- Database: ${database}${schema ? ` / Schema: ${schema}` : ''}`,
    `-- Generated: ${new Date().toISOString()}`,
  ];
  if (truncatedTables.length > 0) {
    const summaryList = truncatedTables
      .map((item) => {
        const limitPart = item.rowLimit ? `limit ${item.rowLimit}` : 'row cap reached';
        const totalPart =
          item.totalRows !== undefined && item.totalRows > item.rows.length
            ? ` of ~${item.totalRows} total`
            : '';
        return `${item.structure.table} (${item.rows.length}${totalPart} rows exported; ${item.truncationNote || limitPart})`;
      })
      .join(', ');
    lines.push(
      `-- WARNING: SQL dump data is TRUNCATED (incomplete) for ${truncatedTables.length} table(s): ${summaryList}.`,
      `-- WARNING: Additional rows were omitted; do not treat this dump as a complete backup.`,
    );
  }
  lines.push('');

  for (const item of tables) {
    const { structure, columns, rows } = item;
    lines.push(`-- Table: ${structure.table}`);
    if (structure.createDdl && structure.createDdl.trim()) {
      const ddl = structure.createDdl.trim();
      lines.push(ddl.endsWith(';') ? ddl : `${ddl};`);
    } else {
      lines.push(
        buildCreateTableDdl(dialect, structure.database, structure.schema, {
          name: structure.table,
          columns: structure.columns.map((c) => ({
            name: c.name,
            dataType: c.dataType,
            nullable: c.nullable,
            defaultValue: c.defaultValue,
            isPrimaryKey: c.isPrimaryKey,
            isAutoIncrement: c.isAutoIncrement,
          })),
        }),
      );
    }
    lines.push('');

    if (includeData && rows.length > 0) {
      const qTable = qualifiedTableName(structure.database, structure.schema, structure.table, dialect);
      const qCols = columns.map((c) => quoteIdent(c, dialect)).join(', ');
      for (const row of rows) {
        const vals = row.map((v) => quoteSqlLiteral(v, dialect)).join(', ');
        lines.push(`INSERT INTO ${qTable} (${qCols}) VALUES (${vals});`);
      }
      if (item.truncated) {
        const reason = item.truncationNote
          ? item.truncationNote
          : item.rowLimit
            ? `row cap ${item.rowLimit} reached`
            : 'row limit reached';
        const totalHint =
          item.totalRows !== undefined && item.totalRows > rows.length
            ? ` (reported total ~${item.totalRows} rows)`
            : '';
        lines.push(
          `-- WARNING: Table ${structure.table} dump truncated at ${rows.length} row(s)${totalHint}: ${reason}; remaining rows were omitted.`,
        );
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}
