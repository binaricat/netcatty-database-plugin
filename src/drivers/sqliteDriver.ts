/**
 * Full Multi-Database SQLite Driver wrapping sql.js (asm.js, 100% browser-sandbox compatible).
 * Supports BOTH in-memory / demo DBs AND real local .db / .sqlite files loaded from Uint8Array
 * and exported back to Uint8Array via exportBytes().
 */

import type { Database, SqlJsStatic } from 'sql.js';
import { schemaTokenSequence, sqliteSchemaTokens } from '../sqliteSchemaKeywords';
import {
  buildAlterTableDdl,
  buildBatchMutations,
  buildCreateTableDdl,
  buildDropObjectSql,
  buildTruncateTableSql,
  qualifiedTableName,
  quoteIdent,
} from './sqlDialect';
import type {
  BatchMutationApplyResult,
  BatchMutationChanges,
  BatchMutationPreview,
  BrowseTableOptions,
  BrowseTableResult,
  ByteStreamTransport,
  CellValue,
  ColumnMeta,
  ColumnStructure,
  ConnectionConfig,
  ConnectionInfo,
  CreateTableSpec,
  DatabaseInfo,
  DropObjectKind,
  ExplainResult,
  ForeignKeyStructure,
  IndexStructure,
  MultiQueryResult,
  ObjectDependency,
  QueryOptions,
  QueryResultSet,
  RelationalDriver,
  RoutineSummary,
  SchemaDiffResult,
  SchemaErEdge,
  SchemaErGraph,
  SchemaErTable,
  SchemaIndexSummary,
  SchemaInfo,
  SchemaSnapshot,
  ServerStatusSnapshot,
  TableStructure,
  TableStructureDiff,
  TableSummary,
  TestConnectionResult,
  TriggerSummary,
  ViewSummary,
} from './types';
import { parseSqliteExplainQueryPlan } from '../sql/explainParser';
import { diffSchemas as runSchemaDiff, generateSqlDump } from '../sql/schemaDiff';
import { splitSqlStatements } from '../sql/splitter';

let cachedSqlJs: Promise<SqlJsStatic> | null = null;
function getSqlJs(): Promise<SqlJsStatic> {
  if (!cachedSqlJs) {
    cachedSqlJs = import('sql.js/dist/sql-asm.js').then((mod) => {
      const init = (mod.default ?? mod) as unknown as () => Promise<SqlJsStatic>;
      return init();
    });
  }
  return cachedSqlJs;
}

const DEMO_SEED_SQL = `
CREATE TABLE customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  tier TEXT NOT NULL DEFAULT 'standard',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sku TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  price REAL NOT NULL,
  stock INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  total_amount REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_orders_customer ON orders(customer_id);
CREATE VIEW customer_order_summary AS
  SELECT c.id, c.name, COUNT(o.id) AS order_count, COALESCE(SUM(o.total_amount), 0) AS total_spent
  FROM customers c LEFT JOIN orders o ON o.customer_id = c.id GROUP BY c.id;
INSERT INTO customers (name, email, tier) VALUES
  ('Ada Lovelace', 'ada@example.com', 'enterprise'),
  ('林徽因', 'lin@example.com', 'pro'),
  ('Grace Hopper', 'grace@example.com', 'enterprise');
INSERT INTO products (sku, name, price, stock) VALUES
  ('SKU-001', 'Mechanical Keyboard', 149.99, 42),
  ('SKU-002', 'USB-C Dock', 89.50, 100);
INSERT INTO orders (customer_id, status, total_amount) VALUES
  (1, 'paid', 149.99),
  (2, 'shipped', 239.49),
  (1, 'pending', 89.50);
`;

export class SqliteDriver implements RelationalDriver {
  readonly engine = 'sqlite' as const;
  readonly family = 'sqlite' as const;

  private db: Database | null = null;
  private _connected = false;
  private _inTransaction = false;
  private _serverVersion = 'SQLite 3';
  private dbLabel = 'main';
  private pendingRebuildSnapshots = new WeakMap<
    readonly string[],
    { schema: string; table: string; columnsKey: string; createSql: string }
  >();

  get connected(): boolean {
    return this._connected;
  }
  get inTransaction(): boolean {
    return this._inTransaction;
  }
  get serverVersion(): string {
    return this._serverVersion;
  }

