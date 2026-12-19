/**
 * Global Object Search & Cross-Table Database Data Search Drawer.
 * Lazy-loaded via React.lazy. Pure Semantic v2 UI.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../Icon';
import type { RelationalDriver } from '../../drivers/types';
import {
  aggregateDataSearchMatches,
  buildGlobalObjectSearchSql,
  buildTableDataSearchSql,
  parseGlobalObjectSearchRows,
  searchCachedSchemaObjects,
  type CachedSchemaObjectsSlice,
  type DataSearchTableSummary,
  type GlobalObjectSearchHit,
  type SearchableObjectKind,
} from '../../sql/databaseSearch';
import {
  engineToSqlDialect,
  isRelationalDriver,
  schemaCacheKey,
} from '../sessionManager';
import { DrawerShell, EmptyBox, Spacer, StatusBanner } from '../semanticKit';
import type { ActiveSession } from '../types';

export interface GlobalSearchDrawerProps {
  session: ActiveSession;
  initialTab?: 'objects' | 'data';
  t: (key: string, vars?: Record<string, string | number>) => string;
  onJumpToTable: (opts: {
    database: string;
    schema: string;
    table: string;
    whereClause?: string;
  }) => void;
  onJumpToStructure?: (opts: {
    database: string;
    schema: string;
    table: string;
  }) => void;
  onOpenSqlInQuery?: (sql: string, title?: string) => void;
  onClose: () => void;
}

export function GlobalSearchDrawer({
  session,
  initialTab = 'objects',
  t,
  onJumpToTable,
  onJumpToStructure,
  onOpenSqlInQuery,
  onClose,
}: GlobalSearchDrawerProps) {
  const dialect = engineToSqlDialect(session.connection.engine);
  const db = session.activeDatabase;
  const activeSchema = session.activeSchema || session.schemas[0]?.name || 'main';

  const [tab, setTab] = useState<'objects' | 'data'>(initialTab);
  const [term, setTerm] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | SearchableObjectKind>('all');
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Object Search state
  const [objectHits, setObjectHits] = useState<GlobalObjectSearchHit[]>([]);

  // Data Search state
  const [availableTables, setAvailableTables] = useState<string[]>([]);
  const [selectedTables, setSelectedTables] = useState<string[]>([]);
  const [perTableLimit, setPerTableLimit] = useState(20);
  const [dataResults, setDataResults] = useState<DataSearchTableSummary[]>([]);
  const [scannedCount, setScannedCount] = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  useEffect(() => {
    if (!isRelationalDriver(session.driver)) return;
    const cache = session.objectsBySchema[schemaCacheKey(db, activeSchema)];
    if (cache && cache.tables.length > 0) {
      const names = cache.tables.map((tb) => tb.name);
      setAvailableTables(names);
      setSelectedTables(names.slice(0, 15));
      return;
    }
    let cancelled = false;
    void (session.driver as RelationalDriver)
      .listTables(db, activeSchema)
      .then((list) => {
        if (cancelled) return;
        const names = list.map((tb) => tb.name);
        setAvailableTables(names);
        setSelectedTables(names.slice(0, 15));
      })
      .catch(() => {
        if (!cancelled) setAvailableTables([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSchema, db, session.driver, session.objectsBySchema]);

  const cachedSlices = useMemo<CachedSchemaObjectsSlice[]>(() => {
    const out: CachedSchemaObjectsSlice[] = [];
    for (const [key, slice] of Object.entries(session.objectsBySchema)) {
      const [, sch] = key.split('::');
      out.push({
        schema: sch || activeSchema,
        tables: slice.tables,
        views: slice.views,
        routines: slice.routines,
        structures: slice.structures,
      });
    }
    return out;
  }, [activeSchema, session.objectsBySchema]);

  const runObjectSearch = useCallback(async () => {
    const q = term.trim();
    if (!q) {
      setObjectHits([]);
      return;
    }
    setSearching(true);
    setError(null);
    try {
      let catalogHits: GlobalObjectSearchHit[] = [];
      if (isRelationalDriver(session.driver)) {
        const sql = buildGlobalObjectSearchSql({
          dialect,
          database: db,
          term: q,
          limit: 250,
        });
        if (sql) {
          try {
            const res = await (session.driver as RelationalDriver).query(sql, { maxRows: 250 });
            if (res.results[0]) {
              catalogHits = parseGlobalObjectSearchRows(res.results[0], q);
            }
          } catch {
            // Fall back to cached metadata
          }
        }
      }
      if (catalogHits.length > 0) {
        setObjectHits(catalogHits);
      } else {
        setObjectHits(searchCachedSchemaObjects(cachedSlices, q, 250));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  }, [cachedSlices, db, dialect, session.driver, term]);

  const runDataSearch = useCallback(async () => {
    const q = term.trim();
    if (!q || !isRelationalDriver(session.driver) || selectedTables.length === 0) return;

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    setSearching(true);
    setError(null);
    setDataResults([]);
    setScannedCount(0);

    const drv = session.driver as RelationalDriver;
    const cache = session.objectsBySchema[schemaCacheKey(db, activeSchema)];
    const out: DataSearchTableSummary[] = [];

    for (let i = 0; i < selectedTables.length; i += 1) {
      if (ctrl.signal.aborted) break;
      const tbl = selectedTables[i];
      setScannedCount(i + 1);
      try {
        const struct =
          cache?.structures[tbl] ??
          (await drv.getTableStructure(db, activeSchema, tbl));
        const built = buildTableDataSearchSql({
          dialect,
          schema: activeSchema,
          tableName: tbl,
          columns: struct.columns,
          term: q,
          limit: perTableLimit,
        });
        if (!built) continue;
        const res = await drv.query(built.sql, { maxRows: perTableLimit, signal: ctrl.signal });
        if (ctrl.signal.aborted) break;
        const rs = res.results[0];
        if (!rs || rs.rows.length === 0) continue;
        const summary = aggregateDataSearchMatches({
          dialect,
          schema: activeSchema,
          tableName: tbl,
          schemaColumns: struct.columns,
          result: rs,
          term: q,
        });
        if (summary.matches.length > 0) {
          out.push(summary);
          setDataResults([...out]);
        }
      } catch (err) {
        if (ctrl.signal.aborted) break;
        out.push({
          schema: activeSchema,
          tableName: tbl,
          matches: [],
          error: err instanceof Error ? err.message : String(err),
        });
        setDataResults([...out]);
      }
    }
    setSearching(false);
  }, [activeSchema, db, dialect, perTableLimit, selectedTables, session.driver, session.objectsBySchema, term]);

  const handleSearch = useCallback(() => {
    if (tab === 'objects') void runObjectSearch();
    else void runDataSearch();
  }, [runDataSearch, runObjectSearch, tab]);

  const visibleObjectHits = useMemo(
    () => (kindFilter === 'all' ? objectHits : objectHits.filter((h) => h.objectKind === kindFilter)),
    [kindFilter, objectHits],
  );

  const totalDataMatches = useMemo(
    () => dataResults.reduce((acc, item) => acc + item.matches.length, 0),
    [dataResults],
  );

  const tabItems = useMemo(
    () => [
      { id: 'objects', label: t('Object & Schema Search') },
      { id: 'data', label: t('Cross-Table Data Search') },
    ],
    [t],
  );

  const perTableLimitOptions = useMemo(
    () => [
      { value: '10', label: '10 / table' },
      { value: '20', label: '20 / table' },
      { value: '50', label: '50 / table' },
    ],
    [],
  );

  return (
    <DrawerShell
      title={t('Global Database Search')}
      subtitle={`${session.connection.name} · ${db}`}
      icon="search"
      width={560}
      onClose={onClose}
      closeLabel={t('Close')}
    >
      {/* Tab Switcher */}
      <S.Tabs
        variant="pill"
        value={tab}
        items={tabItems}
        onChange={(id) => setTab(id as 'objects' | 'data')}
      />

      {/* Search Input Bar */}
      <S.Stack direction="row" align="center" gap={6}>
        <S.Input
          type="search"
          size="sm"
          placeholder={
            tab === 'objects'
              ? t('Search tables, views, columns, routines, comments...')
              : t('Search text or exact numbers across table rows...')
          }
          value={term}
          onChange={setTerm}
          onSubmit={handleSearch}
          layout={{ flex: 1, minWidth: 0 }}
        />
        {searching ? (
          <S.Button
            variant="destructive"
            size="sm"
            onClick={() => {
              abortRef.current?.abort();
              setSearching(false);
            }}
          >
            <Icon name="square" size={13} />
            {t('Stop')}
          </S.Button>
        ) : (
          <S.Button
            variant="primary"
            size="sm"
            icon="search"
            disabled={!term.trim()}
            onClick={handleSearch}
          >
            {t('Search')}
          </S.Button>
        )}
      </S.Stack>

      {error && <StatusBanner tone="danger" icon="alert-circle" message={error} />}

      {/* TAB 1: OBJECT SEARCH */}
      {tab === 'objects' && (
        <S.Stack direction="col" gap={10}>
          <S.Stack direction="row" align="center" gap={4} wrap>
            {(['all', 'table', 'view', 'column', 'routine'] as const).map((k) => (
              <S.Button
                key={k}
                variant={kindFilter === k ? 'secondary' : 'ghost'}
                active={kindFilter === k}
                size="xs"
                onClick={() => setKindFilter(k)}
              >
                {k.toUpperCase()}
              </S.Button>
            ))}
            <Spacer />
            <S.Badge tone="muted" variant="soft" size="xs">
              {`${visibleObjectHits.length} hits`}
            </S.Badge>
          </S.Stack>

          {visibleObjectHits.length > 0 ? (
            <S.Stack direction="col" gap={6}>
              {visibleObjectHits.map((hit, idx) => (
                <S.Box
                  key={`${hit.schema}.${hit.tableName}.${hit.columnName || ''}.${idx}`}
                  surface="subtle"
                  border="all"
                  radius="none"
                  layout={{ px: 10, py: 8 }}
                >
                  <S.Stack direction="row" align="center" gap={8}>
                    <S.Badge tone="primary" variant="soft" size="xs">
                      {hit.objectKind}
                    </S.Badge>
                    <S.Stack direction="col" gap={2} layout={{ flex: 1, minWidth: 0 }}>
                      <S.Text variant="mono" size="xs" weight="medium" truncate selectable>
                        {`${hit.schema ? `${hit.schema}.` : ''}${hit.tableName}${hit.columnName ? `.${hit.columnName}` : ''}`}
                      </S.Text>
                      {(hit.dataType || hit.comment) && (
                        <S.Text variant="caption" tone="muted" size="xs" truncate>
                          {[hit.dataType, hit.comment].filter(Boolean).join(' · ')}
                        </S.Text>
                      )}
                    </S.Stack>
                    {(hit.objectKind === 'table' ||
                      hit.objectKind === 'view' ||
                      hit.objectKind === 'column' ||
                      hit.objectKind === 'materialized_view') && (
                      <S.Stack direction="row" align="center" gap={4} layout={{ flexShrink: 0 }}>
                        <S.Button
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            onJumpToTable({
                              database: db,
                              schema: hit.schema || activeSchema,
                              table: hit.tableName,
                            })
                          }
                        >
                          {t('Data')}
                        </S.Button>
                        {onJumpToStructure && (
                          <S.Button
                            variant="ghost"
                            size="xs"
                            onClick={() =>
                              onJumpToStructure({
                                database: db,
                                schema: hit.schema || activeSchema,
                                table: hit.tableName,
                              })
                            }
                          >
                            {t('DDL')}
                          </S.Button>
                        )}
                      </S.Stack>
                    )}
                  </S.Stack>
                </S.Box>
              ))}
            </S.Stack>
          ) : (
            !searching && (
              <EmptyBox
                icon="search"
                title={term.trim() ? t('No matching schema objects.') : t('Object & Schema Search')}
                description={
                  term.trim()
                    ? undefined
                    : t('Enter a keyword to search objects across schemas.')
                }
              />
            )
          )}
        </S.Stack>
      )}

      {/* TAB 2: CROSS-TABLE DATA SEARCH */}
      {tab === 'data' && (
        <S.Stack direction="col" gap={10}>
          <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
            <S.Stack direction="col" gap={8}>
              <S.Stack direction="row" align="center" gap={6} wrap>
                <S.Text variant="h3" size="xs" weight="semibold">
                  {`${t('Tables to Scan')} (${selectedTables.length}/${availableTables.length})`}
                </S.Text>
                <Spacer />
                <S.Select
                  size="xs"
                  value={String(perTableLimit)}
                  options={perTableLimitOptions}
                  onChange={(val) => setPerTableLimit(Number(val))}
                />
                <S.Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setSelectedTables([...availableTables])}
                >
                  {t('All')}
                </S.Button>
                <S.Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setSelectedTables([])}
                >
                  {t('None')}
                </S.Button>
              </S.Stack>

              <S.ScrollArea axis="y" layout={{ maxHeight: 110 }}>
                <S.Stack direction="row" align="center" gap={8} wrap>
                  {availableTables.map((tb) => (
                    <S.Checkbox
                      key={tb}
                      checked={selectedTables.includes(tb)}
                      label={tb}
                      onChange={() =>
                        setSelectedTables((cur) =>
                          cur.includes(tb) ? cur.filter((x) => x !== tb) : [...cur, tb],
                        )
                      }
                    />
                  ))}
                </S.Stack>
              </S.ScrollArea>
            </S.Stack>
          </S.Box>

          <S.Text variant="mono" size="xs" tone="muted">
            {searching
              ? `${t('Scanning')} ${scannedCount} / ${selectedTables.length}...`
              : `${totalDataMatches} ${t('matching rows across')} ${dataResults.filter((r) => r.matches.length > 0).length} ${t('tables')}`}
          </S.Text>

          <S.Stack direction="col" gap={8}>
            {dataResults.map((tblSummary) => (
              <S.Box
                key={tblSummary.tableName}
                surface="card"
                border="all"
                radius="none"
                layout={{ p: 10 }}
              >
                <S.Stack direction="col" gap={6}>
                  <S.Stack direction="row" align="center" gap={8}>
                    <S.Text variant="mono" size="sm" weight="semibold" truncate>
                      {tblSummary.tableName}
                    </S.Text>
                    <S.Badge
                      tone={tblSummary.error ? 'danger' : 'success'}
                      variant="soft"
                      size="xs"
                    >
                      {tblSummary.error ? 'ERR' : `${tblSummary.matches.length} hits`}
                    </S.Badge>
                    <Spacer />
                    {onOpenSqlInQuery && tblSummary.matches.length > 0 && (
                      <S.Button
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          onOpenSqlInQuery(
                            `SELECT * FROM ${tblSummary.tableName} WHERE ${tblSummary.matches[0].whereClause};`,
                            `Search ${tblSummary.tableName}`,
                          )
                        }
                      >
                        SQL
                      </S.Button>
                    )}
                  </S.Stack>

                  {tblSummary.error && (
                    <S.Text variant="caption" tone="danger" size="xs">
                      {tblSummary.error}
                    </S.Text>
                  )}

                  {tblSummary.matches.slice(0, 15).map((m, idx) => (
                    <S.Box
                      key={idx}
                      surface="subtle"
                      border="all"
                      radius="none"
                      layout={{ px: 8, py: 6 }}
                    >
                      <S.Stack direction="row" align="center" gap={8}>
                        <S.Stack direction="col" gap={2} layout={{ flex: 1, minWidth: 0 }}>
                          <S.Text variant="mono" size="xs" truncate selectable>
                            {m.matchedColumns
                              .map((col) => `${col}=${String(m.rowValues[col] ?? 'NULL')}`)
                              .join(' · ')}
                          </S.Text>
                          <S.Text variant="mono" size="xs" tone="muted" truncate selectable>
                            {m.whereClause}
                          </S.Text>
                        </S.Stack>
                        <S.Button
                          variant="secondary"
                          size="xs"
                          onClick={() =>
                            onJumpToTable({
                              database: db,
                              schema: m.schema,
                              table: m.tableName,
                              whereClause: m.whereClause,
                            })
                          }
                        >
                          <Icon name="arrow-right" size={12} />
                          {t('Open')}
                        </S.Button>
                      </S.Stack>
                    </S.Box>
                  ))}
                </S.Stack>
              </S.Box>
            ))}
          </S.Stack>
        </S.Stack>
      )}
    </DrawerShell>
  );
}

export default GlobalSearchDrawer;
