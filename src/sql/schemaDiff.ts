/**
 * Schema diff engine (with FK diffing & structured diff tree items) & SQL dump generator
 * across PostgreSQL, MySQL, SQLite, and ClickHouse.
 */

import type {
  CellValue,
  CreateTableSpec,
  DatabaseEngineId,
  DropObjectKind,
  ForeignKeyStructure,
  RoutineSummary,
  SchemaDiffItem,
  SchemaDiffResult,
  SchemaSnapshot,
  SchemaTableDiff,
  SqlDialect,
  TableStructure,
  TableStructureDiff,
  ViewSummary,
} from '../drivers/types';
import {
  buildAlterTableDdl,
  buildCreateTableDdl,
  buildDropObjectSql,
  qualifiedTableName,
  quoteIdent,
  quoteSqlLiteral,
} from '../drivers/sqlDialect';
import {
  buildEngineDropObjectSql,
  formatSnowflakeRoutineDropSignature,
  formatTrinoRoutineDropSignature,
} from './routineSql';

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

function normalizeRoutineSignature(routine: RoutineSummary, engine?: DatabaseEngineId): string {
  if (routine.arguments === undefined) return '';
  if (engine === 'snowflake') {
    const sfSig = formatSnowflakeRoutineDropSignature(routine.arguments);
    if (sfSig) return sfSig;
  } else if (engine === 'trino' || engine === 'prestosql') {
    const trinoSig = formatTrinoRoutineDropSignature(routine.arguments);
    if (trinoSig) return trinoSig;
  }
  const trimmed = routine.arguments.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '()';
  return trimmed.startsWith('(') && trimmed.endsWith(')') ? trimmed : `(${trimmed})`;
}

function routineIdentityKey(routine: RoutineSummary, engine?: DatabaseEngineId): string {
  const sig = normalizeRoutineSignature(routine, engine);
  return sig ? `${routine.kind}:${routine.name}${sig}` : `${routine.kind}:${routine.name}`;
}

