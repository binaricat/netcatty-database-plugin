/**
 * Pure BI Dashboard Canvas Tab (`BiAnalyticsTab.tsx`).
 * Lazy-loaded via React.lazy in `DatabaseWorkbench.tsx` to keep initial `browser.js` lean (< 190 KB).
 *
 * All AI NL-to-SQL analysis lives natively in Catty Agent Chat; this tab is a calm,
 * focused multi-chart BI Dashboard for charts pinned from Catty Agent or SQL Query `Chart` tabs:
 * - Clean borderless header: BI Dashboard title, card count, Refresh All, Export MD, Export JSON, Ask Catty Agent
 * - Active cross-filter bar (clicking any bar/slice/point filters sibling cards & underlying DataGrid)
 * - 2-column responsive pinned-card grid with KPI strip, `<S.BiChart />` (10 chart types),
 *   visual encoding controls, per-card Refresh, inline SQL Inspector / Open in SQL Editor, and Remove
 * - Calm empty state routing users to Ask Catty Agent or New SQL Query
 */

import type { PluginContext } from '@netcatty/plugin-sdk';
import * as S from '@netcatty/plugin-sdk/semantic';
import type {
  PluginDataGridColumn,
  PluginWorkbenchShortcut,
} from '@netcatty/plugin-sdk/semantic';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../Icon';
import type { MongoDriver, QueryResultSet, RelationalDriver } from '../../drivers/types';
import {
  appendMongoSafeLimit,
  applyCrossFilter,
  buildBiChartProps,
  exportBiDashboardJson,
  exportBiReportMarkdown,
  flattenMongoDocsToResultSet,
  formatMongoBiQuery,
  parseMongoBiQuery,
  recommendChartConfig,
  validateBiReadOnlySql,
  type BiAnalysisCard,
  type BiChartConfig,
  type BiCrossFilter,
  type BiDatumClickDetail,
  type BiExportPngDetail,
  type BiExportSvgDetail,
} from '../../bi/index';
import { KpiTile, Spacer, StatusBanner, Toolbar } from '../semanticKit';
import {
  engineToMonacoLanguage,
  engineToSqlDialect,
  isMongoDriver,
  isRelationalDriver,
} from '../sessionManager';
import type { ActiveSession, BiAnalyticsTabState } from '../types';
import { BiChartControlsBar, BiChartView } from './BiChartView';