  async connect(config: ConnectionConfig, _transport?: ByteStreamTransport): Promise<ConnectionInfo> {
    const started = performance.now();
    const SQL = await getSqlJs();
    if (this.db) {
      this.db.close();
      this.db = null;
    }

    if (config.sqliteBytes && config.sqliteBytes.length > 0) {
      this.db = new SQL.Database(config.sqliteBytes);
    } else {
      this.db = new SQL.Database();
      if (config.sqliteSeedDemo) {
        this.db.run(DEMO_SEED_SQL);
      }
    }
    this.db.run('PRAGMA foreign_keys = ON;');
    this.dbLabel = config.sqliteFileName || config.database || 'main';

    const verRows = this.db.exec('SELECT sqlite_version()');
    const ver = verRows[0]?.values[0]?.[0];
    this._serverVersion = ver ? `SQLite ${ver}` : 'SQLite 3';
    this._connected = true;
    this._inTransaction = false;

    return {
      engine: 'sqlite',
      family: 'sqlite',
      serverVersion: this._serverVersion,
      database: this.dbLabel,
      tlsActive: false,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  /** Export the entire SQLite database as a raw .sqlite/.db Uint8Array (for ui.saveFile). */
  exportBytes(): Uint8Array {
    if (!this.db) throw new Error('SQLite database is not open');
    return this.db.export();
  }

  async testConnection(): Promise<TestConnectionResult> {
    const started = performance.now();
    try {
      const res = await this.query('SELECT sqlite_version()');
      const v = String(res.results[0]?.rows[0]?.[0] ?? '');
      return {
        ok: true,
        serverVersion: `SQLite ${v}`,
        latencyMs: Math.round(performance.now() - started),
        tlsActive: false,
      };
    } catch (err) {
      return {
        ok: false,
        serverVersion: this._serverVersion,
        latencyMs: Math.round(performance.now() - started),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async close(): Promise<void> {
    this._connected = false;
    this._inTransaction = false;
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  async cancelQuery(): Promise<void> {
    throw new Error('Query cancellation is unsupported by synchronous sql.js execution.');
  }

  readonly supportsCancel = false;

  private assertOpen(): Database {
    if (!this._connected || !this.db) throw new Error('SQLite database is not connected');
    return this.db;
  }

  /**
   * Probe actual SQLite autocommit / transaction state (sql.js does not expose
   * sqlite3_get_autocommit). A deferred BEGIN immediately followed by ROLLBACK
   * is a no-op when not in a transaction, and throws "within a transaction"
   * without disturbing uncommitted writes when a transaction is active.
   */
  private syncTransactionState(db: Database): boolean {
    try {
      db.run('BEGIN');
      db.run('ROLLBACK');
      this._inTransaction = false;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this._inTransaction = /within a transaction/i.test(msg);
    }
    return this._inTransaction;
  }

  async query(sql: string, options?: QueryOptions): Promise<MultiQueryResult> {
    const db = this.assertOpen();
    const maxRows = options?.maxRows ?? 10000;
    const totalStart = performance.now();
    const stmts = splitSqlStatements(sql, 'sqlite');
    const statements = stmts.length > 0 ? stmts.map((s) => s.sql) : [sql];
    const results: QueryResultSet[] = [];

    for (let i = 0; i < statements.length; i++) {
      const stSql = statements[i];
      const stStart = performance.now();
      let stmt: ReturnType<Database['prepare']>;
      try {
        stmt = db.prepare(stSql);
      } catch (err) {
        if (this._inTransaction) this.syncTransactionState(db);
        throw err;
      }
      let stepFailed = false;
      try {
        if (options?.params && options.params.length > 0 && statements.length === 1) {
          stmt.bind(options.params.map((p) => (typeof p === 'boolean' ? (p ? 1 : 0) : p)));
        }
        const colNames = stmt.getColumnNames();
        const columns: ColumnMeta[] = colNames.map((name) => ({ name, dataType: 'ANY' }));
        const rows: CellValue[][] = [];
        let truncated = false;
        while (stmt.step()) {
          if (rows.length >= maxRows) {
            truncated = true;
            break;
          }
          const raw = stmt.get();
          rows.push(
            raw.map((v) =>
              v === undefined || v === null
                ? null
                : v instanceof Uint8Array
                  ? v
                  : (v as CellValue),
            ),
          );
        }
        const upper = stripSqliteLeadingComments(stSql).trim().toUpperCase();
        if (/^BEGIN\b/.test(upper)) this._inTransaction = true;
        else if (/^(?:COMMIT|END|ROLLBACK)\b/.test(upper) && !/\bTO\b/.test(upper)) {
          this._inTransaction = false;
        }
        const affectedRows = colNames.length === 0 ? db.getRowsModified() : 0;
        results.push({
          sql: stSql,
          columns,
          rows,
          rowCount: rows.length,
          affectedRows,
          executionMs: Math.round(performance.now() - stStart),
          truncated,
          commandTag: upper.split(/\s+/)[0] || 'OK',
        });
      } catch (err) {
        stepFailed = true;
        throw err;
      } finally {
        stmt.free();
        if (stepFailed && this._inTransaction) {
          this.syncTransactionState(db);
        }
      }
    }

    return {
      results,
      totalExecutionMs: Math.round(performance.now() - totalStart),
    };
  }

  async beginTransaction(): Promise<void> {
    await this.query('BEGIN TRANSACTION');
    this._inTransaction = true;
  }
  async commitTransaction(): Promise<void> {
    await this.query('COMMIT');
    this._inTransaction = false;
  }
  async rollbackTransaction(): Promise<void> {
    await this.query('ROLLBACK');
    this._inTransaction = false;
  }

  async listDatabases(): Promise<DatabaseInfo[]> {
    const res = await this.query('PRAGMA database_list');
    return (res.results[0]?.rows ?? []).map((r) => ({
      name: String(r[1] ?? 'main'),
    }));
  }

  async listSchemas(): Promise<SchemaInfo[]> {
    const dbs = await this.listDatabases();
    return dbs.map((d) => ({ name: d.name, isSystem: d.name === 'temp' }));
  }

  async listTables(db?: string, schema = 'main'): Promise<TableSummary[]> {
    const targetSchema = schema || 'main';
    const res = await this.query(
      `SELECT name FROM ${quoteIdent(targetSchema, 'sqlite')}.sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name`,
    );
    const tables: TableSummary[] = [];
    for (const r of res.results[0]?.rows ?? []) {
      const name = String(r[0]);
      let rowCountEstimate: number | undefined;
      try {
        const cnt = await this.query(
          `SELECT COUNT(*) FROM ${qualifiedTableName(db ?? '', targetSchema, name, 'sqlite')}`,
        );
        rowCountEstimate = Number(cnt.results[0]?.rows[0]?.[0] ?? 0);
      } catch {
        // ignore
      }
      tables.push({
        name,
        schema: targetSchema,
        database: db || this.dbLabel,
        kind: 'table',
        rowCountEstimate,
      });
    }
    return tables;
  }

  async listViews(db?: string, schema = 'main'): Promise<ViewSummary[]> {
    const targetSchema = schema || 'main';
    const res = await this.query(
      `SELECT name, sql FROM ${quoteIdent(targetSchema, 'sqlite')}.sqlite_master
       WHERE type = 'view' ORDER BY name`,
    );
    return (res.results[0]?.rows ?? []).map((r) => ({
      name: String(r[0]),
      schema: targetSchema,
      database: db || this.dbLabel,
      definition: r[1] ? String(r[1]) : undefined,
    }));
  }

  async listRoutines(): Promise<RoutineSummary[]> {
    return [];
  }

  async listTriggers(db?: string, schema = 'main'): Promise<TriggerSummary[]> {
    const targetSchema = schema || 'main';
    const res = await this.query(
      `SELECT name, tbl_name, sql FROM ${quoteIdent(targetSchema, 'sqlite')}.sqlite_master
       WHERE type = 'trigger' ORDER BY tbl_name, name`,
    );
    return (res.results[0]?.rows ?? []).map((r) => ({
      name: String(r[0]),
      schema: targetSchema,
      database: db || this.dbLabel,
      tableName: String(r[1]),
      definition: r[2] ? String(r[2]) : undefined,
    }));
  }

  async listSchemaIndexes(db?: string, schema = 'main'): Promise<SchemaIndexSummary[]> {
    const targetSchema = schema || 'main';
    const res = await this.query(
      `SELECT name, tbl_name, sql FROM ${quoteIdent(targetSchema, 'sqlite')}.sqlite_master
       WHERE type = 'index' AND sql IS NOT NULL
       ORDER BY tbl_name, name`,
    );
    return (res.results[0]?.rows ?? []).map((r) => {
      const sql = r[2] ? String(r[2]) : '';
      return {
        name: String(r[0]),
        schema: targetSchema,
        database: db || this.dbLabel,
        tableName: String(r[1] ?? ''),
        unique: /CREATE\s+UNIQUE\s+INDEX/i.test(sql),
        definition: sql ? `${sql};` : undefined,
      };
    });
  }

  async getObjectDefinition(_db: string, schema: string, name: string): Promise<string> {
    const targetSchema = schema || 'main';
    const res = await this.query(
      `SELECT sql FROM ${quoteIdent(targetSchema, 'sqlite')}.sqlite_master WHERE name = ? LIMIT 1`,
      { params: [name] },
    );
    return res.results[0]?.rows[0]?.[0] ? `${String(res.results[0].rows[0][0])};` : '';
  }

  async listObjectDependencies(_db: string, schema: string, name: string): Promise<ObjectDependency[]> {
    const targetSchema = schema || 'main';
    const res = await this.query(
      `SELECT type, name, sql FROM ${quoteIdent(targetSchema, 'sqlite')}.sqlite_master WHERE name <> ? AND sql IS NOT NULL`,
      { params: [name] },
    );
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^a-zA-Z0-9_])${escaped}(?:$|[^a-zA-Z0-9_])`, 'i');
    const deps: ObjectDependency[] = [];
    for (const r of res.results[0]?.rows ?? []) {
      const sql = String(r[2] ?? '');
      if (re.test(sql)) {
        deps.push({
          direction: 'referenced_by',
          kind: String(r[0] ?? 'object'),
          schema: targetSchema,
          name: String(r[1] ?? ''),
        });
      }
    }
    return deps;
  }

  async getServerStatus(): Promise<ServerStatusSnapshot> {
    const pragmas = ['page_count', 'page_size', 'freelist_count', 'journal_mode', 'synchronous', 'cache_size', 'foreign_keys', 'encoding', 'auto_vacuum'];
    const variables: Array<{ name: string; value: string }> = [];
    let pageCount = 0;
    let pageSize = 4096;
    for (const p of pragmas) {
      const r = await this.query(`PRAGMA ${p}`).catch(() => null);
      const val = r?.results[0]?.rows[0]?.[0];
      if (val !== undefined && val !== null) {
        variables.push({ name: `PRAGMA ${p}`, value: String(val) });
        if (p === 'page_count') pageCount = Number(val) || 0;
        if (p === 'page_size') pageSize = Number(val) || 4096;
      }
    }
    return {
      engine: 'sqlite',
      timestamp: Date.now(),
      uptimeSeconds: 0,
      activeConnections: 1,
      totalConnections: 1,
      cacheHitRatio: 100,
      metrics: [
        { key: 'version', label: 'SQLite Version', value: this._serverVersion, group: 'Engine' },
        { key: 'db_size', label: 'Database Size', value: `${Math.round((pageCount * pageSize) / 1024)} KB`, group: 'Storage' },
        { key: 'page_count', label: 'Pages', value: String(pageCount), group: 'Storage' },
      ],
      variables,
    };
  }

  async getTableStructure(db: string, schema: string, table: string): Promise<TableStructure> {
    const targetSchema = schema || 'main';
    const qSchema = quoteIdent(targetSchema, 'sqlite');
    const qTable = quoteIdent(table, 'sqlite');

    const ddlRes = await this.query(
      `SELECT type, sql FROM ${qSchema}.sqlite_master WHERE type IN ('table', 'view') AND name = ?`,
      { params: [table] },
    );
    const objectKind: TableStructure['objectKind'] =
      String(ddlRes.results[0]?.rows[0]?.[0] ?? 'table') === 'view' ? 'view' : 'table';
    const createSql = ddlRes.results[0]?.rows[0]?.[1]
      ? String(ddlRes.results[0].rows[0][1]) + ';'
      : '';
    const ddlTokens = safeSqliteSchemaTokens(createSql);
    const hasAutoInc = hasSqlitePrimaryKeyAutoIncrement(ddlTokens);
    const hasPkDesc = schemaTokenSequence(ddlTokens, 'PRIMARY', 'KEY', 'DESC');

    const fkRes = await this.query(`PRAGMA ${qSchema}.foreign_key_list(${qTable})`);
    const fkMap = new Map<number, ForeignKeyStructure>();
    for (const r of fkRes.results[0]?.rows ?? []) {
      const id = Number(r[0]);
      let fk = fkMap.get(id);
      if (!fk) {
        fk = {
          name: `fk_${table}_${id}`,
          columns: [],
          referencedSchema: targetSchema,
          referencedTable: String(r[2]),
          referencedColumns: [],
          onUpdate: r[5] ? String(r[5]) : undefined,
          onDelete: r[6] ? String(r[6]) : undefined,
        };
        fkMap.set(id, fk);
      }
      fk.columns.push(String(r[3]));
      if (r[4] !== null && r[4] !== undefined && String(r[4]) !== '') {
        fk.referencedColumns.push(String(r[4]));
      }
    }
    const foreignKeys = Array.from(fkMap.values());
    const fkColSet = new Set(foreignKeys.flatMap((fk) => fk.columns));

    const colsRes = await this.query(`PRAGMA ${qSchema}.table_xinfo(${qTable})`);
    const rawColRows = colsRes.results[0]?.rows ?? [];
    const hasGeneratedColumns = rawColRows.some((r) => {
      const hidden = Number(r[6] ?? 0);
      return hidden === 2 || hidden === 3;
    });
    const visibleColRows = rawColRows.filter((r) => Number(r[6] ?? 0) === 0);
    const pkCount = visibleColRows.filter((r) => Number(r[5] ?? 0) > 0).length;
    const columns: ColumnStructure[] = visibleColRows.map((r) => {
      const pkOrd = Number(r[5] ?? 0);
      const rawDeclaredType = r[2] !== null && r[2] !== undefined ? String(r[2]) : '';
      const rawType = rawDeclaredType.trim();
      const colName = String(r[1]);
      const isSingleIntegerPk = pkCount === 1 && pkOrd > 0 && /^INTEGER$/i.test(rawDeclaredType) && !hasPkDesc;
      return {
        name: colName,
        dataType: rawType || 'ANY',
        declaredDataType: rawDeclaredType,
        nullable: Number(r[3]) === 0 && !isSingleIntegerPk,
        defaultValue: r[4] !== null ? String(r[4]) : null,
        isPrimaryKey: pkOrd > 0,
        primaryKeyOrdinal: pkOrd > 0 ? pkOrd : undefined,
        isForeignKey: fkColSet.has(colName),
        isAutoIncrement: isSingleIntegerPk && hasAutoInc,
      };
    });

    const idxListRes = await this.query(`PRAGMA ${qSchema}.index_list(${qTable})`);
    const indexes: IndexStructure[] = [];
    for (const r of idxListRes.results[0]?.rows ?? []) {
      const idxName = String(r[1]);
      const unique = Number(r[2]) === 1;
      const origin = String(r[3] ?? '');
      const partial = Number(r[4] ?? 0) === 1;
      const idxInfoRes = await this.query(`PRAGMA ${qSchema}.index_info(${quoteIdent(idxName, 'sqlite')})`);
      const rawIdxRows = idxInfoRes.results[0]?.rows ?? [];
      const hasExpressions = rawIdxRows.some((c) => Number(c[1]) < 0 || c[2] === null);
      const idxCols = rawIdxRows
        .map((c) => (c[2] !== null ? String(c[2]) : null))
        .filter((c): c is string => c !== null);
      const idxDdlRes = await this.query(
        `SELECT sql FROM ${qSchema}.sqlite_master WHERE type = 'index' AND name = ?`,
        { params: [idxName] },
      );
      indexes.push({
        name: idxName,
        columns: idxCols,
        unique,
        primary: origin === 'pk',
        partial: partial || undefined,
        hasExpressions: hasExpressions || undefined,
        definition: idxDdlRes.results[0]?.rows[0]?.[0]
          ? String(idxDdlRes.results[0].rows[0][0])
          : null,
      });
    }

    for (const column of columns) {
      column.unique = indexes.some((index) => isSimpleSingleColumnUniqueIndex(index, column.name));
    }
    return {
      database: db || this.dbLabel,
      schema: targetSchema,
      table,
      objectKind,
      columns,
      indexes,
      foreignKeys,
      checkConstraints: parseSqliteCheckConstraints(createSql),
      createDdl: createSql,
      hasGeneratedColumns: hasGeneratedColumns || undefined,
    };
  }

  async getSchemaErGraph(db: string, schema = 'main'): Promise<SchemaErGraph> {
    const targetSchema = schema || 'main';
    const tables = await this.listTables(db, targetSchema);
    const erTables: SchemaErTable[] = [];
    const edges: SchemaErEdge[] = [];
    for (const t of tables) {
      const struct = await this.getTableStructure(db, targetSchema, t.name);
      erTables.push({ name: t.name, schema: targetSchema, columns: struct.columns });
      for (const fk of struct.foreignKeys) {
        edges.push({
          id: `${t.name}.${fk.name}`,
          name: fk.name,
          sourceTable: t.name,
          sourceColumns: fk.columns,
          targetTable: fk.referencedTable,
          targetColumns: fk.referencedColumns,
          onDelete: fk.onDelete,
          onUpdate: fk.onUpdate,
        });
      }
    }
    return { database: db || this.dbLabel, schema: targetSchema, tables: erTables, edges };
  }

  async browseTable(
    db: string,
    schema: string,
    table: string,
    options?: BrowseTableOptions,
  ): Promise<BrowseTableResult> {
    const targetSchema = schema || 'main';
    const page = Math.max(1, options?.page ?? 1);
    const pageSize = Math.min(1000, Math.max(1, options?.pageSize ?? 50));
    const offset = (page - 1) * pageSize;
    const qTable = qualifiedTableName(db, targetSchema, table, 'sqlite');

    const where = options?.whereClause?.trim() ? ` WHERE ${options.whereClause.trim()}` : '';
    const order = options?.sortBy
      ? ` ORDER BY ${quoteIdent(options.sortBy, 'sqlite')} ${options.sortDir === 'desc' ? 'DESC' : 'ASC'}`
      : '';
    const dataSql = `SELECT * FROM ${qTable}${where}${order} LIMIT ${pageSize} OFFSET ${offset}`;
    const countSql = `SELECT COUNT(*) FROM ${qTable}${where}`;

    const started = performance.now();
    const dataRes = await this.query(dataSql, { maxRows: pageSize });
    const countRes = await this.query(countSql, { maxRows: 1 });
    const rs = dataRes.results[0];
    const totalRows = Number(countRes.results[0]?.rows[0]?.[0] ?? rs?.rowCount ?? 0);

    return {
      database: db || this.dbLabel,
      schema: targetSchema,
      table,
      columns: rs?.columns ?? [],
      rows: rs?.rows ?? [],
      page,
      pageSize,
      totalRows,
      totalEstimated: false,
      executionMs: Math.round(performance.now() - started),
      sql: dataSql,
    };
  }

  generateBatchMutations(
    db: string,
    schema: string,
    table: string,
    structure: TableStructure,
    changes: BatchMutationChanges,
  ): BatchMutationPreview {
    return buildBatchMutations('sqlite', db, schema || 'main', table, structure, changes);
  }

  async applyBatchMutations(sqlStatements: readonly string[]): Promise<BatchMutationApplyResult> {
    const started = performance.now();
    let affectedRows = 0;
    const wasInTx = this._inTransaction ? this.syncTransactionState(this.assertOpen()) : false;
    const explicitTransaction = sqlStatements.some((sql) =>
      splitSqlStatements(sql, 'sqlite').some((s) => /^BEGIN\b/i.test(stripSqliteLeadingComments(s.sql))),
    );
    if (wasInTx && explicitTransaction) throw new Error('Finish the current transaction before applying a table rebuild.');
    const rebuildExpectation = this.pendingRebuildSnapshots.get(sqlStatements);
    if (rebuildExpectation) {
      const liveState = readLiveSqliteTableState(this.assertOpen(), rebuildExpectation.schema, rebuildExpectation.table);
      if (
        liveState.columnsKey !== rebuildExpectation.columnsKey ||
        (rebuildExpectation.createSql && liveState.createSql !== rebuildExpectation.createSql)
      ) {
        throw new Error(
          'Table schema changed since this rebuild preview was generated. Refresh the table structure and generate a fresh preview.',
        );
      }
    }
    const foreignKeys = this.assertOpen().exec('PRAGMA foreign_keys')[0]?.values[0]?.[0];
    const legacyAlterTable = this.assertOpen().exec('PRAGMA legacy_alter_table')[0]?.values[0]?.[0];
    if (!wasInTx && !explicitTransaction) await this.beginTransaction();
    let checkedFkInBatch = false;
    try {
      for (const stmt of sqlStatements) {
        const trimmedHead = stripSqliteLeadingComments(stmt);
        if (explicitTransaction && /^COMMIT\b/i.test(trimmedHead) && !checkedFkInBatch) {
          const schemas = (this.assertOpen().exec('PRAGMA database_list')[0]?.values ?? [])
            .map((row) => String(row[1] ?? 'main'));
          for (const sch of schemas.length ? schemas : ['main']) {
            if (this.assertOpen().exec(`PRAGMA ${quoteIdent(sch, 'sqlite')}.foreign_key_check`)[0]?.values.length) {
              throw new Error('The table rebuild would violate foreign key constraints.');
            }
          }
        }
        const res = await this.query(stmt);
        for (const r of res.results) {
          affectedRows += r.affectedRows;
          if (/^PRAGMA\s+(?:(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*)\s*\.\s*)?foreign_key_check\b/i.test(stripSqliteLeadingComments(r.sql))) {
            checkedFkInBatch = true;
            if (r.rows.length > 0) {
              throw new Error('The table rebuild would violate foreign key constraints.');
            }
          }
        }
      }
      if (!wasInTx && !explicitTransaction) await this.commitTransaction();
      if (!wasInTx && this._inTransaction) {
        throw new Error('The batch left an uncommitted transaction open.');
      }
      return {
        applied: sqlStatements.length,
        affectedRows,
        executionMs: Math.round(performance.now() - started),
      };
    } catch (err) {
      if (this._inTransaction) this.syncTransactionState(this.assertOpen());
      if (!wasInTx && this._inTransaction) {
        await this.rollbackTransaction().catch(() => {
          this.syncTransactionState(this.assertOpen());
        });
      }
      throw err;
    } finally {
      if (!wasInTx) {
        this.assertOpen().run(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
        this.assertOpen().run(`PRAGMA legacy_alter_table = ${legacyAlterTable ? 'ON' : 'OFF'}`);
      }
    }
  }

  async explain(sql: string, _analyze = false): Promise<ExplainResult> {
    const res = await this.query(`EXPLAIN QUERY PLAN ${sql}`);
    const rows = (res.results[0]?.rows ?? []).map((r) => ({
      id: Number(r[0] ?? 0),
      parent: Number(r[1] ?? 0),
      detail: String(r[3] ?? r[2] ?? ''),
    }));
    return parseSqliteExplainQueryPlan(rows);
  }

  /**
   * SQLite ALTER TABLE generator: uses native ALTER TABLE for simple operations,
   * and automatically generates a full transactional table-rebuild script when
   * altering column types/nullability/defaults (which SQLite does not natively support).
   */
  generateAlterTableDdl(
    db: string,
    schema: string,
    table: string,
    diff: TableStructureDiff,
    currentStructure?: TableStructure,
  ): string[] {
    const targetSchema = schema || 'main';
    if ((diff.alterColumns?.length || diff.addForeignKeys?.length || diff.dropForeignKeys?.length ||
      diff.addCheckConstraints?.length || diff.dropCheckConstraints?.length || diff.addColumns?.some((c) => c.unique)) && currentStructure) {
      const qSchema = quoteIdent(targetSchema, 'sqlite');
      const liveState = readLiveSqliteTableState(this.assertOpen(), targetSchema, table);
      if (!sqliteSnapshotMatchesLiveTable(currentStructure, liveState)) {
        throw new Error(
          'Table schema changed since this structure snapshot was loaded. Refresh the table structure and generate a fresh preview before rebuilding.',
        );
      }
      const structureForRebuild = liveState.hasGenerated && !currentStructure.hasGeneratedColumns
        ? { ...currentStructure, hasGeneratedColumns: true }
        : currentStructure;
      const escTable = table.replaceAll("'", "''");
      const triggers = this.assertOpen().exec(
        `SELECT sql FROM ${qSchema}.sqlite_master WHERE type = 'trigger' AND LOWER(tbl_name) = LOWER('${escTable}')`,
      )[0]?.values.map((row) => qualifySqliteCreateObjectSql(String(row[0]), targetSchema, 'trigger')) ?? [];
      if (triggers.length && (diff.renameColumns?.length || diff.dropColumns?.length || diff.renameTableTo)) {
        throw new Error('Rebuilding a table with triggers while renaming or dropping columns is unsupported. Edit its DDL explicitly.');
      }
      const tempTriggers = targetSchema === 'temp'
        ? []
        : (this.assertOpen().exec(
            `SELECT sql FROM "temp".sqlite_master WHERE type = 'trigger' AND LOWER(tbl_name) = LOWER('${escTable}')`,
          )[0]?.values.map((row) => String(row[0])) ?? []);
      if (tempTriggers.length > 0) {
        const schemas = (this.assertOpen().exec('PRAGMA database_list')[0]?.values ?? [])
          .map((row) => String(row[1] ?? ''))
          .filter((sch) => sch && sch !== targetSchema);
        const otherSchemas = Array.from(new Set(['temp', ...schemas]));
        const hasSameNameInOtherSchema = otherSchemas.some((sch) => {
          const rows = this.assertOpen().exec(
            `SELECT 1 FROM ${quoteIdent(sch, 'sqlite')}.sqlite_master WHERE type IN ('table', 'view') AND LOWER(name) = LOWER('${escTable}') LIMIT 1`,
          )[0]?.values;
          return Boolean(rows && rows.length > 0);
        });
        if (
          targetSchema !== 'main' ||
          hasSameNameInOtherSchema ||
          diff.renameColumns?.length ||
          diff.dropColumns?.length ||
          diff.renameTableTo
        ) {
          throw new Error('Rebuilding a table with temporary triggers cannot be replayed safely. Drop and recreate temporary triggers explicitly.');
        }
        triggers.push(...tempTriggers.map((sql) => qualifySqliteCreateObjectSql(sql, 'temp', 'trigger')));
      }
      const changedColsLower = new Set(
        [...(diff.dropColumns ?? []), ...(diff.renameColumns ?? []).map((r) => r.from)].map((c) => c.toLowerCase()),
      );
      if (changedColsLower.size > 0) {
        const pkChanged = currentStructure.columns.some(
          (c) => c.isPrimaryKey && changedColsLower.has(c.name.toLowerCase()),
        );
        const schemaTables = this.assertOpen().exec(
          `SELECT name FROM ${qSchema}.sqlite_master WHERE type = 'table'`,
        )[0]?.values ?? [];
        for (const row of schemaTables) {
          const otherTable = String(row[0] ?? '');
          if (!otherTable || otherTable.toLowerCase() === table.toLowerCase()) continue;
          const fks = this.assertOpen().exec(
            `PRAGMA ${qSchema}.foreign_key_list(${quoteIdent(otherTable, 'sqlite')})`,
          )[0]?.values ?? [];
          for (const fkRow of fks) {
            if (String(fkRow[2] ?? '').toLowerCase() !== table.toLowerCase()) continue;
            const refCol = fkRow[4] === null || fkRow[4] === undefined ? null : String(fkRow[4]);
            if (refCol === null ? pkChanged : changedColsLower.has(refCol.toLowerCase())) {
              throw new Error('Cannot rename or drop columns referenced by foreign keys during a table rebuild.');
            }
          }
        }
      }
      if (diff.renameColumns?.length || diff.dropColumns?.length || diff.renameTableTo) {
        const triggerSchemas = targetSchema === 'temp' ? ['temp'] : [targetSchema, 'temp'];
        for (const tSch of triggerSchemas) {
          const qTSch = quoteIdent(tSch, 'sqlite');
          const allTriggers = this.assertOpen().exec(
            `SELECT tbl_name, sql FROM ${qTSch}.sqlite_master WHERE type = 'trigger'`,
          )[0]?.values ?? [];
          for (const row of allTriggers) {
            const trigTbl = String(row[0] ?? '');
            const trigSql = String(row[1] ?? '');
            if (trigTbl.toLowerCase() === table.toLowerCase()) continue;
            if (sqliteSqlReferencesTable(trigSql, table)) {
              throw new Error(
                'Rebuilding a table referenced by triggers on other tables while renaming or dropping columns or renaming the table is unsupported. Edit its DDL explicitly.',
              );
            }
          }
        }
      }
      const viewChecks: string[] = [];
      if (diff.renameColumns?.length || diff.dropColumns?.length || diff.renameTableTo) {
        const viewSchemas = targetSchema === 'temp' ? ['temp'] : [targetSchema, 'temp'];
        const validViews: Array<{ name: string; sql: string }> = [];
        for (const vSch of viewSchemas) {
          const qVSch = quoteIdent(vSch, 'sqlite');
          const viewRows = this.assertOpen().exec(
            `SELECT name, sql FROM ${qVSch}.sqlite_master WHERE type = 'view'`,
          )[0]?.values ?? [];
          for (const row of viewRows) {
            const vName = String(row[0] ?? '');
            const vSql = String(row[1] ?? '');
            const checkSql = `EXPLAIN SELECT * FROM ${qVSch}.${quoteIdent(vName, 'sqlite')};`;
            try {
              this.assertOpen().exec(checkSql);
              viewChecks.push(checkSql);
              validViews.push({ name: vName, sql: vSql });
            } catch {
              // Ignore pre-existing broken views so they do not block unrelated rebuilds.
            }
          }
        }
        const directDepViews = validViews.filter((v) => sqliteSqlReferencesTable(v.sql, table));
        const depNames = new Set<string>(directDepViews.map((v) => v.name.toLowerCase()));
        const indirectDepViews: Array<{ name: string; sql: string }> = [];
        let addedDep = true;
        while (addedDep) {
          addedDep = false;
          for (const v of validViews) {
            const vLower = v.name.toLowerCase();
            if (depNames.has(vLower)) continue;
            if (Array.from(depNames).some((dep) => sqliteSqlReferencesTable(v.sql, dep))) {
              depNames.add(vLower);
              indirectDepViews.push(v);
              addedDep = true;
            }
          }
        }
        const droppedLower = new Set((diff.dropColumns ?? []).map((c) => c.toLowerCase()));
        if (droppedLower.size > 0) {
          for (const v of [...directDepViews, ...indirectDepViews]) {
            if (sqliteSqlHasDoubleQuotedIdent(v.sql, droppedLower)) {
              throw new Error(
                `Cannot drop column during a SQLite table rebuild while dependent view "${v.name}" references it with a double-quoted identifier.`,
              );
            }
          }
        }
        const renamedLower = new Set(
          (diff.renameColumns ?? [])
            .filter((r) => !droppedLower.has(r.from.toLowerCase()) && r.from.toLowerCase() !== r.to.toLowerCase())
            .map((r) => r.from.toLowerCase()),
        );
        if (renamedLower.size > 0) {
          for (const v of indirectDepViews) {
            if (sqliteSqlHasDoubleQuotedIdent(v.sql, renamedLower)) {
              throw new Error(
                `Cannot rename column during a SQLite table rebuild while dependent view "${v.name}" references it through another view.`,
              );
            }
          }
          for (const v of directDepViews) {
            if (sqliteViewHasSubqueryOrCte(v.sql) && sqliteSqlHasDoubleQuotedIdent(v.sql, renamedLower)) {
              throw new Error(
                `Cannot rename column during a SQLite table rebuild while dependent view "${v.name}" uses a CTE or subquery with a double-quoted reference.`,
              );
            }
          }
        }
      }
      const statements = buildSqliteTableRebuildDdl(db, targetSchema, table, structureForRebuild, diff);
      const fkCheckIdx = statements.findIndex((s) => /^PRAGMA\s+.*foreign_key_check\b/i.test(stripSqliteLeadingComments(s)));
      statements.splice(fkCheckIdx >= 0 ? fkCheckIdx : statements.length - 2, 0, ...triggers, ...viewChecks);
      this.pendingRebuildSnapshots.set(statements, {
        schema: targetSchema,
        table,
        columnsKey: liveState.columnsKey,
        createSql: liveState.createSql,
      });
      return statements;
    }
    return buildAlterTableDdl('sqlite', db, targetSchema, table, diff);
  }

  generateCreateTableDdl(db: string, schema: string, spec: CreateTableSpec): string {
    return buildCreateTableDdl('sqlite', db, schema || 'main', spec);
  }

  async dropObject(
    db: string,
    schema: string,
    name: string,
    kind: DropObjectKind,
    cascade = false,
    tableName?: string,
  ): Promise<void> {
    await this.query(buildDropObjectSql('sqlite', db, schema || 'main', name, kind, cascade, tableName));
  }

  async truncateTable(db: string, schema: string, table: string, cascade = false): Promise<void> {
    await this.query(buildTruncateTableSql('sqlite', db, schema || 'main', table, cascade));
  }

  async dumpDatabaseSql(
    db: string,
    schema = 'main',
    tables?: string[],
    includeData = true,
  ): Promise<string> {
    const targetSchema = schema || 'main';
    const list = tables ?? (await this.listTables(db, targetSchema)).map((t) => t.name);
    const dumpTables = [];
    for (const table of list) {
      const structure = await this.getTableStructure(db, targetSchema, table);
      let columns = structure.columns.map((c) => c.name);
      let rows: CellValue[][] = [];
      let truncated = false;
      if (includeData) {
        const qTable = qualifiedTableName(db, targetSchema, table, 'sqlite');
        const res = await this.query(`SELECT * FROM ${qTable}`, { maxRows: 50000 });
        columns = res.results[0]?.columns.map((c) => c.name) ?? columns;
        rows = res.results[0]?.rows ?? [];
        truncated = Boolean(res.results[0]?.truncated);
      }
      dumpTables.push({ structure, columns, rows, truncated, rowLimit: 50000 });
    }
    return generateSqlDump('sqlite', db || this.dbLabel, targetSchema, dumpTables, includeData);
  }

  diffSchemas(leftSchema: SchemaSnapshot, rightSchema: SchemaSnapshot): SchemaDiffResult {
    return runSchemaDiff(leftSchema, rightSchema);
  }
}

interface LiveSqliteIndexState {
  name: string;
  unique: boolean;
  partial: boolean;
  definition: string | null;
}

interface LiveSqliteTriggerState {
  scope: string;
  name: string;
  sql: string;
}

interface LiveSqliteDependentTriggerState {
  scope: string;
  table: string;
  name: string;
  sql: string;
}

interface LiveSqliteViewState {
  scope: string;
  name: string;
  sql: string;
}

interface LiveSqliteTableState {
  visibleCols: Array<{
    name: string;
    declaredType: string;
    notnull: number;
    defaultValue: string | null;
    pk: number;
  }>;
  indexes: LiveSqliteIndexState[];
  triggers: LiveSqliteTriggerState[];
  dependentTriggers: LiveSqliteDependentTriggerState[];
  dependentViews: LiveSqliteViewState[];
  hasGenerated: boolean;
  columnsKey: string;
  createSql: string;
}

function normalizeSqliteMasterSql(sql: string | null | undefined): string | null {
  if (sql === null || sql === undefined) return null;
  const trimmed = sql.trim().replace(/;+\s*$/, '');
  return trimmed || null;
}

function readLiveSqliteTableState(db: Database, schema: string, table: string): LiveSqliteTableState {
  const qSchema = quoteIdent(schema, 'sqlite');
  const qTable = quoteIdent(table, 'sqlite');
  const escTable = table.replaceAll("'", "''");
  const liveCols = db.exec(`PRAGMA ${qSchema}.table_xinfo(${qTable})`)[0]?.values ?? [];
  const hasGenerated = liveCols.some((row) => {
    const hidden = Number(row[6] ?? 0);
    return hidden === 2 || hidden === 3;
  });
  const visibleCols = liveCols
    .filter((row) => Number(row[6] ?? 0) === 0)
    .map((row) => ({
      name: String(row[1] ?? ''),
      declaredType: row[2] !== null && row[2] !== undefined ? String(row[2]) : '',
      notnull: Number(row[3] ?? 0),
      defaultValue: row[4] !== null && row[4] !== undefined ? String(row[4]) : null,
      pk: Number(row[5] ?? 0),
    }));
  const indexSqlByName = new Map<string, string | null>(
    (db.exec(
      `SELECT name, sql FROM ${qSchema}.sqlite_master WHERE type = 'index' AND LOWER(tbl_name) = LOWER('${escTable}')`,
    )[0]?.values ?? []).map((row) => [
      String(row[0] ?? '').toLowerCase(),
      normalizeSqliteMasterSql(row[1] !== null && row[1] !== undefined ? String(row[1]) : null),
    ]),
  );
  const indexes: LiveSqliteIndexState[] = (db.exec(`PRAGMA ${qSchema}.index_list(${qTable})`)[0]?.values ?? [])
    .map((row) => {
      const idxName = String(row[1] ?? '');
      return {
        name: idxName,
        unique: Number(row[2] ?? 0) === 1,
        partial: Number(row[4] ?? 0) === 1,
        definition: indexSqlByName.get(idxName.toLowerCase()) ?? null,
      };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const scopes = schema === 'temp' ? ['temp'] : [schema, 'temp'];
  const allViews: LiveSqliteViewState[] = [];
  for (const scope of scopes) {
    const qScope = quoteIdent(scope, 'sqlite');
    const rows = db.exec(`SELECT name, sql FROM ${qScope}.sqlite_master WHERE type = 'view'`)[0]?.values ?? [];
    for (const row of rows) {
      allViews.push({
        scope,
        name: String(row[0] ?? ''),
        sql: normalizeSqliteMasterSql(row[1] !== null && row[1] !== undefined ? String(row[1]) : null) ?? '',
      });
    }
  }
  const depNames = new Set<string>([table.toLowerCase()]);
  const seenViewKeys = new Set<string>();
  const dependentViews: LiveSqliteViewState[] = [];
  let addedDepView = true;
  while (addedDepView) {
    addedDepView = false;
    for (const v of allViews) {
      const key = `${v.scope}:${v.name.toLowerCase()}`;
      if (seenViewKeys.has(key)) continue;
      if (Array.from(depNames).some((dep) => sqliteSqlReferencesTable(v.sql, dep))) {
        seenViewKeys.add(key);
        depNames.add(v.name.toLowerCase());
        dependentViews.push(v);
        addedDepView = true;
      }
    }
  }
  dependentViews.sort((a, b) =>
    a.scope !== b.scope ? (a.scope < b.scope ? -1 : 1) : (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  const triggers: LiveSqliteTriggerState[] = [];
  const dependentTriggers: LiveSqliteDependentTriggerState[] = [];
  const depNamesList = Array.from(depNames);
  for (const scope of scopes) {
    const qScope = quoteIdent(scope, 'sqlite');
    const scopeTriggers: LiveSqliteTriggerState[] = [];
    const rows = db.exec(
      `SELECT name, tbl_name, sql FROM ${qScope}.sqlite_master WHERE type = 'trigger'`,
    )[0]?.values ?? [];
    for (const row of rows) {
      const trigName = String(row[0] ?? '');
      const trigTbl = String(row[1] ?? '');
      const trigSql = normalizeSqliteMasterSql(row[2] !== null && row[2] !== undefined ? String(row[2]) : null) ?? '';
      if (trigTbl.toLowerCase() === table.toLowerCase()) {
        scopeTriggers.push({ scope, name: trigName, sql: trigSql });
      } else if (depNamesList.some((dep) => sqliteSqlReferencesTable(trigSql, dep))) {
        dependentTriggers.push({ scope, table: trigTbl, name: trigName, sql: trigSql });
      }
    }
    scopeTriggers.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    triggers.push(...scopeTriggers);
  }
  dependentTriggers.sort((a, b) =>
    a.scope !== b.scope
      ? (a.scope < b.scope ? -1 : 1)
      : a.table !== b.table
        ? (a.table < b.table ? -1 : 1)
        : (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  const rawDdl = db.exec(
    `SELECT sql FROM ${qSchema}.sqlite_master WHERE type = 'table' AND name = '${escTable}'`,
  )[0]?.values[0]?.[0];
  const createSql = rawDdl ? `${String(rawDdl).trim()};` : '';
  return {
    visibleCols,
    indexes,
    triggers,
    dependentTriggers,
    dependentViews,
    hasGenerated,
    columnsKey: JSON.stringify({ visibleCols, indexes, triggers, dependentTriggers, dependentViews }),
    createSql,
  };
}

function sqliteSnapshotMatchesLiveTable(snapshot: TableStructure, live: LiveSqliteTableState): boolean {
  if (live.visibleCols.length === 0 || live.visibleCols.length !== snapshot.columns.length) {
    return false;
  }
  for (let i = 0; i < live.visibleCols.length; i++) {
    const liveCol = live.visibleCols[i];
    const snapCol = snapshot.columns[i];
    if (liveCol.name !== snapCol.name) return false;
    if ((liveCol.pk > 0) !== snapCol.isPrimaryKey) return false;
    if (liveCol.defaultValue !== (snapCol.defaultValue ?? null)) return false;
    if (snapCol.declaredDataType !== undefined) {
      if (liveCol.declaredType !== snapCol.declaredDataType) return false;
    } else {
      const snapType = snapCol.dataType === 'ANY' ? '' : snapCol.dataType;
      if (liveCol.declaredType.trim().toLowerCase() !== snapType.trim().toLowerCase()) return false;
    }
  }
  const snapIndexes = [...snapshot.indexes].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (snapIndexes.length !== live.indexes.length) {
    return false;
  }
  for (let i = 0; i < live.indexes.length; i++) {
    const snapIdx = snapIndexes[i];
    const liveIdx = live.indexes[i];
    if (snapIdx.name !== liveIdx.name) return false;
    if (Boolean(snapIdx.unique) !== liveIdx.unique) return false;
    if (Boolean(snapIdx.partial) !== liveIdx.partial) return false;
    if (snapIdx.definition !== undefined) {
      if (normalizeSqliteMasterSql(snapIdx.definition) !== liveIdx.definition) return false;
    }
  }
  if (snapshot.createDdl && live.createSql) {
    const normSnapDdl = snapshot.createDdl.trim().endsWith(';')
      ? snapshot.createDdl.trim()
      : `${snapshot.createDdl.trim()};`;
    if (normSnapDdl !== live.createSql) return false;
  }
  return true;
}

const SQLITE_LITERAL_DEFAULT_RE =
  /^(?:[+-]?\s*(?:0x[0-9a-f]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)|'(?:[^']|'')*'|"(?:[^"]|"")*"|x'(?:[0-9a-f]{2})*'|NULL|TRUE|FALSE|CURRENT_TIME|CURRENT_DATE|CURRENT_TIMESTAMP)$/i;

function isWrappedInOuterParens(expr: string): boolean {
  if (!expr.startsWith('(') || !expr.endsWith(')')) return false;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inBracket = false;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (inSingle) {
      if (ch === "'" && expr[i + 1] === "'") i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && expr[i + 1] === '"') i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === '`' && expr[i + 1] === '`') i++;
      else if (ch === '`') inBacktick = false;
      continue;
    }
    if (inBracket) {
      if (ch === ']') inBracket = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      continue;
    }
    if (ch === '[') {
      inBracket = true;
      continue;
    }
    if (ch === '-' && expr[i + 1] === '-') {
      while (i < expr.length && expr[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && expr[i + 1] === '*') {
      const end = expr.indexOf('*/', i + 2);
      if (end < 0) return false;
      i = end + 1;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0 && i < expr.length - 1) return false;
    }
  }
  return depth === 0;
}

function formatSqliteDefaultValue(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined || raw === null) return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  if (SQLITE_LITERAL_DEFAULT_RE.test(trimmed) || isWrappedInOuterParens(trimmed)) {
    return trimmed;
  }
  return `(${trimmed})`;
}

const SAFE_UNQUOTED_SQLITE_TYPE_RE =
  /^[A-Za-z_][A-Za-z0-9_]*(?: [A-Za-z_][A-Za-z0-9_]*)*(?: ?\([+-]?\d+(?:, ?[+-]?\d+)?\))?$/;
const SQLITE_COL_CONSTRAINT_KW_RE =
  /\b(?:CONSTRAINT|PRIMARY|KEY|NOT|NULL|UNIQUE|CHECK|DEFAULT|COLLATE|REFERENCES|GENERATED|ALWAYS|AS|STORED|VIRTUAL|AUTOINCREMENT|ON|CONFLICT)\b/i;

function formatSqliteDeclaredType(rawType: string): string {
  if (!rawType) return '';
  if (SAFE_UNQUOTED_SQLITE_TYPE_RE.test(rawType) && !SQLITE_COL_CONSTRAINT_KW_RE.test(rawType)) {
    return rawType;
  }
  return quoteIdent(rawType, 'sqlite');
}

function stripSqliteLeadingComments(sql: string): string {
  let i = 0;
  while (i < sql.length) {
    while (i < sql.length && /\s/.test(sql[i])) i++;
    if (sql.startsWith('--', i)) {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) return '';
      i = end + 2;
      continue;
    }
    break;
  }
  return sql.slice(i);
}

function unquoteSqliteIdent(token: string): string {
  if (token.startsWith('"') && token.endsWith('"')) return token.slice(1, -1).replaceAll('""', '"');
  if (token.startsWith("'") && token.endsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
  if (token.startsWith('`') && token.endsWith('`')) return token.slice(1, -1).replaceAll('``', '`');
  if (token.startsWith('[') && token.endsWith(']')) return token.slice(1, -1);
  return token;
}

const SQLITE_FROM_END_KEYWORDS = new Set([
  'WHERE',
  'GROUP',
  'HAVING',
  'WINDOW',
  'ORDER',
  'LIMIT',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'SET',
  'VALUES',
  'SELECT',
  'RETURNING',
]);

function sqliteSqlReferencesTable(sql: string, tableName: string): boolean {
  const targetLower = tableName.toLowerCase();
  const tokenRe = /--[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"]|"")*"|'(?:[^']|'')*'|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*|\S/g;
  let prev1 = '';
  let prev2 = '';
  let prev3 = '';
  let parenDepth = 0;
  const inFromDepths = new Set<number>();

  for (const match of sql.matchAll(tokenRe)) {
    const text = match[0];
    if (text.startsWith('--') || text.startsWith('/*')) continue;

    if (text.startsWith("'")) {
      const inTablePosition =
        prev1 === 'FROM' ||
        prev1 === 'JOIN' ||
        prev1 === 'INTO' ||
        prev1 === 'UPDATE' ||
        prev1 === '.' ||
        (prev3 === 'UPDATE' && prev2 === 'OR') ||
        ((prev1 === ',' || prev1 === '(') && inFromDepths.has(parenDepth));
      if (inTablePosition && unquoteSqliteIdent(text).toLowerCase() === targetLower) {
        return true;
      }
      prev3 = prev2;
      prev2 = prev1;
      prev1 = "''";
      continue;
    }

    const isIdentLike =
      text.startsWith('"') ||
      text.startsWith('`') ||
      text.startsWith('[') ||
      /^[A-Za-z_\u0080-\uFFFF]/.test(text);
    if (isIdentLike && unquoteSqliteIdent(text).toLowerCase() === targetLower) {
      return true;
    }

    const upper = text.toUpperCase();
    if (text === '(') {
      if (
        inFromDepths.has(parenDepth) &&
        (prev1 === 'FROM' || prev1 === 'JOIN' || prev1 === ',' || prev1 === '(')
      ) {
        inFromDepths.add(parenDepth + 1);
      }
      parenDepth++;
    } else if (text === ')') {
      inFromDepths.delete(parenDepth);
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (text === ';' || upper === 'BEGIN' || upper === 'END') {
      inFromDepths.clear();
      parenDepth = 0;
    } else if (upper === 'FROM') {
      inFromDepths.add(parenDepth);
    } else if (SQLITE_FROM_END_KEYWORDS.has(upper)) {
      inFromDepths.delete(parenDepth);
    }

    prev3 = prev2;
    prev2 = prev1;
    prev1 = upper;
  }
  return false;
}

function sqliteSqlHasDoubleQuotedIdent(sql: string, namesLower: ReadonlySet<string>): boolean {
  const tokenRe = /--[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"]|"")*"|'(?:[^']|'')*'|`(?:[^`]|``)*`|\[[^\]]*\]/g;
  for (const match of sql.matchAll(tokenRe)) {
    const text = match[0];
    if (text.startsWith('"') && namesLower.has(unquoteSqliteIdent(text).toLowerCase())) {
      return true;
    }
  }
  return false;
}

function sqliteViewHasSubqueryOrCte(sql: string): boolean {
  const tokens = safeSqliteSchemaTokens(sql);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === 'WITH') return true;
    if ((tokens[i] === 'FROM' || tokens[i] === 'JOIN') && tokens[i + 1] === '(') return true;
  }
  return false;
}

