/**
 * Pure-TS ClickHouse HTTP/HTTPS Driver (100% browser-sandbox compatible).
 * Works over EITHER:
 * 1. `transport.httpRequest` (Netcatty `context.network.request` or fetch), OR
 * 2. Raw HTTP/1.1 over `ByteStream` (`transport.connect`), enabling seamless ClickHouse access
 *    over Vault SSH tunnels as well as direct TCP/TLS!
 */

import {
  buildAlterTableDdl,
  buildBatchMutations,
  buildCreateTableDdl,
  buildDropObjectSql,
  buildTruncateTableSql,
  isClickHouseNullableType,
  qualifiedTableName,
  quoteIdent,
} from './sqlDialect';
import { BufferedByteStream, concatBytes } from './streamBuffer';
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
  DictionarySummary,
  DropObjectKind,
  ExplainResult,
  HttpRequestOptions,
  HttpResponseData,
  MultiQueryResult,
  PartitionSummary,
  ProcessEntry,
  QueryOptions,
  QueryResultSet,
  RelationalDriver,
  RoutineSummary,
  SchemaDiffResult,
  SchemaErGraph,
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
import { parseClickHouseExplainText } from '../sql/explainParser';
import { diffSchemas as runSchemaDiff, generateSqlDump } from '../sql/schemaDiff';
import { splitSqlStatements } from '../sql/splitter';

const te = new TextEncoder();
const td = new TextDecoder('utf-8');

/**
 * Minimal HTTP/1.1 client over ByteStream supporting Content-Length and chunked transfer encoding.
 */
async function httpOverByteStream(
  transport: ByteStreamTransport,
  host: string,
  port: number,
  tls: boolean,
  req: HttpRequestOptions,
  tlsOpts?: { allowSelfSigned?: boolean; caPem?: string },
): Promise<HttpResponseData> {
  const url = new URL(req.url);
  const path = `${url.pathname}${url.search}`;
  const bodyBytes =
    req.body === undefined
      ? new Uint8Array(0)
      : typeof req.body === 'string'
        ? te.encode(req.body)
        : req.body;

  const rawStream = await transport.connect({
    host,
    port,
    tls,
    servername: host,
    allowSelfSigned: tlsOpts?.allowSelfSigned,
    caPem: tlsOpts?.caPem,
    timeoutMs: req.timeoutMs ?? 30000,
    signal: req.signal,
  });
  const bs = new BufferedByteStream(rawStream);

  try {
    const headerLines: string[] = [
      `${req.method} ${path} HTTP/1.1`,
      `Host: ${host}:${port}`,
      'Connection: close',
      `Content-Length: ${bodyBytes.length}`,
    ];
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (k.toLowerCase() === 'host' || k.toLowerCase() === 'content-length') continue;
      headerLines.push(`${k}: ${v}`);
    }
    headerLines.push('', '');
    const headBytes = te.encode(headerLines.join('\r\n'));
    await bs.write(bodyBytes.length > 0 ? concatBytes(headBytes, bodyBytes) : headBytes);

    const statusLine = td.decode(await bs.readLineCRLF());
    const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(statusLine);
    const status = statusMatch ? Number(statusMatch[1]) : 500;

    const headers: Record<string, string> = {};
    while (true) {
      const lineBytes = await bs.readLineCRLF();
      if (lineBytes.length === 0) break;
      const line = td.decode(lineBytes);
      const colon = line.indexOf(':');
      if (colon > 0) {
        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
    }

    let body: Uint8Array;
    if ((headers['transfer-encoding'] ?? '').toLowerCase().includes('chunked')) {
      const chunks: Uint8Array[] = [];
      while (true) {
        const sizeLine = td.decode(await bs.readLineCRLF()).trim();
        const semi = sizeLine.indexOf(';');
        const hex = semi >= 0 ? sizeLine.slice(0, semi) : sizeLine;
        const size = parseInt(hex, 16);
        if (!Number.isFinite(size) || size <= 0) {
          // Consume trailing CRLF
          await bs.readLineCRLF().catch(() => {});
          break;
        }
        chunks.push(await bs.readExact(size));
        await bs.readLineCRLF(); // trailing CRLF after chunk
      }
      body = concatBytes(...chunks);
    } else if (headers['content-length'] !== undefined) {
      const len = Number(headers['content-length']);
      body = len > 0 ? await bs.readExact(len) : new Uint8Array(0);
    } else {
      body = await bs.readAllToEof();
    }

    return { status, headers, body };
  } finally {
    await bs.close().catch(() => {});
  }
}