function routineDisplayName(routine: RoutineSummary, engine?: DatabaseEngineId): string {
  const sig = normalizeRoutineSignature(routine, engine);
  return sig ? `${routine.name}${sig}` : routine.name;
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
  const dialect = rightSchema.dialect ?? leftSchema.dialect;
  const leftMap = new Map(leftSchema.tables.map((t) => [t.table, t]));
  const rightMap = new Map(rightSchema.tables.map((t) => [t.table, t]));

  const addedTables: string[] = [];
  const droppedTables: string[] = [];
  const modifiedTables: SchemaTableDiff[] = [];
  const items: SchemaDiffItem[] = [];
  const migrationStatements: string[] = [];

  // Tables in right but not in left -> CREATE TABLE
  for (const [name, rightTable] of rightMap) {
    if (!leftMap.has(name)) {
      addedTables.push(name);
      const built =
        rightTable.createDdl && rightTable.createDdl.trim().length > 0
          ? {
              sql: [
                rightTable.createDdl.trim().endsWith(';')
                  ? rightTable.createDdl.trim()
                  : `${rightTable.createDdl.trim()};`,
              ],
            }
          : tryBuildCreateTableDdl(dialect, rightTable.database, rightTable.schema, {
              name: rightTable.table,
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
                referencedSchema: fk.referencedSchema,
                referencedTable: fk.referencedTable,
                referencedColumns: fk.referencedColumns,
                onDelete: fk.onDelete,
                onUpdate: fk.onUpdate,
              })),
            });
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

  // Tables in left but not in right -> DROP TABLE
  for (const [name, leftTable] of leftMap) {
    if (!rightMap.has(name)) {
      droppedTables.push(name);
      const stmt = buildDropObjectSql(dialect, leftTable.database, leftTable.schema, name, 'table', false);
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

    const leftChk = new Map((leftTable.checkConstraints ?? []).map((c) => [c.name, c]));
    const rightChk = new Map((rightTable.checkConstraints ?? []).map((c) => [c.name, c]));
    const addedCheckConstraints = (rightTable.checkConstraints ?? []).filter((c) => !leftChk.has(c.name));
    const droppedCheckConstraints = (leftTable.checkConstraints ?? []).filter((c) => !rightChk.has(c.name));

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
        const built = tryBuildAlterTableDdl(dialect, rightTable.database, rightTable.schema, name, diffSpec);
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
              referencedSchema: fk.referencedSchema,
              referencedTable: fk.referencedTable,
              referencedColumns: fk.referencedColumns,
              onDelete: fk.onDelete,
              onUpdate: fk.onUpdate,
            }],
          },
        );
      }

      for (const chk of droppedCheckConstraints) {
        pushAlterDiffItem(
          {
            id: `chk:drop:${name}.${chk.name}`,
            kind: 'check_constraint',
            action: 'drop',
            table: name,
            name: chk.name,
            summary: `Drop CHECK ${chk.name}`,
          },
          { dropCheckConstraints: [chk.name] },
        );
      }

      for (const chk of addedCheckConstraints) {
        pushAlterDiffItem(
          {
            id: `chk:add:${name}.${chk.name}`,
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
  const leftViews = new Map((leftSchema.views ?? []).map((v) => [v.name, v]));
  const rightViews = new Map((rightSchema.views ?? []).map((v) => [v.name, v]));
  for (const [vName, rv] of rightViews) {
    const lv = leftViews.get(vName);
    const kind = rv.isMaterialized ? 'materialized_view' : 'view';
    const label = rv.isMaterialized ? 'materialized view' : 'view';
    const isReadOnlyBody = isReadOnlyBodyOnlyView(rv, rightSchema);
    const qView = qualifiedTableName(rightSchema.database, rightSchema.schema, vName, dialect);
    const rawDef = rv.definition?.trim() ?? '';
    const createStmt = rawDef
      ? /^CREATE\s+/i.test(stripLeadingSqlComments(rawDef))
        ? (rawDef.endsWith(';') ? rawDef : `${rawDef};`)
        : rv.isMaterialized
          ? `CREATE MATERIALIZED VIEW ${qView} AS\n${rawDef.replace(/;+\s*$/, '')};`
          : `CREATE OR REPLACE VIEW ${qView} AS\n${rawDef.replace(/;+\s*$/, '')};`
      : `-- Missing definition for ${kind} ${vName}`;
    if (!lv) {
      if (isReadOnlyBody) {
        items.push({
          id: `${kind}:add:${vName}`,
          kind,
          action: 'add',
          table: vName,
          name: vName,
          summary: `Create ${label} ${vName} (manual migration required)`,
          sql: [],
          requiresManualRebuild: true,
          manualNote: 'Body-only view definition is read-only; migrate manually to preserve view properties, context, and privileges.',
        });
      } else {
        migrationStatements.push(createStmt);
        items.push({ id: `${kind}:add:${vName}`, kind, action: 'add', table: vName, name: vName, summary: `Create ${label} ${vName}`, sql: [createStmt] });
      }
    } else if (normDef(lv.definition) !== normDef(rv.definition)) {
      if (isReadOnlyBody) {
        items.push({
          id: `${kind}:modify:${vName}`,
          kind,
          action: 'modify',
          table: vName,
          name: vName,
          summary: `Update ${label} ${vName} (manual migration required)`,
          sql: [],
          requiresManualRebuild: true,
          manualNote: 'Body-only view definition is read-only; migrate manually to preserve view properties, context, and privileges (e.g. COPY GRANTS).',
        });
      } else {
        const stmts = rv.isMaterialized
          ? [buildDropObjectSql(dialect, rightSchema.database, rightSchema.schema, vName, 'materialized_view', false), createStmt]
          : [createStmt];
        migrationStatements.push(...stmts);
        items.push({ id: `${kind}:modify:${vName}`, kind, action: 'modify', table: vName, name: vName, summary: `Update ${label} ${vName}`, sql: stmts });
      }
    }
  }
  for (const [vName, lv] of leftViews) {
    if (!rightViews.has(vName)) {
      const kind = lv.isMaterialized ? 'materialized_view' : 'view';
      const stmt = buildDropObjectSql(dialect, leftSchema.database, leftSchema.schema, vName, kind, false);
      migrationStatements.push(stmt);
      items.push({ id: `${kind}:drop:${vName}`, kind, action: 'drop', table: vName, name: vName, summary: `Drop ${lv.isMaterialized ? 'materialized view' : 'view'} ${vName}`, sql: [stmt] });
    }
  }

  // Diff Routines (Functions & Procedures)
  const leftEngine = resolveSnapshotEngine(leftSchema);
  const rightEngine = resolveSnapshotEngine(rightSchema);
  const routineKeyEngine = rightEngine ?? leftEngine;
  const leftRoutines = new Map(
    (leftSchema.routines ?? []).map((r) => [routineIdentityKey(r, routineKeyEngine), r]),
  );
  const rightRoutines = new Map(
    (rightSchema.routines ?? []).map((r) => [routineIdentityKey(r, routineKeyEngine), r]),
  );
  for (const [key, rr] of rightRoutines) {
    const lr = leftRoutines.get(key);
    const display = routineDisplayName(rr, routineKeyEngine);
    const hasDef = Boolean(rr.definition?.trim());
    const stmt = hasDef
      ? (rr.definition!.trim().endsWith(';') ? rr.definition!.trim() : `${rr.definition!.trim()};`)
      : '';
    if (!lr) {
      if (hasDef) {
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
          manualNote: `Definition unavailable for ${rr.kind} ${display}.`,
        });
      }
    } else if (normDef(lr.definition) !== normDef(rr.definition)) {
      if (hasDef) {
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
          manualNote: `Definition unavailable for ${rr.kind} ${display}.`,
        });
      }
    }
  }
  for (const [key, lr] of leftRoutines) {
    if (!rightRoutines.has(key)) {
      const display = routineDisplayName(lr, routineKeyEngine);
      const dropKind: DropObjectKind =
        lr.kind === 'procedure'
          ? 'procedure'
          : (lr.returnType?.toUpperCase() === 'TABLE' && (leftEngine === 'bigquery' || leftEngine === 'databricks')
              ? 'table_function'
              : 'function');
      const dropDialect: SqlDialect =
        leftEngine === 'snowflake' || leftEngine === 'trino' || leftEngine === 'prestosql'
          ? 'trino'
          : dialect;
      try {
        const stmt = buildEngineDropObjectSql({
          dialect: dropDialect,
          engine: leftEngine,
          db: lr.database || leftSchema.database,
          schema: lr.schema || leftSchema.schema,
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

  // Diff Triggers
  const leftTriggers = new Map((leftSchema.triggers ?? []).map((t) => [`${t.tableName}.${t.name}`, t]));
  const rightTriggers = new Map((rightSchema.triggers ?? []).map((t) => [`${t.tableName}.${t.name}`, t]));
  for (const [key, rt] of rightTriggers) {
    const lt = leftTriggers.get(key);
    const stmt = rt.definition?.trim()
      ? (rt.definition.trim().endsWith(';') ? rt.definition.trim() : `${rt.definition.trim()};`)
      : `-- Definition unavailable for trigger ${rt.name}`;
    if (!lt) {
      migrationStatements.push(stmt);
      items.push({ id: `trigger:add:${key}`, kind: 'trigger', action: 'add', table: rt.tableName, name: rt.name, summary: `Create trigger ${rt.name} on ${rt.tableName}`, sql: [stmt] });
    } else if (normDef(lt.definition) !== normDef(rt.definition)) {
      const trigSchema = dialect === 'cql'
        ? (rt.schema || rightSchema.schema || rt.database || rightSchema.database)
        : (rt.schema || rightSchema.schema);
      const dropStmt = buildDropObjectSql(
        dialect,
        rt.database || rightSchema.database,
        trigSchema,
        rt.name,
        'trigger',
        false,
        rt.tableName,
      );
      migrationStatements.push(dropStmt, stmt);
      items.push({ id: `trigger:modify:${key}`, kind: 'trigger', action: 'modify', table: rt.tableName, name: rt.name, summary: `Update trigger ${rt.name} on ${rt.tableName}`, sql: [dropStmt, stmt] });
    }
  }
  for (const [key, lt] of leftTriggers) {
    if (!rightTriggers.has(key)) {
      const trigSchema = dialect === 'cql'
        ? (lt.schema || leftSchema.schema || lt.database || leftSchema.database)
        : (lt.schema || leftSchema.schema);
      const stmt = buildDropObjectSql(
        dialect,
        lt.database || leftSchema.database,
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

  // Diff Sequences
  const leftSeqs = new Map((leftSchema.sequences ?? []).map((s) => [s.name, s]));
  const rightSeqs = new Map((rightSchema.sequences ?? []).map((s) => [s.name, s]));
  for (const [sName, rs] of rightSeqs) {
    const ls = leftSeqs.get(sName);
    const qSeq = qualifiedTableName(rightSchema.database, rightSchema.schema, sName, dialect);
    const createStmt = rs.definition?.trim()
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
      const stmt = buildDropObjectSql(dialect, leftSchema.database, leftSchema.schema, sName, 'sequence', false);
      migrationStatements.push(stmt);
      items.push({ id: `sequence:drop:${sName}`, kind: 'sequence', action: 'drop', table: sName, name: sName, summary: `Drop sequence ${sName}`, sql: [stmt] });
    }
  }

  return {
    dialect,
    addedTables,
    droppedTables,
    modifiedTables,
    items,
    migrationStatements,
    migrationSql: migrationStatements.join('\n'),
  };
}

export interface TableDumpData {
  structure: TableStructure;
  columns: string[];
  rows: CellValue[][];
}

export function generateSqlDump(
  dialect: SqlDialect,
  database: string,
  schema: string,
  tables: TableDumpData[],
  includeData = true,
): string {
  const lines: string[] = [
    `-- Netcatty Database SQL Dump`,
    `-- Dialect: ${dialect}`,
    `-- Database: ${database}${schema ? ` / Schema: ${schema}` : ''}`,
    `-- Generated: ${new Date().toISOString()}`,
    '',
  ];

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
      lines.push('');
    }
  }

  return lines.join('\n');
}