function isSimpleSingleColumnUniqueIndex(index: IndexStructure, columnName: string): boolean {
  if (!index.unique || index.primary) return false;
  if (index.partial || index.predicate || index.hasExpressions) return false;
  if (index.columns.length !== 1 || index.columns[0] !== columnName) return false;
  if (index.definition) {
    let tokens: string[];
    try {
      tokens = sqliteSchemaTokens(index.definition);
    } catch {
      return false;
    }
    if (tokens.includes('WHERE')) return false;
    const onIdx = tokens.indexOf('ON');
    const openParen = onIdx >= 0 ? tokens.indexOf('(', onIdx + 1) : -1;
    if (openParen >= 0) {
      let depth = 0;
      const inner: string[] = [];
      for (let i = openParen + 1; i < tokens.length; i++) {
        if (tokens[i] === '(') {
          depth++;
          inner.push(tokens[i]);
        } else if (tokens[i] === ')') {
          if (depth === 0) break;
          depth--;
          inner.push(tokens[i]);
        } else {
          inner.push(tokens[i]);
        }
      }
      if (inner.includes(',') || inner.includes('(') || inner.includes('COLLATE')) return false;
    }
  }
  return true;
}

function safeSqliteSchemaTokens(sql: string): string[] {
  if (!sql) return [];
  try {
    return sqliteSchemaTokens(sql);
  } catch {
    return [];
  }
}