export interface BiAnalyticsTabProps {
  tab: BiAnalyticsTabState;
  session: ActiveSession;
  context: PluginContext;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdateTab: (patch: Partial<BiAnalyticsTabState>) => void;
  onPersistCards: (connectionId: string, cards: BiAnalysisCard[]) => void;
  onOpenSqlInQuery: (sql: string, title?: string) => void;
  onOpenAiSidebar?: (prompt?: string) => void;
  onNewSqlQuery?: () => void;
  onSaveExportFile: (opts: {
    title: string;
    defaultName: string;
    extension: string;
    filterName: string;
    data: string;
    encoding?: 'utf8' | 'base64';
  }) => Promise<void>;
  onNotify: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

export function BiAnalyticsTab({
  tab,
  session,
  context,
  t,
  onUpdateTab,
  onPersistCards,
  onOpenSqlInQuery,
  onOpenAiSidebar,
  onNewSqlQuery,
  onSaveExportFile,
  onNotify,
  onShortcut,
}: BiAnalyticsTabProps) {
  const isMongoSession = isMongoDriver(session.driver);
  const dialect = engineToSqlDialect(session.connection.engine);
  const monacoLanguage = isMongoSession ? 'json' : engineToMonacoLanguage(session.connection.engine);

  const [sqlInspectorCardId, setSqlInspectorCardId] = useState<string | null>(null);
  const cardsRef = useRef(tab.cards);
  cardsRef.current = tab.cards;

  const activeCard = useMemo(
    () => tab.cards.find((c) => c.id === tab.activeCardId) ?? tab.cards[0] ?? null,
    [tab.cards, tab.activeCardId],
  );

  const commitCards = useCallback(
    (nextCards: BiAnalysisCard[], extra?: Partial<BiAnalyticsTabState>) => {
      cardsRef.current = nextCards;
      onUpdateTab({ cards: nextCards, ...extra });
      onPersistCards(session.connectionId, nextCards);
    },
    [onPersistCards, onUpdateTab, session.connectionId],
  );

  // Execute any single card's SQL or MongoDB aggregation pipeline with strict read-only validation
  const executeCardSql = useCallback(
    async (cardId: string, sqlOverride?: string) => {
      const isRel = isRelationalDriver(session.driver);
      const isMongo = isMongoDriver(session.driver);
      if (!isRel && !isMongo) return;
      const target = cardsRef.current.find((c) => c.id === cardId);
      if (!target) return;
      const queryToRun = sqlOverride ?? target.sql;

      let safeQueryText = queryToRun;
      let parsedMongo: ReturnType<typeof parseMongoBiQuery> | null = null;

      if (isMongo) {
        try {
          parsedMongo = parseMongoBiQuery(queryToRun);
          safeQueryText = formatMongoBiQuery(parsedMongo);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          onUpdateTab({
            cards: cardsRef.current.map((c) =>
              c.id === cardId ? { ...c, loading: false, error: msg } : c,
            ),
          });
          return;
        }
      } else {
        const check = validateBiReadOnlySql(queryToRun, dialect);
        if (!check.ok) {
          const next = cardsRef.current.map((c) =>
            c.id === cardId ? { ...c, loading: false, error: check.reason } : c,
          );
          onUpdateTab({ cards: next });
          return;
        }
        safeQueryText = check.safeSql;
      }

      onUpdateTab({
        cards: cardsRef.current.map((c) =>
          c.id === cardId ? { ...c, loading: true, error: undefined, sql: safeQueryText } : c,
        ),
      });

      try {
        let result: QueryResultSet | undefined;
        if (isMongo && parsedMongo) {
          const started = performance.now();
          const targetDb = parsedMongo.database || tab.database || session.activeDatabase;
          const docs = await (session.driver as MongoDriver).aggregate(
            targetDb,
            parsedMongo.collection,
            appendMongoSafeLimit(parsedMongo.pipeline, 500),
          );
          result = flattenMongoDocsToResultSet(
            docs,
            Math.round(performance.now() - started),
            safeQueryText,
          );
        } else {
          const multi = await (session.driver as RelationalDriver).query(safeQueryText, { maxRows: 500 });
          result = multi.results[0];
        }
        if (!result) {
          throw new Error(t('Query returned 0 rows'));
        }
        const cur = cardsRef.current.find((c) => c.id === cardId) ?? target;
        const chartConfig =
          cur.chartConfig.xField && result.columns.some((col) => col.name === cur.chartConfig.xField)
            ? cur.chartConfig
            : recommendChartConfig(result);
        const built = buildBiChartProps(result, chartConfig, {
          title: cur.title,
          subtitle: cur.description,
        });

        const next = cardsRef.current.map((c) =>
          c.id === cardId
            ? {
                ...c,
                sql: safeQueryText,
                chartConfig,
                result,
                kpis: built.kpis,
                insights: c.insights.length > 0 ? c.insights : built.insights,
                loading: false,
                error: undefined,
                updatedAt: Date.now(),
              }
            : c,
        );
        commitCards(next);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        onUpdateTab({
          cards: cardsRef.current.map((c) =>
            c.id === cardId ? { ...c, loading: false, error: msg } : c,
          ),
        });
      }
    },
    [commitCards, dialect, onUpdateTab, session.activeDatabase, session.driver, t, tab.database],
  );

  // Hydrate persisted pinned cards that don't yet have runtime `result` loaded
  const hydratedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!isRelationalDriver(session.driver) && !isMongoDriver(session.driver)) return;
    const pending = tab.cards.filter((c) => !c.result && !c.loading && !c.error && !hydratedRef.current.has(c.id));
    if (pending.length === 0) return;
    for (const card of pending) {
      hydratedRef.current.add(card.id);
      void executeCardSql(card.id);
    }
  }, [tab.cards, session.driver, executeCardSql]);

  const updateCardConfig = useCallback(
    (cardId: string, patch: Partial<BiChartConfig>) => {
      const next = cardsRef.current.map((card) => {
        if (card.id !== cardId) return card;
        const chartConfig = { ...card.chartConfig, ...patch };
        if (!card.result) return { ...card, chartConfig, updatedAt: Date.now() };
        const built = buildBiChartProps(card.result, chartConfig, {
          title: card.title,
          subtitle: card.description,
        });
        return {
          ...card,
          chartConfig,
          kpis: built.kpis,
          updatedAt: Date.now(),
        };
      });
      commitCards(next, { crossFilter: null });
    },
    [commitCards],
  );

  const toggleSpanCard = useCallback(
    (cardId: string) => {
      const next = cardsRef.current.map((c) =>
        c.id === cardId ? { ...c, span: c.span === 2 ? (1 as const) : (2 as const) } : c,
      );
      commitCards(next);
    },
    [commitCards],
  );

  const deleteCard = useCallback(
    (cardId: string) => {
      const next = cardsRef.current.filter((c) => c.id !== cardId);
      const nextActive = tab.activeCardId === cardId ? (next[0]?.id ?? null) : tab.activeCardId;
      const nextFilter = tab.crossFilter?.sourceCardId === cardId ? null : tab.crossFilter;
      commitCards(next, { activeCardId: nextActive, crossFilter: nextFilter });
    },
    [commitCards, tab.activeCardId, tab.crossFilter],
  );

  const handleDatumClick = useCallback(
    (card: BiAnalysisCard, detail: BiDatumClickDetail) => {
      const col = card.chartConfig.xField;
      if (!col || !detail.category) return;
      const isSame =
        tab.crossFilter &&
        tab.crossFilter.sourceCardId === card.id &&
        tab.crossFilter.column === col &&
        tab.crossFilter.value === detail.category;

      const nextFilter: BiCrossFilter | null = isSame
        ? null
        : {
            sourceCardId: card.id,
            column: col,
            value: detail.category,
            seriesIndex: detail.seriesIndex,
            datumIndex: detail.datumIndex,
          };
      onUpdateTab({ activeCardId: card.id, crossFilter: nextFilter });
    },
    [onUpdateTab, tab.crossFilter],
  );

  const handleChartExportSvg = useCallback(
    async (detail: BiExportSvgDetail) => {
      if (detail.downloadedByHost) {
        onNotify('success', `${t('Exported')} ${detail.suggestedName}`);
        return;
      }
      if (!detail.svg) return;
      await onSaveExportFile({
        title: t('Export SVG'),
        defaultName: detail.suggestedName || 'chart.svg',
        extension: 'svg',
        filterName: 'SVG Image',
        data: detail.svg,
        encoding: 'utf8',
      });
    },
    [onNotify, onSaveExportFile, t],
  );

  const handleChartExportPng = useCallback(
    async (detail: BiExportPngDetail) => {
      if (detail.downloadedByHost) {
        onNotify('success', `${t('Exported')} ${detail.suggestedName}`);
        return;
      }
      if (!detail.dataUrl) return;
      const base64 = detail.dataUrl.replace(/^data:image\/png;base64,/, '');
      await onSaveExportFile({
        title: t('Export PNG'),
        defaultName: detail.suggestedName || 'chart.png',
        extension: 'png',
        filterName: 'PNG Image',
        data: base64,
        encoding: 'base64',
      });
    },
    [onNotify, onSaveExportFile, t],
  );

  const handleExportReport = useCallback(
    async (format: 'markdown' | 'json') => {
      if (tab.cards.length === 0) {
        onNotify('warning', t('No charts to export yet.'));
        return;
      }
      const slug = (session.connection.name || 'bi-dashboard').replace(/[^a-zA-Z0-9_-]+/g, '_').toLowerCase();
      if (format === 'markdown') {
        const md = exportBiReportMarkdown({
          connectionName: session.connection.name,
          database: tab.database || session.activeDatabase,
          cards: tab.cards,
          locale: context.environment.locale,
        });
        await onSaveExportFile({
          title: t('Export BI Report (Markdown)'),
          defaultName: `${slug}_bi_report.md`,
          extension: 'md',
          filterName: 'Markdown Report',
          data: md,
          encoding: 'utf8',
        });
      } else {
        const json = exportBiDashboardJson({
          connectionName: session.connection.name,
          database: tab.database || session.activeDatabase,
          cards: tab.cards,
        });
        await onSaveExportFile({
          title: t('Export BI Dashboard (JSON)'),
          defaultName: `${slug}_bi_dashboard.json`,
          extension: 'json',
          filterName: 'JSON File',
          data: json,
          encoding: 'utf8',
        });
      }
    },
    [context.environment.locale, onNotify, onSaveExportFile, session.activeDatabase, session.connection.name, t, tab.cards, tab.database],
  );

  const handleRefreshAll = useCallback(() => {
    for (const c of cardsRef.current) {
      void executeCardSql(c.id);
    }
  }, [executeCardSql]);

  // Underlying Data Grid for active card (with live cross-filter applied whenever column matches)
  const filteredResult: QueryResultSet | null = useMemo(() => {
    if (!activeCard?.result) return null;
    const activeFilter =
      tab.crossFilter &&
      activeCard.result.columns.some((c) => c.name === tab.crossFilter?.column)
        ? tab.crossFilter
        : null;
    return applyCrossFilter(activeCard.result, activeFilter);
  }, [activeCard, tab.crossFilter]);

  const gridColumns: PluginDataGridColumn[] = useMemo(() => {
    if (!filteredResult) return [];
    return filteredResult.columns.map((c) => ({
      name: c.name,
      type: c.dataType,
      primaryKey: c.isPrimaryKey,
      nullable: c.nullable,
      sortable: true,
    }));
  }, [filteredResult]);

  const anyLoading = tab.cards.some((c) => c.loading);

  // Arrange cards into rows: full-width (span === 2 or single card) vs 2-column paired rows
  const cardRows = useMemo(() => {
    const rows: Array<{ full: boolean; cards: BiAnalysisCard[] }> = [];
    let pendingHalf: BiAnalysisCard[] = [];
    const flushHalf = () => {
      if (pendingHalf.length > 0) {
        rows.push({ full: false, cards: pendingHalf });
        pendingHalf = [];
      }
    };
    for (const card of tab.cards) {
      if (tab.cards.length === 1 || card.span === 2) {
        flushHalf();
        rows.push({ full: true, cards: [card] });
      } else {
        pendingHalf.push(card);
        if (pendingHalf.length === 2) {
          flushHalf();
        }
      }
    }
    flushHalf();
    return rows;
  }, [tab.cards]);

  const renderCard = (card: BiAnalysisCard) => {
    const isSourceOfFilter = Boolean(tab.crossFilter && tab.crossFilter.sourceCardId === card.id);
    const siblingMatchesFilter = Boolean(
      tab.crossFilter &&
        !isSourceOfFilter &&
        card.result?.columns.some((col) => col.name === tab.crossFilter?.column),
    );
    const effectiveResult =
      card.result && siblingMatchesFilter && tab.crossFilter
        ? applyCrossFilter(card.result, tab.crossFilter)
        : card.result;

    const cardFilter = isSourceOfFilter && tab.crossFilter
      ? {
          seriesIndex: tab.crossFilter.seriesIndex,
          datumIndex: tab.crossFilter.datumIndex,
          category: tab.crossFilter.value,
        }
      : null;

    const built = effectiveResult
      ? buildBiChartProps(effectiveResult, card.chartConfig, {
          height: tab.cards.length === 1 || card.span === 2 ? 300 : 250,
          activeFilter: cardFilter,
          emptyText: t('Query returned 0 rows'),
        })
      : null;

    const inspectingSql = sqlInspectorCardId === card.id;
    const cardKpis = built?.kpis ?? card.kpis;
    const isSelected = activeCard?.id === card.id;

    return (
      <S.Card
        key={card.id}
        padding={12}
        interactive
        selected={isSelected}
        onClick={() => {
          if (tab.activeCardId !== card.id) {
            onUpdateTab({ activeCardId: card.id });
          }
        }}
      >
        <S.Stack direction="col" gap={10} layout={{ minWidth: 0 }}>
          {/* Card Header */}
          <S.Stack direction="row" align="center" gap={8}>
            <S.Stack direction="col" gap={2} layout={{ flex: 1, minWidth: 0 }}>
              <S.Text variant="h3" size="sm" weight="semibold" truncate>
                {card.title}
              </S.Text>
              {card.description && (
                <S.Text variant="caption" tone="muted" size="xs" truncate>
                  {card.description}
                </S.Text>
              )}
            </S.Stack>

            <S.Stack direction="row" align="center" gap={4} layout={{ flexShrink: 0 }}>
              {siblingMatchesFilter && (
                <S.Badge tone="primary" variant="soft" size="xs">
                  {t('Filtered')}
                </S.Badge>
              )}
              {tab.cards.length > 1 && (
                <S.Button
                  variant="ghost"
                  size="xs"
                  title={t('Toggle card width')}
                  onClick={() => toggleSpanCard(card.id)}
                >
                  {card.span === 2 ? '2×' : '1×'}
                </S.Button>
              )}
              <S.Button
                variant={inspectingSql ? 'secondary' : 'ghost'}
                size="xs"
                onClick={() => setSqlInspectorCardId(inspectingSql ? null : card.id)}
              >
                {isMongoSession ? t('Pipeline') : 'SQL'}
              </S.Button>
              <S.Button
                variant="ghost"
                size="xs"
                title={t('Refresh')}
                disabled={card.loading}
                onClick={() => void executeCardSql(card.id)}
              >
                <Icon name={card.loading ? 'loader' : 'refresh'} size={13} />
              </S.Button>
              <S.Button
                variant="ghost"
                size="xs"
                title={t('Unpin from Dashboard')}
                onClick={() => deleteCard(card.id)}
              >
                <Icon name="x" size={13} />
              </S.Button>
            </S.Stack>
          </S.Stack>

          {/* Card KPI Strip */}
          {cardKpis.length > 0 && (
            <S.Stack direction="row" gap={8} wrap>
              {cardKpis.slice(0, 4).map((kpi) => (
                <KpiTile
                  key={kpi.id}
                  label={kpi.label}
                  value={kpi.formattedValue}
                  sub={kpi.subtext}
                  tone={
                    kpi.tone === 'positive'
                      ? 'success'
                      : kpi.tone === 'negative'
                        ? 'danger'
                        : 'default'
                  }
                />
              ))}
            </S.Stack>
          )}

          {/* Chart Visual Encoding Controls */}
          {card.result && card.result.columns.length > 0 && (
            <BiChartControlsBar
              config={card.chartConfig}
              columns={card.result.columns}
              compact
              t={t}
              onChange={(patch) => updateCardConfig(card.id, patch)}
            />
          )}

          {/* Inline SQL / Pipeline Inspector */}
          {inspectingSql && (
            <S.Box surface="subtle" border="all" radius="none" layout={{ p: 8 }}>
              <S.Stack direction="col" gap={8}>
                <S.Box border="all" radius="none" overflow="hidden" layout={{ height: 110 }}>
                  <S.CodeEditor
                    value={card.sql}
                    language={monacoLanguage}
                    height={110}
                    lineNumbers="off"
                    wordWrap="on"
                    onChange={({ value }) => {
                      const next = cardsRef.current.map((c) => (c.id === card.id ? { ...c, sql: value } : c));
                      onUpdateTab({ cards: next });
                    }}
                    onExecute={({ value }) => void executeCardSql(card.id, value)}
                    onShortcut={onShortcut}
                  />
                </S.Box>
                <S.Stack direction="row" align="center" gap={6}>
                  <S.Button
                    variant="primary"
                    size="xs"
                    disabled={card.loading}
                    loading={card.loading}
                    onClick={() => void executeCardSql(card.id)}
                  >
                    {`▶ ${isMongoSession ? t('Re-run Pipeline') : t('Re-run SQL')}`}
                  </S.Button>
                  {!isMongoSession && (
                    <S.Button
                      variant="ghost"
                      size="xs"
                      onClick={() => onOpenSqlInQuery(card.sql, card.title)}
                    >
                      <Icon name="file-code" size={12} />
                      {t('Open in SQL Editor')}
                    </S.Button>
                  )}
                </S.Stack>
              </S.Stack>
            </S.Box>
          )}

          {/* Chart Surface / Loading / Error */}
          {card.error ? (
            <StatusBanner tone="danger" icon="alert-circle" message={card.error} />
          ) : card.loading ? (
            <S.Stack direction="row" align="center" justify="center" gap={8} layout={{ py: 32 }}>
              <Icon name="loader" size={14} />
              <S.Text variant="caption" tone="muted" size="sm">
                {t('Executing query...')}
              </S.Text>
            </S.Stack>
          ) : built ? (
            <S.Box layout={{ width: '100%' }}>
              <BiChartView
                {...built.props}
                ariaLabel={card.title}
                onDatumClick={(detail) => handleDatumClick(card, detail)}
                onExportSvg={(detail) => void handleChartExportSvg(detail)}
                onExportPng={(detail) => void handleChartExportPng(detail)}
                onShortcut={onShortcut}
              />
            </S.Box>
          ) : (
            <S.Stack direction="row" align="center" justify="center" layout={{ py: 32 }}>
              <S.Text variant="caption" tone="muted" size="sm">
                {t('No results')}
              </S.Text>
            </S.Stack>
          )}

          {/* Executive Insights */}
          {card.insights.length > 0 && (
            <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
              <S.Stack direction="col" gap={6}>
                <S.Text variant="caption" tone="muted" weight="semibold" size="xs">
                  {t('Executive Insights')}
                </S.Text>
                <S.Stack direction="col" gap={4}>
                  {card.insights.map((bullet, i) => (
                    <S.Stack key={i} direction="row" align="start" gap={6}>
                      <S.Text variant="caption" tone="primary" size="xs">
                        •
                      </S.Text>
                      <S.Text variant="caption" size="xs" selectable layout={{ flex: 1, minWidth: 0 }}>
                        {bullet}
                      </S.Text>
                    </S.Stack>
                  ))}
                </S.Stack>
              </S.Stack>
            </S.Box>
          )}
        </S.Stack>
      </S.Card>
    );
  };

  return (
    <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}>
      {/* Minimal Borderless BI Dashboard Header */}
      <Toolbar>
        <S.Stack direction="row" align="center" gap={8}>
          <Icon name="bar-chart-2" size={15} />
          <S.Text variant="h3" size="md" weight="semibold">
            {t('BI Dashboard')}
          </S.Text>
          <S.Badge tone="muted" variant="soft" size="xs">
            {String(tab.cards.length)}
          </S.Badge>
          {tab.crossFilter && (
            <S.Button
              variant="outline"
              size="xs"
              title={t('Click to clear cross-filter')}
              onClick={() => onUpdateTab({ crossFilter: null })}
            >
              <S.Text variant="mono" size="xs" tone="primary">
                {`${t('Filtered')}: ${tab.crossFilter.column} = "${tab.crossFilter.value}"`}
              </S.Text>
              <Icon name="x" size={12} />
            </S.Button>
          )}
        </S.Stack>

        <Spacer />

        <S.Stack direction="row" align="center" gap={6}>
          <S.Button
            variant="ghost"
            size="sm"
            disabled={tab.cards.length === 0 || anyLoading}
            onClick={handleRefreshAll}
          >
            <Icon name={anyLoading ? 'loader' : 'refresh'} size={13} />
            {t('Refresh All')}
          </S.Button>
          <S.Button
            variant="ghost"
            size="sm"
            disabled={tab.cards.length === 0}
            onClick={() => void handleExportReport('markdown')}
          >
            {t('Export MD')}
          </S.Button>
          <S.Button
            variant="ghost"
            size="sm"
            disabled={tab.cards.length === 0}
            onClick={() => void handleExportReport('json')}
          >
            {t('Export JSON')}
          </S.Button>
          {onOpenAiSidebar && (
            <S.Button
              variant="secondary"
              size="sm"
              onClick={() => onOpenAiSidebar()}
            >
              <Icon name="sparkles" size={13} />
              {t('Ask Catty Agent')}
            </S.Button>
          )}
        </S.Stack>
      </Toolbar>

      {tab.pipelineError && (
        <S.Box layout={{ px: 12, pt: 8, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={tab.pipelineError} />
        </S.Box>
      )}

      {/* Empty State OR 2-Column Pinned Dashboard + Cross-Filtered DataGrid */}
      {tab.cards.length === 0 ? (
        <S.Stack
          direction="col"
          align="center"
          justify="center"
          gap={12}
          layout={{ flex: 1, p: 24, minHeight: 200 }}
        >
          <S.Box surface="subtle" border="all" radius="none" layout={{ p: 12 }}>
            <Icon name="bar-chart-2" size={22} />
          </S.Box>
          <S.Text variant="h2" size="lg" weight="semibold">
            {t('BI Dashboard')}
          </S.Text>
          <S.Text variant="body" tone="muted" size="sm">
            {t('Pin any chart from Catty Agent Chat or the SQL Query Chart tab to build a live, cross-filterable dashboard.')}
          </S.Text>
          <S.Stack direction="row" align="center" gap={8} layout={{ pt: 4 }}>
            {onOpenAiSidebar && (
              <S.Button variant="primary" size="sm" icon="sparkles" onClick={() => onOpenAiSidebar()}>
                {t('Ask Catty Agent')}
              </S.Button>
            )}
            <S.Button
              variant="secondary"
              size="sm"
              onClick={() => (onNewSqlQuery ? onNewSqlQuery() : onOpenSqlInQuery(''))}
            >
              <Icon name="file-code" size={13} />
              {t('New SQL Query')}
            </S.Button>
          </S.Stack>
        </S.Stack>
      ) : (
        <S.SplitPane
          direction="vertical"
          initialSize={440}
          minSize={200}
          maxSize={780}
          layout={{ flex: 1, minHeight: 0 }}
        >
          {/* Top Pane: Dashboard Cards */}
          <S.ScrollArea axis="y" layout={{ flex: 1, height: '100%', minHeight: 0 }}>
            <S.Stack direction="col" gap={12} layout={{ p: 14 }}>
              {cardRows.map((row, rowIndex) =>
                row.full ? (
                  <S.Box key={row.cards[0].id} layout={{ width: '100%' }}>
                    {renderCard(row.cards[0])}
                  </S.Box>
                ) : (
                  <S.Grid key={`row-${rowIndex}`} columns={2} gap={12}>
                    {row.cards.map((card) => renderCard(card))}
                  </S.Grid>
                ),
              )}
            </S.Stack>
          </S.ScrollArea>

          {/* Bottom Pane: Selected Card Underlying Data + Live Cross-Filter Chip */}
          <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}>
            <Toolbar py={5}>
              <S.Stack direction="row" align="center" gap={6}>
                <Icon name="table" size={13} />
                <S.Text variant="body" size="sm" weight="medium">
                  {activeCard ? `${t('Data')}: ${activeCard.title}` : t('Underlying Data')}
                </S.Text>
                {filteredResult && (
                  <S.Badge tone="muted" variant="soft" size="xs">
                    {tab.crossFilter && activeCard?.result
                      ? `${filteredResult.rowCount}/${activeCard.result.rowCount}`
                      : String(filteredResult.rowCount)}
                  </S.Badge>
                )}
              </S.Stack>

              {tab.crossFilter && (
                <S.Button
                  variant="outline"
                  size="xs"
                  title={t('Click to clear cross-filter')}
                  onClick={() => onUpdateTab({ crossFilter: null })}
                >
                  <S.Text variant="mono" size="xs" tone="primary">
                    {`${t('Filtered')}: ${tab.crossFilter.column} = "${tab.crossFilter.value}"`}
                  </S.Text>
                  <Icon name="x" size={12} />
                </S.Button>
              )}

              <Spacer />

              {activeCard && !isMongoSession && (
                <S.Button
                  variant="ghost"
                  size="xs"
                  onClick={() => onOpenSqlInQuery(activeCard.sql, activeCard.title)}
                >
                  <Icon name="file-code" size={12} />
                  {t('Open in SQL Editor')}
                </S.Button>
              )}
            </Toolbar>

            <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
              {filteredResult && filteredResult.columns.length > 0 ? (
                <S.DataGrid
                  columns={gridColumns}
                  rows={filteredResult.rows}
                  editable={false}
                  loading={Boolean(activeCard?.loading)}
                  emptyMessage={t('No matching rows')}
                  layout={{ flex: 1, minHeight: 200 }}
                  onShortcut={onShortcut}
                />
              ) : (
                <S.Stack direction="col" align="center" justify="center" layout={{ flex: 1, p: 20 }}>
                  <S.Text variant="caption" tone="muted" size="sm">
                    {t('Click any bar, slice, or point in a chart to cross-filter the underlying rows.')}
                  </S.Text>
                </S.Stack>
              )}
            </S.Stack>
          </S.Stack>
        </S.SplitPane>
      )}
    </S.Stack>
  );
}