function hasExplicitFormat(sql: string): boolean {
  return /\bFORMAT\s+[A-Za-z0-9_]+\s*;?\s*$/i.test(sql.trim());
}

function returnsRowsSql(sql: string): boolean {
  const head = sql
    .replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '')
    .trim()
    .toUpperCase();
  return /^(SELECT|WITH|SHOW|DESCRIBE|DESC|EXPLAIN|EXISTS|CHECK)\b/.test(head);
}

export class ClickHouseDriver implements RelationalDriver {
  readonly engine = 'clickhouse' as const;
  readonly family = 'clickhouse' as const;

  private transport: ByteStreamTransport | null = null;
  private config: ConnectionConfig | null = null;
  private _connected = false;
  private _serverVersion = '';
  private _tlsActive = false;
  private activeQueryId: string | null = null;

  get connected(): boolean {
    return this._connected;
  }
  get inTransaction(): boolean {
    return false;
  }
  get serverVersion(): string {
    return this._serverVersion;
  }

  async connect(config: ConnectionConfig, transport?: ByteStreamTransport): Promise<ConnectionInfo> {
    if (!transport) throw new Error('ClickHouse driver requires a ByteStreamTransport');
    const started = performance.now();
    this.config = config;
    this.transport = transport;
    this._tlsActive = (config.tlsMode ?? 'disable') !== 'disable';
    this._connected = true;

    try {
      const res = await this.query('SELECT version()');
      this._serverVersion = String(res.results[0]?.rows[0]?.[0] ?? 'ClickHouse');
      return {
        engine: 'clickhouse',
        family: 'clickhouse',
        serverVersion: this._serverVersion,
        database: config.database || 'default',
        tlsActive: this._tlsActive,
        latencyMs: Math.round(performance.now() - started),
      };
    } catch (err) {
      this._connected = false;
      throw err;
    }
  }