function hasSqlitePrimaryKeyAutoIncrement(tokens: readonly string[]): boolean {
  for (let i = 0; i < tokens.length - 2; i++) {
    if (tokens[i] !== 'PRIMARY' || tokens[i + 1] !== 'KEY') continue;
    let j = i + 2;
    if (tokens[j] === 'ASC' || tokens[j] === 'DESC') j++;
    if (tokens[j] === 'ON' && tokens[j + 1] === 'CONFLICT' && j + 2 < tokens.length) j += 3;
    if (tokens[j] === 'AUTOINCREMENT') return true;
  }
  return false;
}

function qualifySqliteCreateObjectSql(sql: string, schema: string, kind: 'index' | 'trigger'): string {
  const trimmed = sql.trim();
  const withSemi = trimmed.endsWith(';') ? trimmed : `${trimmed};`;
  if (!schema) return withSemi;
  const tokenRe = /--[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"]|"")*"|'(?:[^']|'')*'|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*|\./g;
  const tokens: Array<{ text: string; upper: string; index: number }> = [];
  for (const match of withSemi.matchAll(tokenRe)) {
    const text = match[0];
    if (text.startsWith('--') || text.startsWith('/*')) continue;
    tokens.push({ text, upper: text.toUpperCase(), index: match.index! });
  }
  if (tokens[0]?.upper !== 'CREATE') return withSemi;
  let idx = 1;
  if (kind === 'index' && tokens[idx]?.upper === 'UNIQUE') idx++;
  if (kind === 'trigger' && (tokens[idx]?.upper === 'TEMP' || tokens[idx]?.upper === 'TEMPORARY')) {
    return withSemi;
  }
  if (tokens[idx]?.upper !== kind.toUpperCase()) return withSemi;
  idx++;
  if (tokens[idx]?.upper === 'IF' && tokens[idx + 1]?.upper === 'NOT' && tokens[idx + 2]?.upper === 'EXISTS') {
    idx += 3;
  }
  const nameTok = tokens[idx];
  if (!nameTok) return withSemi;
  if (tokens[idx + 1]?.text === '.') return withSemi;
  return `${withSemi.slice(0, nameTok.index)}${quoteIdent(schema, 'sqlite')}.${withSemi.slice(nameTok.index)}`;
}

