/**
 * Row-by-Row Data Compare & Sync SQL Generator Tab.
 * Lazy-loaded via React.lazy. Pure Semantic v2 UI.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { PluginWorkbenchShortcut } from '@netcatty/plugin-sdk/semantic';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '../../Icon';
import type { CellValue, RelationalDriver } from '../../drivers/types';
import {
  compareTableData,
  generateDataSyncSql,
  type DataCompareResult,
} from '../../sql/dataCompare';
import {
  engineToMonacoLanguage,
  engineToSqlDialect,
  isRelationalDriver,
  schemaCacheKey,
} from '../sessionManager';
import { EmptyBox, Spacer, StatusBanner, Toolbar } from '../semanticKit';
import type { ActiveSession } from '../types';

export interface DataCompareTabProps {
  session: ActiveSession;
  sessions: Record<string, ActiveSession>;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onOpenSqlInQuery?: (sql: string, title?: string) => void;
  onSaveExportFile?: (opts: {
    title: string;
    defaultName: string;
    extension: string;
    filterName: string;
    data: string;
    encoding?: 'utf8' | 'base64';
  }) => Promise<void>;
  onNotify?: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

function formatCellShort(val: CellValue | undefined): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'object') return JSON.stringify(val);
  const s = String(val);
  return s.length > 60 ? `${s.slice(0, 60)}...` : s;
}

export function DataCompareTab({
  session,
  sessions,
  t,
  onOpenSqlInQuery,
  onSaveExportFile,
  onNotify,
  onShortcut,
}: DataCompareTabProps) {
  const relationalSessions = useMemo(
    () => Object.values(sessions).filter((s) => isRelationalDriver(s.driver)),
    [sessions],
  );

  const [srcConnId, setSrcConnId] = useState(session.connectionId);
  const [srcSchema, setSrcSchema] = useState(session.activeSchema || session.schemas[0]?.name || 'main');
  const [srcTable, setSrcTable] = useState('');
  const [srcTables, setSrcTables] = useState<string[]>([]);

  const [tgtConnId, setTgtConnId] = useState(session.connectionId);
  const [tgtSchema, setTgtSchema] = useState(session.activeSchema || session.schemas[0]?.name || 'main');
  const [tgtTable, setTgtTable] = useState('');
  const [tgtTables, setTgtTables] = useState<string[]>([]);

  const [rowLimit, setRowLimit] = useState(1000);
  const [availableColumns, setAvailableColumns] = useState<string[]>([]);
  const [keyColumns, setKeyColumns] = useState<string[]>([]);
  const [ignoredColumns, setIgnoredColumns] = useState<string[]>([]);
  const [looseEquality, setLooseEquality] = useState(true);

  const [diff, setDiff] = useState<DataCompareResult | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [filterKind, setFilterKind] = useState<'all' | 'added' | 'modified' | 'removed'>('all');
  const [direction, setDirection] = useState<'sourceToTarget' | 'targetToSource'>('sourceToTarget');
  const [includeInserts, setIncludeInserts] = useState(true);
  const [includeUpdates, setIncludeUpdates] = useState(true);
  const [includeDeletes, setIncludeDeletes] = useState(false);

  const [comparing, setComparing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const srcSession = sessions[srcConnId] ?? session;
  const tgtSession = sessions[tgtConnId] ?? session;
  const targetReadOnly = Boolean(tgtSession.connection.readOnly);
  const targetDialect = engineToSqlDialect(tgtSession.connection.engine);
  const targetMonacoLang = engineToMonacoLanguage(tgtSession.connection.engine);

  const loadTablesFor = useCallback(
    async (sess: ActiveSession, sch: string, setter: (names: string[]) => void) => {
      if (!isRelationalDriver(sess.driver)) {
        setter([]);
        return;
      }
      const cached = sess.objectsBySchema[schemaCacheKey(sess.activeDatabase, sch)];
      if (cached && cached.tables.length > 0) {
        setter(cached.tables.map((tb) => tb.name));
        return;
      }
      try {
        const list = await (sess.driver as RelationalDriver).listTables(sess.activeDatabase, sch);
        setter(list.map((tb) => tb.name));
      } catch {
        setter([]);
      }
    },
    [],
  );

  useEffect(() => {
    void loadTablesFor(srcSession, srcSchema, (names) => {
      setSrcTables(names);
      setSrcTable((cur) => (cur && names.includes(cur) ? cur : names[0] ?? ''));
    });
  }, [srcSession, srcSchema, loadTablesFor]);

  useEffect(() => {
    void loadTablesFor(tgtSession, tgtSchema, (names) => {
      setTgtTables(names);
      setTgtTable((cur) => (cur && names.includes(cur) ? cur : names.includes(srcTable) ? srcTable : names[0] ?? ''));
    });
  }, [tgtSession, tgtSchema, srcTable, loadTablesFor]);

  // Load column metadata for key selection when source table changes
  useEffect(() => {
    if (!srcTable || !isRelationalDriver(srcSession.driver)) return;
    let cancelled = false;
    void (srcSession.driver as RelationalDriver)
      .getTableStructure(srcSession.activeDatabase, srcSchema, srcTable)
      .then((struct) => {
        if (cancelled) return;
        const cols = struct.columns.map((c) => c.name);
        const pks = struct.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
        setAvailableColumns(cols);
        setKeyColumns(pks.length > 0 ? pks : cols.slice(0, 1));
        setIgnoredColumns([]);
      })
      .catch(() => {
        if (!cancelled) setAvailableColumns([]);
      });
    return () => {
      cancelled = true;
    };
  }, [srcSession, srcSchema, srcTable]);

  const handleRunCompare = useCallback(async () => {
    if (!srcTable || !tgtTable) return;
    if (!isRelationalDriver(srcSession.driver) || !isRelationalDriver(tgtSession.driver)) return;
    setComparing(true);
    setError(null);
    try {
      const [srcRes, tgtRes] = await Promise.all([
        (srcSession.driver as RelationalDriver).browseTable(
          srcSession.activeDatabase,
          srcSchema,
          srcTable,
          { page: 1, pageSize: rowLimit },
        ),
        (tgtSession.driver as RelationalDriver).browseTable(
          tgtSession.activeDatabase,
          tgtSchema,
          tgtTable,
          { page: 1, pageSize: rowLimit },
        ),
      ]);

      const srcColNames = srcRes.columns.map((c) => c.name);
      const tgtColSet = new Set(tgtRes.columns.map((c) => c.name));
      const sharedCols = srcColNames.filter((c) => tgtColSet.has(c));
      if (sharedCols.length === 0) {
        throw new Error(t('Source and target tables share no matching column names.'));
      }

      const srcIndices = sharedCols.map((c) => srcColNames.indexOf(c));
      const tgtColNames = tgtRes.columns.map((c) => c.name);
      const tgtIndices = sharedCols.map((c) => tgtColNames.indexOf(c));

      const projectedSrc = srcRes.rows.map((r) => srcIndices.map((idx) => r[idx] ?? null));
      const projectedTgt = tgtRes.rows.map((r) => tgtIndices.map((idx) => r[idx] ?? null));

      const result = compareTableData({
        columns: sharedCols,
        keyColumns: keyColumns.filter((k) => sharedCols.includes(k)),
        ignoredColumns: ignoredColumns.filter((c) => sharedCols.includes(c)),
        sourceRows: projectedSrc,
        targetRows: projectedTgt,
        sourceTotalRows: srcRes.totalRows,
        targetTotalRows: tgtRes.totalRows,
        rowLimit,
        looseTypeEquality: looseEquality,
      });

      setDiff(result);
      if (result.isPartialSample) {
        setIncludeDeletes(false);
        setSelectedKeys([
          ...result.added.map((r) => r.key),
          ...result.modified.map((r) => r.key),
        ]);
      } else {
        setSelectedKeys([
          ...result.added.map((r) => r.key),
          ...result.modified.map((r) => r.key),
          ...result.removed.map((r) => r.key),
        ]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setComparing(false);
    }
  }, [
    ignoredColumns,
    keyColumns,
    looseEquality,
    rowLimit,
    srcSchema,
    srcSession,
    srcTable,
    t,
    tgtSchema,
    tgtSession,
    tgtTable,
  ]);

  const syncPlan = useMemo(() => {
    if (!diff || !tgtTable) return null;
    const isReverse = direction === 'targetToSource';
    return generateDataSyncSql({
      dialect: isReverse ? engineToSqlDialect(srcSession.connection.engine) : targetDialect,
      tableName: isReverse ? srcTable : tgtTable,
      schema: isReverse ? srcSchema : tgtSchema,
      diff,
      selectedKeys,
      includeInserts,
      includeUpdates,
      includeDeletes,
      direction,
    });
  }, [
    diff,
    direction,
    includeDeletes,
    includeInserts,
    includeUpdates,
    selectedKeys,
    srcSchema,
    srcSession.connection.engine,
    srcTable,
    targetDialect,
    tgtSchema,
    tgtTable,
  ]);

  const handleApplySync = useCallback(async () => {
    if (!syncPlan || syncPlan.statements.length === 0) return;
    const destSess = direction === 'targetToSource' ? srcSession : tgtSession;
    if (destSess.connection.readOnly) {
      onNotify?.('warning', t('Target connection is in Read-Only mode.'));
      return;
    }
    if (!isRelationalDriver(destSess.driver)) return;
    setApplying(true);
    setError(null);
    try {
      const res = await (destSess.driver as RelationalDriver).applyBatchMutations(syncPlan.statements);
      onNotify?.('success', `${t('Data sync applied')}: ${res.applied} statements (${res.affectedRows} rows)`);
      await handleRunCompare();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      onNotify?.('error', msg);
    } finally {
      setApplying(false);
    }
  }, [direction, handleRunCompare, onNotify, srcSession, syncPlan, t, tgtSession]);

  const toggleRowKey = (key: string) => {
    setSelectedKeys((cur) => (cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key]));
  };

  const diffEntries = useMemo(() => {
    if (!diff) return [];
    const list: Array<{
      kind: 'added' | 'modified' | 'removed';
      key: string;
      keySummary: string;
      detail: string;
    }> = [];
    if (filterKind === 'all' || filterKind === 'added') {
      for (const r of diff.added) {
        list.push({
          kind: 'added',
          key: r.key,
          keySummary: diff.keyColumns.map((k) => `${k}=${formatCellShort(r.keyValues[k])}`).join(', '),
          detail: diff.columns.slice(0, 4).map((c) => `${c}: ${formatCellShort(r.values[c])}`).join(' · '),
        });
      }
    }
    if (filterKind === 'all' || filterKind === 'modified') {
      for (const r of diff.modified) {
        list.push({
          kind: 'modified',
          key: r.key,
          keySummary: diff.keyColumns.map((k) => `${k}=${formatCellShort(r.keyValues[k])}`).join(', '),
          detail: r.changes
            .map((ch) => `${ch.column}: ${formatCellShort(ch.target)} -> ${formatCellShort(ch.source)}`)
            .join(' · '),
        });
      }
    }
    if (filterKind === 'all' || filterKind === 'removed') {
      for (const r of diff.removed) {
        list.push({
          kind: 'removed',
          key: r.key,
          keySummary: diff.keyColumns.map((k) => `${k}=${formatCellShort(r.keyValues[k])}`).join(', '),
          detail: diff.columns.slice(0, 4).map((c) => `${c}: ${formatCellShort(r.values[c])}`).join(' · '),
        });
      }
    }
    return list;
  }, [diff, filterKind]);

  const sessionOptions = useMemo(
    () => relationalSessions.map((s) => ({ value: s.connectionId, label: s.connection.name })),
    [relationalSessions],
  );
  const srcTableOptions = useMemo(
    () => srcTables.map((tb) => ({ value: tb, label: tb })),
    [srcTables],
  );
  const tgtTableOptions = useMemo(
    () => tgtTables.map((tb) => ({ value: tb, label: tb })),
    [tgtTables],
  );
  const rowLimitOptions = useMemo(
    () => [
      { value: '500', label: '500 rows' },
      { value: '1000', label: '1,000 rows' },
      { value: '5000', label: '5,000 rows' },
      { value: '10000', label: '10,000 rows' },
    ],
    [],
  );
  const directionOptions = useMemo(
    () => [
      { value: 'sourceToTarget', label: t('Source -> Target') },
      { value: 'targetToSource', label: t('Target -> Source') },
    ],
    [t],
  );

  return (
    <S.Stack direction="col" layout={{ flex: 1, minHeight: 0, height: '100%', surface: 'background' }}>
      {/* Top Picker Toolbar */}
      <Toolbar wrap px={12} py={7} gap={8}>
        <S.Text variant="caption" tone="muted" weight="medium" size="xs">
          {t('Source')}
        </S.Text>
        <S.Select
          size="xs"
          value={srcSession.connectionId}
          options={sessionOptions}
          onChange={(val) => {
            const next = sessions[val];
            if (!next) return;
            setSrcConnId(next.connectionId);
            setSrcSchema(next.activeSchema || next.schemas[0]?.name || 'main');
            setDiff(null);
            setSelectedKeys([]);
          }}
        />
        <S.Select
          size="xs"
          value={srcTable}
          options={srcTableOptions}
          onChange={(val) => {
            setSrcTable(val);
            setDiff(null);
            setSelectedKeys([]);
          }}
        />

        <Icon name="arrow-right" size={13} />

        <S.Text variant="caption" tone="muted" weight="medium" size="xs">
          {t('Target')}
        </S.Text>
        <S.Select
          size="xs"
          value={tgtSession.connectionId}
          options={sessionOptions}
          onChange={(val) => {
            const next = sessions[val];
            if (!next) return;
            setTgtConnId(next.connectionId);
            setTgtSchema(next.activeSchema || next.schemas[0]?.name || 'main');
            setDiff(null);
            setSelectedKeys([]);
          }}
        />
        <S.Select
          size="xs"
          value={tgtTable}
          options={tgtTableOptions}
          onChange={(val) => {
            setTgtTable(val);
            setDiff(null);
            setSelectedKeys([]);
          }}
        />

        <S.Select
          size="xs"
          value={String(rowLimit)}
          options={rowLimitOptions}
          onChange={(val) => {
            setRowLimit(Number(val));
            setDiff(null);
            setSelectedKeys([]);
          }}
        />

        <Spacer />

        <S.Button
          variant="primary"
          size="xs"
          disabled={comparing || !srcTable || !tgtTable}
          loading={comparing}
          onClick={() => void handleRunCompare()}
        >
          {`▶ ${t('Compare Data')}`}
        </S.Button>
      </Toolbar>

      {/* Key Columns Bar */}
      {availableColumns.length > 0 && (
        <Toolbar wrap subtle={false} px={12} py={6} gap={8}>
          <S.Text variant="caption" tone="muted" weight="medium" size="xs">
            {`${t('Match Key Columns')}:`}
          </S.Text>
          <S.Stack direction="row" align="center" gap={8} wrap layout={{ flex: 1, minWidth: 0 }}>
            {availableColumns.map((col) => (
              <S.Checkbox
                key={col}
                checked={keyColumns.includes(col)}
                label={col}
                onChange={() =>
                  setKeyColumns((cur) => (cur.includes(col) ? cur.filter((c) => c !== col) : [...cur, col]))
                }
              />
            ))}
          </S.Stack>
          <S.Checkbox
            checked={looseEquality}
            label={t('Loose numeric/bool match')}
            onChange={(checked) => setLooseEquality(checked)}
          />
        </Toolbar>
      )}

      {error && (
        <S.Box layout={{ px: 14, pt: 10, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={error} />
        </S.Box>
      )}

      <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
        <S.Stack direction="col" gap={12} layout={{ p: 14 }}>
          {diff ? (
            <>
              {diff.isPartialSample && (
                <StatusBanner
                  tone="warning"
                  icon="alert-circle"
                  message={`Partial first-page sample (${diff.sourceSampledRows}${diff.sourceTotalRows !== undefined ? `/${diff.sourceTotalRows}` : ''} source rows, ${diff.targetSampledRows}${diff.targetTotalRows !== undefined ? `/${diff.targetTotalRows}` : ''} target rows): DELETE statements are disabled because keys past the page limit are not loaded.`}
                />
              )}

              {/* Summary Bar */}
              <S.Stack direction="row" align="center" gap={8} wrap>
                <S.Tabs
                  variant="pill"
                  value={filterKind}
                  items={[
                    {
                      id: 'all',
                      label: t('All'),
                      badge: diff.added.length + diff.modified.length + diff.removed.length,
                    },
                    { id: 'added', label: `+${diff.added.length} Added` },
                    { id: 'modified', label: `~${diff.modified.length} Modified` },
                    { id: 'removed', label: `-${diff.removed.length} Removed` },
                  ]}
                  onChange={(id) => setFilterKind(id as 'all' | 'added' | 'modified' | 'removed')}
                />
                <S.Badge tone="muted" variant="soft" size="xs">
                  {`= ${diff.unchangedCount} identical`}
                </S.Badge>
                <Spacer />
                <S.Button
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    setSelectedKeys([
                      ...diff.added.map((r) => r.key),
                      ...diff.modified.map((r) => r.key),
                      ...diff.removed.map((r) => r.key),
                    ])
                  }
                >
                  {t('Select All')}
                </S.Button>
                <S.Button variant="ghost" size="xs" onClick={() => setSelectedKeys([])}>
                  {t('Select None')}
                </S.Button>
              </S.Stack>

              {/* Row Diff Table */}
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Stack
                  direction="row"
                  align="center"
                  gap={8}
                  layout={{ px: 10, py: 6, surface: 'subtle', border: 'bottom' }}
                >
                  <S.Box layout={{ width: 24, flexShrink: 0 }} />
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 88, flexShrink: 0 }}>
                    {t('Status')}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 180, flexShrink: 0 }}>
                    {t('Key')}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1, minWidth: 0 }}>
                    {t('Changes')}
                  </S.Text>
                </S.Stack>

                <S.ScrollArea axis="y" layout={{ maxHeight: 280 }}>
                  {diffEntries.length === 0 ? (
                    <S.Box layout={{ p: 18 }}>
                      <S.Stack direction="row" justify="center">
                        <S.Text variant="caption" tone="muted" size="sm">
                          {t('No row differences found.')}
                        </S.Text>
                      </S.Stack>
                    </S.Box>
                  ) : (
                    <S.Stack direction="col">
                      {diffEntries.slice(0, 500).map((entry) => (
                        <S.Stack
                          key={`${entry.kind}:${entry.key}`}
                          direction="row"
                          align="center"
                          gap={8}
                          layout={{ px: 10, py: 6, border: 'bottom' }}
                        >
                          <S.Box layout={{ width: 24, flexShrink: 0 }}>
                            <S.Checkbox
                              checked={selectedKeys.includes(entry.key)}
                              onChange={() => toggleRowKey(entry.key)}
                            />
                          </S.Box>
                          <S.Box layout={{ width: 88, flexShrink: 0 }}>
                            <S.Badge
                              variant="soft"
                              size="xs"
                              tone={
                                entry.kind === 'added'
                                  ? 'success'
                                  : entry.kind === 'removed'
                                    ? 'danger'
                                    : 'warning'
                              }
                            >
                              {entry.kind.toUpperCase()}
                            </S.Badge>
                          </S.Box>
                          <S.Text
                            variant="mono"
                            size="xs"
                            truncate
                            selectable
                            layout={{ width: 180, flexShrink: 0 }}
                          >
                            {entry.keySummary}
                          </S.Text>
                          <S.Text
                            variant="mono"
                            size="xs"
                            tone="muted"
                            truncate
                            selectable
                            layout={{ flex: 1, minWidth: 0 }}
                          >
                            {entry.detail}
                          </S.Text>
                        </S.Stack>
                      ))}
                    </S.Stack>
                  )}
                </S.ScrollArea>
              </S.Box>

              {/* Sync SQL Options & Preview */}
              <S.Box surface="card" border="all" radius="none" layout={{ p: 12 }}>
                <S.Stack direction="col" gap={10}>
                  <S.Stack direction="row" align="center" gap={10} wrap>
                    <S.Text variant="h3" size="sm" weight="semibold">
                      {t('Sync SQL')}
                    </S.Text>
                    <S.Select
                      size="xs"
                      value={direction}
                      options={directionOptions}
                      onChange={(val) => setDirection(val as 'sourceToTarget' | 'targetToSource')}
                    />
                    <S.Checkbox
                      checked={includeInserts}
                      label={`INSERT (${syncPlan?.insertCount ?? 0})`}
                      onChange={(checked) => setIncludeInserts(checked)}
                    />
                    <S.Checkbox
                      checked={includeUpdates}
                      label={`UPDATE (${syncPlan?.updateCount ?? 0})`}
                      onChange={(checked) => setIncludeUpdates(checked)}
                    />
                    <S.Checkbox
                      checked={!diff.isPartialSample && includeDeletes}
                      disabled={diff.isPartialSample}
                      label={`DELETE (${syncPlan?.deleteCount ?? 0})`}
                      onChange={(checked) => setIncludeDeletes(checked)}
                    />
                    <Spacer />
                    {onOpenSqlInQuery && syncPlan?.sql && (
                      <S.Button
                        variant="ghost"
                        size="xs"
                        onClick={() => onOpenSqlInQuery(syncPlan.sql, `Sync ${tgtTable}`)}
                      >
                        {t('Open in Query')}
                      </S.Button>
                    )}
                    {onSaveExportFile && syncPlan?.sql && (
                      <S.Button
                        variant="secondary"
                        size="xs"
                        onClick={() =>
                          void onSaveExportFile({
                            title: t('Save Sync SQL'),
                            defaultName: `sync_${srcTable}_to_${tgtTable}.sql`,
                            extension: 'sql',
                            filterName: 'SQL Script',
                            data: syncPlan.sql,
                            encoding: 'utf8',
                          })
                        }
                      >
                        {t('Save .sql')}
                      </S.Button>
                    )}
                    <S.Button
                      variant="primary"
                      size="xs"
                      disabled={applying || targetReadOnly || !syncPlan || syncPlan.statements.length === 0}
                      loading={applying}
                      onClick={() => void handleApplySync()}
                    >
                      {t('Apply Sync')}
                    </S.Button>
                  </S.Stack>

                  <S.Box border="all" radius="none" overflow="hidden" layout={{ height: 220 }}>
                    <S.CodeEditor
                      value={syncPlan?.sql || '-- No sync statements selected.'}
                      language={targetMonacoLang}
                      readOnly
                      wordWrap="on"
                      height={220}
                      onShortcut={onShortcut}
                    />
                  </S.Box>
                </S.Stack>
              </S.Box>
            </>
          ) : (
            <EmptyBox
              icon="table"
              title={t('Compare Data')}
              description={t('Select Source and Target tables above, choose key columns, and click Compare Data to inspect row/cell diffs and generate Sync SQL.')}
            />
          )}
        </S.Stack>
      </S.ScrollArea>
    </S.Stack>
  );
}

export default DataCompareTab;