  async testConnection(): Promise<TestConnectionResult> {
    const started = performance.now();
    try {
      const res = await this.query('SELECT version()');
      const ver = String(res.results[0]?.rows[0]?.[0] ?? this._serverVersion);
      return {
        ok: true,
        serverVersion: ver,
        latencyMs: Math.round(performance.now() - started),
        tlsActive: this._tlsActive,
      };
    } catch (err) {
      return {
        ok: false,
        serverVersion: this._serverVersion,
        latencyMs: Math.round(performance.now() - started),
        tlsActive: this._tlsActive,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async close(): Promise<void> {
    this._connected = false;
    this.activeQueryId = null;
  }

  async cancelQuery(): Promise<void> {
    if (!this.activeQueryId || !this._connected) return;
    const qid = this.activeQueryId.replaceAll("'", "''");
    await this.executeRaw(`KILL QUERY WHERE query_id = '${qid}' SYNC`, false).catch(() => {});
  }

  private async sendHttp(
    sql: string,
    extraParams: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<HttpResponseData> {
    if (!this.transport || !this.config) throw new Error('ClickHouse is not connected');
    const host = this.config.host ?? '127.0.0.1';
    const port = this.config.port ?? (this._tlsActive ? 8443 : 8123);
    const scheme = this._tlsActive ? 'https' : 'http';
    const pathPrefix = this.config.httpPath || '/';
    const url = new URL(`${scheme}://${host}:${port}${pathPrefix}`);
    if (this.config.database) url.searchParams.set('database', this.config.database);
    for (const [k, v] of Object.entries(extraParams)) {
      url.searchParams.set(k, v);
    }

    const headers: Record<string, string> = {
      'content-type': 'text/plain; charset=utf-8',
    };
    if (this.config.username) {
      headers['x-clickhouse-user'] = this.config.username;
      headers['x-clickhouse-key'] = this.config.password ?? '';
    }

    const req: HttpRequestOptions = {
      url: url.href,
      method: 'POST',
      headers,
      body: sql,
      timeoutMs: this.config.timeoutMs ?? 30000,
      signal,
    };

    // Prefer raw HTTP over ByteStream when sshTunnel is active or httpRequest isn't provided
    if (this.config.sshTunnel || !this.transport.httpRequest) {
      return httpOverByteStream(this.transport, host, port, this._tlsActive, req, {
        allowSelfSigned: this.config.allowSelfSigned,
        caPem: this.config.caPem,
      });
    }
    return this.transport.httpRequest(req);
  }

  private async executeRaw(
    sql: string,
    expectJsonCompact: boolean,
    options?: QueryOptions,
  ): Promise<QueryResultSet> {
    const started = performance.now();
    const queryId = `nc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    this.activeQueryId = queryId;
    const params: Record<string, string> = {
      query_id: queryId,
      output_format_json_quote_64bit_integers: '0',
    };
    if (options?.database) params.database = options.database;
    if (expectJsonCompact && !hasExplicitFormat(sql)) {
      params.default_format = 'JSONCompact';
    }
    if (options?.maxRows && expectJsonCompact) {
      params.max_result_rows = String(options.maxRows);
      params.result_overflow_mode = 'break';
    }

    try {
      const resp = await this.sendHttp(sql, params, options?.signal);
      const bodyText = td.decode(resp.body);
      if (resp.status >= 400 || resp.headers['x-clickhouse-exception-code']) {
        throw new Error(bodyText.trim() || `ClickHouse HTTP ${resp.status}`);
      }

      if (!bodyText.trim()) {
        return {
          sql,
          columns: [],
          rows: [],
          rowCount: 0,
          affectedRows: 0,
          executionMs: Math.round(performance.now() - started),
          truncated: false,
          commandTag: 'OK',
        };
      }

      // Check JSONCompact format
      if (expectJsonCompact && bodyText.trimStart().startsWith('{')) {
        try {
          const parsed = JSON.parse(bodyText) as {
            meta?: Array<{ name: string; type: string }>;
            data?: CellValue[][];
            rows?: number;
            rows_before_limit_at_least?: number;
          };
          if (Array.isArray(parsed.meta) && Array.isArray(parsed.data)) {
            const columns: ColumnMeta[] = parsed.meta.map((m) => ({
              name: m.name,
              dataType: m.type,
            }));
            return {
              sql,
              columns,
              rows: parsed.data,
              rowCount: parsed.data.length,
              affectedRows: 0,
              executionMs: Math.round(performance.now() - started),
              truncated: Boolean(options?.maxRows && parsed.data.length >= options.maxRows),
              commandTag: 'SELECT',
            };
          }
        } catch {
          // Fall through to JSONEachRow or raw text
        }
      }

      // Check JSONEachRow (NDJSON)
      const lines = bodyText.trim().split('\n').filter(Boolean);
      if (lines.length > 0 && lines[0].startsWith('{')) {
        try {
          const objs = lines.map((l) => JSON.parse(l) as Record<string, CellValue>);
          const colNames = Object.keys(objs[0]);
          const columns: ColumnMeta[] = colNames.map((name) => ({ name, dataType: 'String' }));
          const rows = objs.map((o) => colNames.map((c) => o[c] ?? null));
          return {
            sql,
            columns,
            rows,
            rowCount: rows.length,
            affectedRows: 0,
            executionMs: Math.round(performance.now() - started),
            truncated: false,
            commandTag: 'SELECT',
          };
        } catch {
          // Fall through to plain text
        }
      }

      return {
        sql,
        columns: [{ name: 'result', dataType: 'String' }],
        rows: lines.map((l) => [l]),
        rowCount: lines.length,
        affectedRows: 0,
        executionMs: Math.round(performance.now() - started),
        truncated: false,
        commandTag: 'OK',
      };
    } finally {
      if (this.activeQueryId === queryId) this.activeQueryId = null;
    }
  }

  async query(sql: string, options?: QueryOptions): Promise<MultiQueryResult> {
    if (!this._connected) throw new Error('ClickHouse is not connected');
    const totalStart = performance.now();
    const stmts = splitSqlStatements(sql, 'clickhouse');
    const statements = stmts.length > 0 ? stmts.map((s) => s.sql) : [sql];
    const results: QueryResultSet[] = [];
    for (const stmt of statements) {
      const expectJson = returnsRowsSql(stmt) && !hasExplicitFormat(stmt);
      results.push(await this.executeRaw(stmt, expectJson, options));
    }
    return {
      results,
      totalExecutionMs: Math.round(performance.now() - totalStart),
    };
  }

  async beginTransaction(): Promise<void> {
    throw new Error('Manual transactions are unsupported by the ClickHouse HTTP driver. Statements auto-commit.');
  }
  async commitTransaction(): Promise<void> { await this.beginTransaction(); }
  async rollbackTransaction(): Promise<void> { await this.beginTransaction(); }

  readonly supportsTransactions = false;

  async listDatabases(): Promise<DatabaseInfo[]> {
    const res = await this.query('SELECT name FROM system.databases ORDER BY name');
    return (res.results[0]?.rows ?? []).map((r) => ({ name: String(r[0]) }));
  }

  async listSchemas(db?: string): Promise<SchemaInfo[]> {
    if (db) return [{ name: db, isSystem: db === 'system' || db === 'INFORMATION_SCHEMA' }];
    const dbs = await this.listDatabases();
    return dbs.map((d) => ({
      name: d.name,
      isSystem: ['system', 'information_schema', 'INFORMATION_SCHEMA'].includes(d.name),
    }));
  }

  private resolveDb(db?: string, schema?: string): string {
    return db || schema || this.config?.database || 'default';
  }

  async listTables(db?: string, schema?: string): Promise<TableSummary[]> {
    const targetDb = this.resolveDb(db, schema);
    const esc = targetDb.replaceAll("'", "''");
    const res = await this.query(
      `SELECT name, engine, total_rows, total_bytes, comment
       FROM system.tables
       WHERE database = '${esc}' AND engine NOT IN ('View', 'MaterializedView', 'LiveView')
       ORDER BY name`,
    );
    return (res.results[0]?.rows ?? []).map((r) => ({
      name: String(r[0]),
      schema: targetDb,
      database: targetDb,
      kind: 'table',
      engine: r[1] ? String(r[1]) : undefined,
      rowCountEstimate: r[2] !== null ? Number(r[2]) : undefined,
      sizeBytes: r[3] !== null ? Number(r[3]) : undefined,
      comment: r[4] ? String(r[4]) : undefined,
    }));
  }

  async listViews(db?: string, schema?: string): Promise<ViewSummary[]> {
    const targetDb = this.resolveDb(db, schema);
    const esc = targetDb.replaceAll("'", "''");
    const res = await this.query(
      `SELECT name, engine, create_table_query, comment
       FROM system.tables
       WHERE database = '${esc}' AND engine IN ('View', 'MaterializedView', 'LiveView')
       ORDER BY name`,
    );
    return (res.results[0]?.rows ?? []).map((r) => ({
      name: String(r[0]),
      schema: targetDb,
      database: targetDb,
      isMaterialized: String(r[1]) === 'MaterializedView',
      definition: r[2] ? String(r[2]) : undefined,
      comment: r[3] ? String(r[3]) : undefined,
    }));
  }

  async listRoutines(db?: string, schema?: string): Promise<RoutineSummary[]> {
    const targetDb = this.resolveDb(db, schema);
    const res = await this.query(
      `SELECT name, create_query FROM system.functions WHERE origin = 'SQLUserDefined' ORDER BY name`,
    ).catch(() => null);
    return (res?.results[0]?.rows ?? []).map((r) => ({
      name: String(r[0]),
      schema: targetDb,
      database: targetDb,
      kind: 'function',
      definition: r[1] ? String(r[1]) : undefined,
    }));
  }

  async listTriggers(): Promise<TriggerSummary[]> {
    return [];
  }

  async listDictionaries(db?: string): Promise<DictionarySummary[]> {
    const targetDb = this.resolveDb(db);
    const esc = targetDb.replaceAll("'", "''");
    const res = await this.query(
      `SELECT name, database, type, status, source, element_count
       FROM system.dictionaries
       WHERE database = '${esc}'
       ORDER BY name`,
    ).catch(() => null);
    return (res?.results[0]?.rows ?? []).map((r) => ({
      name: String(r[0]),
      database: r[1] ? String(r[1]) : targetDb,
      type: r[2] ? String(r[2]) : undefined,
      status: r[3] ? String(r[3]) : undefined,
      source: r[4] ? String(r[4]) : undefined,
      elementCount: r[5] != null ? Number(r[5]) : undefined,
    }));
  }

  async listTablePartitions(db: string, schema: string, table: string): Promise<PartitionSummary[]> {
    const targetDb = this.resolveDb(db, schema);
    const escDb = targetDb.replaceAll("'", "''");
    const escTbl = table.replaceAll("'", "''");
    const res = await this.query(
      `SELECT partition, name, rows, bytes_on_disk, active
       FROM system.parts
       WHERE database = '${escDb}' AND table = '${escTbl}'
       ORDER BY partition, name
       LIMIT 200`,
    ).catch(() => null);
    return (res?.results[0]?.rows ?? []).map((r) => ({
      name: String(r[1] ?? r[0]),
      bound: String(r[0] ?? ''),
      rowCountEstimate: r[2] != null ? Number(r[2]) : undefined,
      sizeBytes: r[3] != null ? Number(r[3]) : undefined,
      active: Boolean(r[4]),
    }));
  }

  async refreshMaterializedView(db: string, schema: string, name: string): Promise<void> {
    const qName = qualifiedTableName(this.resolveDb(db, schema), schema, name, 'clickhouse');
    await this.query(`SYSTEM REFRESH VIEW ${qName}`);
  }

  async createDatabase(name: string): Promise<void> {
    await this.query(`CREATE DATABASE ${quoteIdent(name, 'clickhouse')}`);
  }

  async listProcesses(): Promise<ProcessEntry[]> {
    const res = await this.query(
      `SELECT query_id, user, address, current_database, elapsed, query
       FROM system.processes
       ORDER BY elapsed DESC
       LIMIT 200`,
    ).catch(() => null);
    return (res?.results[0]?.rows ?? []).map((r) => ({
      id: String(r[0]),
      user: String(r[1] ?? ''),
      host: String(r[2] ?? ''),
      database: String(r[3] ?? ''),
      command: 'QUERY',
      state: 'running',
      durationSec: r[4] != null ? Math.round(Number(r[4])) : 0,
      sql: r[5] ? String(r[5]) : '',
    }));
  }

  async killProcess(id: string): Promise<void> {
    const escId = id.replaceAll("'", "''");
    await this.query(`KILL QUERY WHERE query_id = '${escId}'`);
  }

  async getServerStatus(): Promise<ServerStatusSnapshot> {
    const [upRes, metRes, setRes] = await Promise.all([
      this.query('SELECT uptime()').catch(() => null),
      this.query('SELECT metric, value, description FROM system.metrics ORDER BY metric LIMIT 120').catch(() => null),
      this.query('SELECT name, value, description FROM system.settings ORDER BY name LIMIT 250').catch(() => null),
    ]);
    const metrics = (metRes?.results[0]?.rows ?? []).map((r) => ({
      key: String(r[0]),
      label: String(r[0]),
      value: String(r[1] ?? '0'),
      group: 'ClickHouse',
    }));
    const activeConn = Number(metrics.find((m) => m.key === 'Query')?.value ?? 0);
    return {
      engine: 'clickhouse',
      timestamp: Date.now(),
      uptimeSeconds: Number(upRes?.results[0]?.rows[0]?.[0] ?? 0),
      activeConnections: activeConn,
      totalConnections: Number(metrics.find((m) => m.key === 'TCPConnection')?.value ?? activeConn),
      metrics,
      variables: (setRes?.results[0]?.rows ?? []).map((r) => ({
        name: String(r[0]),
        value: String(r[1] ?? ''),
        description: r[2] ? String(r[2]) : undefined,
      })),
    };
  }

  async getTableStructure(db: string, schema: string, table: string): Promise<TableStructure> {
    const targetDb = this.resolveDb(db, schema);
    const escDb = targetDb.replaceAll("'", "''");
    const escTbl = table.replaceAll("'", "''");
    const qTable = qualifiedTableName(targetDb, targetDb, table, 'clickhouse');

    const [colsRes, ddlRes] = await Promise.all([
      this.query(
        `SELECT name, type, default_expression, is_in_primary_key, comment
         FROM system.columns
         WHERE database = '${escDb}' AND table = '${escTbl}'
         ORDER BY position`,
      ),
      this.query(`SHOW CREATE TABLE ${qTable}`).catch(() => null),
    ]);

    const columns: ColumnStructure[] = (colsRes.results[0]?.rows ?? []).map((r) => {
      const dataType = String(r[1]);
      return {
        name: String(r[0]),
        dataType,
        nullable: isClickHouseNullableType(dataType),
        defaultValue: r[2] ? String(r[2]) : null,
        isPrimaryKey: Number(r[3]) === 1,
        isAutoIncrement: false,
        comment: r[4] ? String(r[4]) : null,
      };
    });

    const createDdl = ddlRes?.results[0]?.rows[0]?.[0]
      ? String(ddlRes.results[0].rows[0][0]) + ';'
      : '';

    return {
      database: targetDb,
      schema: targetDb,
      table,
      columns,
      indexes: [],
      foreignKeys: [],
      checkConstraints: parseClickHouseCheckConstraints(createDdl),
      createDdl,
    };
  }

  async getSchemaErGraph(db: string, schema = ''): Promise<SchemaErGraph> {
    const targetDb = this.resolveDb(db, schema);
    const tables = await this.listTables(targetDb, targetDb);
    const erTables = [];
    for (const t of tables) {
      const s = await this.getTableStructure(targetDb, targetDb, t.name);
      erTables.push({ name: t.name, schema: targetDb, columns: s.columns });
    }
    return { database: targetDb, schema: targetDb, tables: erTables, edges: [] };
  }

  async browseTable(
    db: string,
    schema: string,
    table: string,
    options?: BrowseTableOptions,
  ): Promise<BrowseTableResult> {
    const targetDb = this.resolveDb(db, schema);
    const page = Math.max(1, options?.page ?? 1);
    const pageSize = Math.min(1000, Math.max(1, options?.pageSize ?? 50));
    const offset = (page - 1) * pageSize;
    const qTable = qualifiedTableName(targetDb, targetDb, table, 'clickhouse');

    const where = options?.whereClause?.trim() ? ` WHERE ${options.whereClause.trim()}` : '';
    const order = options?.sortBy
      ? ` ORDER BY ${quoteIdent(options.sortBy, 'clickhouse')} ${options.sortDir === 'desc' ? 'DESC' : 'ASC'}`
      : '';
    const dataSql = `SELECT * FROM ${qTable}${where}${order} LIMIT ${pageSize} OFFSET ${offset}`;
    const countSql = `SELECT count() FROM ${qTable}${where}`;

    const started = performance.now();
    const [dataRes, countRes] = await Promise.all([
      this.query(dataSql, { maxRows: pageSize, signal: options?.signal }),
      this.query(countSql, { maxRows: 1, signal: options?.signal }),
    ]);

    const rs = dataRes.results[0];
    const totalRows = Number(countRes.results[0]?.rows[0]?.[0] ?? rs?.rowCount ?? 0);
    return {
      database: targetDb,
      schema: targetDb,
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
    return buildBatchMutations('clickhouse', this.resolveDb(db, schema), schema, table, structure, changes);
  }

  async applyBatchMutations(sqlStatements: readonly string[]): Promise<BatchMutationApplyResult> {
    const started = performance.now();
    for (const stmt of sqlStatements) {
      await this.query(stmt);
    }
    return {
      applied: sqlStatements.length,
      affectedRows: sqlStatements.length,
      executionMs: Math.round(performance.now() - started),
    };
  }

  async explain(sql: string, _analyze = false): Promise<ExplainResult> {
    const res = await this.query(`EXPLAIN PLAN ${sql}`);
    const lines = (res.results[0]?.rows ?? []).map((r) => String(r[0] ?? ''));
    return parseClickHouseExplainText(lines);
  }

  generateAlterTableDdl(db: string, schema: string, table: string, diff: TableStructureDiff): string[] {
    return buildAlterTableDdl('clickhouse', this.resolveDb(db, schema), schema, table, diff);
  }

  generateCreateTableDdl(db: string, schema: string, spec: CreateTableSpec): string {
    return buildCreateTableDdl('clickhouse', this.resolveDb(db, schema), schema, spec);
  }

  async dropObject(
    db: string,
    schema: string,
    name: string,
    kind: DropObjectKind,
    cascade = false,
    tableName?: string,
  ): Promise<void> {
    await this.query(buildDropObjectSql('clickhouse', this.resolveDb(db, schema), schema, name, kind, cascade, tableName));
  }

  async truncateTable(db: string, schema: string, table: string, cascade = false): Promise<void> {
    await this.query(buildTruncateTableSql('clickhouse', this.resolveDb(db, schema), schema, table, cascade));
  }

  async dumpDatabaseSql(
    db: string,
    schema = '',
    tables?: string[],
    includeData = true,
  ): Promise<string> {
    const targetDb = this.resolveDb(db, schema);
    const list = tables ?? (await this.listTables(targetDb, targetDb)).map((t) => t.name);
    const dumpTables = [];
    for (const table of list) {
      const structure = await this.getTableStructure(targetDb, targetDb, table);
      let columns = structure.columns.map((c) => c.name);
      let rows: CellValue[][] = [];
      let truncated = false;
      if (includeData) {
        const qTable = qualifiedTableName(targetDb, targetDb, table, 'clickhouse');
        const res = await this.query(`SELECT * FROM ${qTable}`, { maxRows: 50000 });
        columns = res.results[0]?.columns.map((c) => c.name) ?? columns;
        rows = res.results[0]?.rows ?? [];
        truncated = Boolean(res.results[0]?.truncated) || rows.length >= 50000;
      }
      dumpTables.push({ structure, columns, rows, truncated, rowLimit: 50000 });
    }
    return generateSqlDump('clickhouse', targetDb, targetDb, dumpTables, includeData);
  }

  diffSchemas(leftSchema: SchemaSnapshot, rightSchema: SchemaSnapshot): SchemaDiffResult {
    return runSchemaDiff(leftSchema, rightSchema);
  }
}

function unquoteClickHouseIdent(token: string): string {
  if (token.startsWith('`') && token.endsWith('`')) {
    return token.slice(1, -1).replaceAll('``', '`').replaceAll('\\`', '`');
  }
  if (token.startsWith('"') && token.endsWith('"')) {
    return token.slice(1, -1).replaceAll('""', '"').replaceAll('\\"', '"');
  }
  return token;
}

/**
 * Extract table-level CHECK constraints from ClickHouse `SHOW CREATE TABLE` DDL.
 * ClickHouse formats these as `CONSTRAINT <name> CHECK <expr>` (often without outer
 * parentheses around simple expressions) inside the table's top-level `(...)` block.
 */
export function parseClickHouseCheckConstraints(createDdl: string): TableStructure['checkConstraints'] {
  if (!createDdl) return [];

  const len = createDdl.length;
  let i = 0;
  let depth = 0;
  let bracketDepth = 0;
  let itemStart = -1;
  const items: string[] = [];

  while (i < len) {
    const ch = createDdl[i];
    const next = i + 1 < len ? createDdl[i + 1] : '';

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && createDdl[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(createDdl[i] === '*' && createDdl[i + 1] === '/')) i++;
      if (i < len) i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i++;
      while (i < len) {
        if (createDdl[i] === '\\') {
          i += 2;
          continue;
        }
        if (createDdl[i] === q) {
          if (createDdl[i + 1] === q) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === '(') {
      depth++;
      if (depth === 1 && itemStart === -1) {
        itemStart = i + 1;
      }
      i++;
      continue;
    }
    if (ch === ')') {
      if (depth === 1 && bracketDepth === 0 && itemStart >= 0) {
        items.push(createDdl.slice(itemStart, i));
        break;
      }
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (ch === '[' && depth >= 1) {
      bracketDepth++;
      i++;
      continue;
    }
    if (ch === ']' && depth >= 1) {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i++;
      continue;
    }
    if (ch === ',' && depth === 1 && bracketDepth === 0 && itemStart >= 0) {
      items.push(createDdl.slice(itemStart, i));
      itemStart = i + 1;
      i++;
      continue;
    }
    i++;
  }

  const checks: TableStructure['checkConstraints'] = [];
  const leadRe =
    /^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*CONSTRAINT(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+(`(?:[^`\\]|\\.|``)*`|"(?:[^"\\]|\\.|"")*"|[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*)(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+CHECK\b/i;

  for (const rawItem of items) {
    const m = rawItem.match(leadRe);
    if (!m) continue;
    const name = unquoteClickHouseIdent(m[1]);
    const expression = rawItem.slice(m[0].length).trim();
    if (name && expression) {
      checks.push({ name, expression });
    }
  }
  return checks;
}