/** Extract CHECK expressions from sqlite_master, keeping quoted text and nested calls intact. */
export function parseSqliteCheckConstraints(sql: string): TableStructure['checkConstraints'] {
  const tokens = [...sql.matchAll(/--[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"]|"")*"|'(?:[^']|'')*'|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*|[()]|\S/g)]
    .filter((token) => !token[0].startsWith('--') && !token[0].startsWith('/*'));
  const usedNames = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i][0].toUpperCase() === 'CONSTRAINT') {
      usedNames.add(unquoteSqliteIdent(tokens[i + 1][0]).toLowerCase());
    }
  }
  const rawChecks: Array<{ explicitName: string | null; expression: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i][0].toUpperCase() !== 'CHECK' || tokens[i + 1]?.[0] !== '(') continue;
    const start = i + 1;
    let end = start;
    let depth = 0;
    do {
      if (tokens[end][0] === '(') depth++;
      if (tokens[end][0] === ')') depth--;
      end++;
    } while (depth > 0 && end < tokens.length);
    if (depth !== 0) throw new Error('Malformed SQLite CHECK constraint.');
    const named = tokens[i - 2]?.[0].toUpperCase() === 'CONSTRAINT' ? tokens[i - 1][0] : '';
    const explicitName = named ? unquoteSqliteIdent(named) : null;
    rawChecks.push({
      explicitName,
      expression: sql.slice(tokens[start].index! + 1, tokens[end - 1].index!),
    });
    i = end - 1;
  }
  return rawChecks.map((check, idx) => {
    if (check.explicitName !== null) {
      return { name: check.explicitName, expression: check.expression };
    }
    let n = idx + 1;
    while (usedNames.has(`check_${n}`)) n++;
    const name = `check_${n}`;
    usedNames.add(name);
    return { name, expression: check.expression };
  });
}

export function buildSqliteTableRebuildDdl(
  db: string,
  schema: string,
  table: string,
  current: TableStructure,
  diff: TableStructureDiff,
): string[] {
  const targetSchema = schema || 'main';
  const qSchema = quoteIdent(targetSchema, 'sqlite');
  const tokens = sqliteSchemaTokens(current.createDdl);
  if (
    current.hasGeneratedColumns ||
    schemaTokenSequence(tokens, 'AS', '(') ||
    tokens.some((token) => ['GENERATED', 'COLLATE', 'CONFLICT', 'WITHOUT', 'STRICT', 'VIRTUAL', 'DEFERRABLE', 'INITIALLY'].includes(token))
  ) {
    throw new Error('This SQLite table requires an explicit DDL migration to preserve generated columns, deferrable foreign keys, collation, conflict policies or table options.');
  }
  if (schemaTokenSequence(tokens, 'PRIMARY', 'KEY', 'DESC')) {
    throw new Error('This SQLite table requires an explicit DDL migration to preserve PRIMARY KEY DESC semantics.');
  }
  if (diff.tableComment !== undefined) {
    throw new Error('Table comments are unsupported by the sqlite structure designer.');
  }
  if ((diff.alterColumns ?? []).some((a) => a.comment !== undefined)) {
    throw new Error('Column comments are unsupported for sqlite.');
  }
  for (const dropName of diff.dropCheckConstraints ?? []) {
    const matchCount = current.checkConstraints.filter((check) => check.name === dropName).length;
    if (matchCount > 1) {
      throw new Error(
        `Cannot drop SQLite CHECK constraint "${dropName}" by name because ${matchCount} constraints share that name. Edit the table DDL explicitly.`,
      );
    }
  }
  const checks = current.checkConstraints.filter((check) => !diff.dropCheckConstraints?.includes(check.name));
  if (checks.length && (diff.renameColumns?.length || diff.dropColumns?.length)) {
    throw new Error('Rename or drop columns separately before rebuilding a table with CHECK constraints.');
  }
  const dropSet = new Set(diff.dropColumns ?? []);
  const renameMap = new Map((diff.renameColumns ?? []).map((r) => [r.from, r.to]));
  const alterMap = new Map((diff.alterColumns ?? []).map((a) => [a.name, a]));
  const changedColsLower = new Set(
    [...(diff.dropColumns ?? []), ...(diff.renameColumns ?? []).map((r) => r.from)].map((c) => c.toLowerCase()),
  );
  if (changedColsLower.size > 0) {
    const pkChanged = current.columns.some(
      (c) => c.isPrimaryKey && changedColsLower.has(c.name.toLowerCase()),
    );
    const survivingSelfFks = [
      ...current.foreignKeys.filter((fk) => !diff.dropForeignKeys?.includes(fk.name)),
      ...(diff.addForeignKeys ?? []),
    ];
    for (const fk of survivingSelfFks) {
      if (fk.referencedTable.toLowerCase() !== table.toLowerCase()) continue;
      const refsChangedCol = fk.referencedColumns.length === 0
        ? pkChanged
        : fk.referencedColumns.some((c) => changedColsLower.has(c.toLowerCase()));
      if (refsChangedCol) {
        throw new Error('Cannot rename or drop columns referenced by foreign keys during a table rebuild.');
      }
    }
  }

  const nextCols = current.columns
    .filter((c) => !dropSet.has(c.name))
    .map((c) => {
      const nextName = renameMap.get(c.name) ?? c.name;
      const alt = alterMap.get(nextName) ?? alterMap.get(c.name);
      const typeChanged = alt?.dataType !== undefined && alt.dataType !== c.dataType;
      const rawDataType = typeChanged
        ? alt!.dataType!
        : (c.declaredDataType !== undefined ? c.declaredDataType : c.dataType);
      const dataType = typeChanged ? rawDataType : formatSqliteDeclaredType(rawDataType);
      const isAutoIncrement = alt?.isAutoIncrement ?? c.isAutoIncrement;
      if (isAutoIncrement && (!c.isPrimaryKey || !/^INTEGER$/i.test(rawDataType))) {
        throw new Error(
          `Cannot change SQLite AUTOINCREMENT column "${c.name}" to incompatible type "${rawDataType}". Remove AUTOINCREMENT explicitly or edit DDL manually.`,
        );
      }
      return {
        oldName: c.name,
        spec: {
          name: nextName,
          dataType,
          nullable: alt?.nullable ?? c.nullable,
          defaultValue: formatSqliteDefaultValue(
            alt?.defaultValue !== undefined ? alt.defaultValue : c.defaultValue,
          ),
          isPrimaryKey: c.isPrimaryKey,
          isAutoIncrement,
          unique: alt?.unique,
        },
      };
    });

  const addedCols = (diff.addColumns ?? []).map((c) => ({
    oldName: null as string | null,
    spec: { ...c, defaultValue: formatSqliteDefaultValue(c.defaultValue) },
  }));
  const allCols = [...nextCols, ...addedCols];
  const tempTable = `__netcatty_rebuild_${table}`;
  const finalName = diff.renameTableTo || table;

  const qOrig = `${qSchema}.${quoteIdent(table, 'sqlite')}`;
  const qTemp = `${qSchema}.${quoteIdent(tempTable, 'sqlite')}`;
  const rawCreateTemp = buildCreateTableDdl('sqlite', db, targetSchema, {
    name: tempTable,
    primaryKey: current.columns.filter((c) => c.isPrimaryKey && !dropSet.has(c.name))
      .sort((a, b) => (a.primaryKeyOrdinal ?? 0) - (b.primaryKeyOrdinal ?? 0))
      .map((c) => renameMap.get(c.name) ?? c.name),
    columns: allCols.map((c) => c.spec),
    checkConstraints: [...checks, ...(diff.addCheckConstraints ?? [])],
    foreignKeys: [...current.foreignKeys.filter((fk) => !diff.dropForeignKeys?.includes(fk.name)).map((fk) => ({
      name: fk.name,
      columns: fk.columns.map((c) => renameMap.get(c) ?? c),
      referencedTable: fk.referencedTable,
      referencedColumns: fk.referencedColumns,
      onDelete: fk.onDelete,
      onUpdate: fk.onUpdate,
    })), ...(diff.addForeignKeys ?? [])],
  });
  const unqualifiedTempPrefix = `CREATE TABLE ${quoteIdent(tempTable, 'sqlite')} (`;
  const createTemp = targetSchema === 'main' && rawCreateTemp.startsWith(unqualifiedTempPrefix)
    ? `CREATE TABLE ${qTemp} (${rawCreateTemp.slice(unqualifiedTempPrefix.length)}`
    : rawCreateTemp;

  const origPkCols = current.columns.filter((c) => c.isPrimaryKey);
  const origIntPk = origPkCols.length === 1 &&
    /^INTEGER$/i.test(origPkCols[0].declaredDataType ?? origPkCols[0].dataType) &&
    !schemaTokenSequence(tokens, 'PRIMARY', 'KEY', 'DESC')
    ? origPkCols[0]
    : null;
  const nextPkCols = current.columns.filter((c) => c.isPrimaryKey && !dropSet.has(c.name));
  const nextIntPk = nextPkCols.length === 1 && origIntPk && nextPkCols[0].name === origIntPk.name
    ? nextCols.find((c) => c.oldName === origIntPk.name)
    : null;
  const keepsRowidAlias = Boolean(nextIntPk && /^INTEGER$/i.test(nextIntPk.spec.dataType));

  let rowidAlias: string | undefined;
  if (!keepsRowidAlias) {
    const usedColNames = new Set([
      ...current.columns.map((c) => c.name.toLowerCase()),
      ...allCols.map((c) => c.spec.name.toLowerCase()),
    ]);
    rowidAlias = ['rowid', '_rowid_', 'oid'].find((alias) => !usedColNames.has(alias));
  }

  const nativeRenameStmts = Array.from(renameMap.entries())
    .filter(([from, to]) => !dropSet.has(from) && from !== to)
    .map(
      ([from, to]) =>
        `ALTER TABLE ${qOrig} RENAME COLUMN ${quoteIdent(from, 'sqlite')} TO ${quoteIdent(to, 'sqlite')};`,
    );

  const copyPairs = nextCols;
  const targetColList = [
    ...(rowidAlias ? [rowidAlias] : []),
    ...copyPairs.map((c) => quoteIdent(c.spec.name, 'sqlite')),
  ].join(', ');
  const sourceColList = [
    ...(rowidAlias ? [rowidAlias] : []),
    ...copyPairs.map((c) => quoteIdent(c.spec.name, 'sqlite')),
  ].join(', ');

  const stmts: string[] = [
    'PRAGMA foreign_keys = OFF;',
    'BEGIN TRANSACTION;',
    ...(nativeRenameStmts.length > 0 ? ['PRAGMA legacy_alter_table = OFF;', ...nativeRenameStmts] : []),
    createTemp,
    `INSERT INTO ${qTemp} (${targetColList}) SELECT ${sourceColList} FROM ${qOrig};`,
  ];

  const origAutoIncCol = current.columns.find((c) => c.isAutoIncrement);
  const nextAutoIncCol = nextCols.find((c) => c.spec.isAutoIncrement);
  if (origAutoIncCol && nextAutoIncCol) {
    const qSeq = `${qSchema}.${quoteIdent('sqlite_sequence', 'sqlite')}`;
    const escOrigName = `'${table.replaceAll("'", "''")}'`;
    const escTempName = `'${tempTable.replaceAll("'", "''")}'`;
    const qAutoCol = quoteIdent(nextAutoIncCol.spec.name, 'sqlite');
    stmts.push(
      `DELETE FROM ${qSeq} WHERE name = ${escTempName} AND EXISTS (SELECT 1 FROM ${qSeq} WHERE name = ${escOrigName});`,
      `INSERT INTO ${qSeq} (name, seq) SELECT ${escTempName}, MAX(seq, COALESCE((SELECT MAX(${qAutoCol}) FROM ${qTemp}), 0)) FROM ${qSeq} WHERE name = ${escOrigName};`,
    );
  }

  if (finalName.toLowerCase() !== table.toLowerCase()) {
    // Swap the rebuilt table back to the original name under legacy mode, then perform a
    // real rename with legacy_alter_table=OFF so SQLite propagates references in all child tables.
    stmts.push(
      `DROP TABLE ${qOrig};`,
      'PRAGMA legacy_alter_table = ON;',
      `ALTER TABLE ${qTemp} RENAME TO ${quoteIdent(table, 'sqlite')};`,
      'PRAGMA legacy_alter_table = OFF;',
      `ALTER TABLE ${qOrig} RENAME TO ${quoteIdent(finalName, 'sqlite')};`,
    );
  } else {
    stmts.push(
      `DROP TABLE ${qOrig};`,
      'PRAGMA legacy_alter_table = ON;',
      `ALTER TABLE ${qTemp} RENAME TO ${quoteIdent(finalName, 'sqlite')};`,
      'PRAGMA legacy_alter_table = OFF;',
    );
  }

  // Preserve automatic UNIQUE indexes as explicit indexes as well as user indexes.
  const droppedIdx = new Set(diff.dropIndexes ?? []);
  for (const idx of current.indexes) {
    if (idx.primary || droppedIdx.has(idx.name) || idx.columns.some((c) => dropSet.has(c))) {
      continue;
    }
    if (
      idx.columns.length === 1 &&
      isSimpleSingleColumnUniqueIndex(idx, idx.columns[0]) &&
      alterMap.get(renameMap.get(idx.columns[0]) ?? idx.columns[0])?.unique === false
    ) {
      continue;
    }
    if (idx.definition && !diff.renameColumns?.length && !diff.renameTableTo) {
      stmts.push(qualifySqliteCreateObjectSql(idx.definition, targetSchema, 'index'));
      continue;
    }
    if (idx.definition && (diff.renameColumns?.length || diff.renameTableTo)) {
      throw new Error('Rename columns or tables separately before rebuilding indexed SQLite tables.');
    }
    const cols = idx.columns
      .filter((c) => !dropSet.has(c))
      .map((c) => quoteIdent(renameMap.get(c) ?? c, 'sqlite'));
    if (cols.length > 0) {
      const idxName = idx.name.startsWith('sqlite_autoindex_')
        ? `uq_${finalName}_${current.indexes.indexOf(idx)}`
        : idx.name;
      stmts.push(
        `CREATE ${idx.unique ? 'UNIQUE ' : ''}INDEX ${qSchema}.${quoteIdent(idxName, 'sqlite')} ON ${quoteIdent(finalName, 'sqlite')} (${cols.join(', ')});`,
      );
    }
  }
  for (const idx of diff.addIndexes ?? []) {
    const cols = idx.columns.map((c) => quoteIdent(c, 'sqlite')).join(', ');
    stmts.push(
      `CREATE ${idx.unique ? 'UNIQUE ' : ''}INDEX ${qSchema}.${quoteIdent(idx.name, 'sqlite')} ON ${quoteIdent(finalName, 'sqlite')} (${cols});`,
    );
  }

  stmts.push(`PRAGMA ${qSchema}.foreign_key_check;`, 'COMMIT;', 'PRAGMA foreign_keys = ON;');
  return stmts;
}
