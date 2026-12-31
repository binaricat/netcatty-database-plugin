/**
 * SQL Query Tab powered by vertical `S.SplitPane`, host-rendered Monaco (`S.CodeEditor`),
 * virtualized `S.DataGrid` multi-result tabs (sortable, filterable, double-click/context-menu inspect),
 * live syntax + server diagnostics, richer EXPLAIN tree with cost-share bars & Raw Plan toggle,
 * Tx controls, AI Error Fix, and CSV/JSON/Markdown/SQL/XLSX export via `S.Popover`.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type {
  PluginCodeEditorCompletionSchema,
  PluginCodeEditorDiagnostic,
  PluginDataGridColumn,
  PluginWorkbenchShortcut,
} from '@netcatty/plugin-sdk/semantic';
import React, { useId, useMemo, useState } from 'react';
import { Icon } from '../../Icon';
import type { CellValue, ExplainNode, QueryResultSet } from '../../drivers/types';
import {
  buildBiChartProps,
  recommendChartConfig,
  type BiChartConfig,
  type BiDatumClickDetail,
  type BiExportPngDetail,
  type BiExportSvgDetail,
} from '../../bi/index';
import { checkSqlSyntaxDiagnostics } from '../../sql/index';
import { EmptyBox, MenuItem, MenuList, Spacer, Toolbar } from '../semanticKit';
import { engineToMonacoLanguage, formatCellForClipboard, isRelationalDriver } from '../sessionManager';
import type { ActiveSession, ContextMenuItem, SqlQueryTabState } from '../types';
import { BiChartControlsBar, BiChartView } from './BiChartView';

export type ExportFormat =
  | 'csv'
  | 'tsv'
  | 'json'
  | 'markdown'
  | 'sql'
  | 'xlsx'
  | 'copy-csv'
  | 'copy-tsv'
  | 'copy-json'
  | 'copy-sql-in';

export interface SqlQueryTabProps {
  tab: SqlQueryTabState;
  session: ActiveSession;
  completionSchema?: PluginCodeEditorCompletionSchema;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdateTab: (patch: Partial<SqlQueryTabState>) => void;
  onExecute: (sql: string) => void;
  onExecuteMultiDb?: (sql: string, databases: string[]) => void;
  onCancel: () => void;
  onFormat: (sql: string) => void;
  onExplain: (sql: string, analyze: boolean) => void;
  onToggleTxMode: () => void;
  onBeginTx: () => void;
  onCommitTx: () => void;
  onRollbackTx: () => void;
  onOpenSqlFile: () => void;
  onSaveSqlFile: () => void;
  onOpenHistory: (initialTab: 'history' | 'snippets') => void;
  onOpenAi?: () => void;
  onFixWithAi?: (errorText: string, failedSql: string) => void;
  onExportResult: (result: QueryResultSet, format: ExportFormat) => void;
  onPinChartToBi?: (payload: {
    title: string;
    sql: string;
    result: QueryResultSet;
    chartConfig: BiChartConfig;
  }) => void;
  onExportChartSvg?: (detail: BiExportSvgDetail) => void;
  onExportChartPng?: (detail: BiExportPngDetail) => void;
  onInspectCell: (rowIndex: number, colName: string, value: unknown, rowObj: Record<string, unknown>) => void;
  onCopyText?: (text: string, label: string) => void;
  onOpenContextMenu?: (x: number, y: number, items: ContextMenuItem[]) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

function compareCellValues(a: CellValue, b: CellValue): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

function ExplainTreeNode({
  node,
  rootCost,
  depth = 0,
}: {
  node: ExplainNode;
  rootCost: number;
  depth?: number;
}) {
  const hasWarn = Boolean(node.warnings && node.warnings.length > 0);
  const costPct =
    rootCost > 0 && node.totalCost !== undefined
      ? Math.max(0, Math.min(100, Math.round((node.totalCost / rootCost) * 100)))
      : null;

  return (
    <S.Stack direction="col" gap={6} layout={{ pl: depth * 18 }}>
      <S.Card padding={10} tone={hasWarn ? 'warning' : 'default'}>
        <S.Stack direction="col" gap={6}>
          <S.Stack direction="row" align="center" gap={6} wrap>
            <S.Text variant="body" size="sm" weight="semibold">
              {node.nodeType}
            </S.Text>
            {node.relation && (
              <S.Badge tone="muted" variant="soft" size="xs">
                {node.relation}
              </S.Badge>
            )}
            {node.indexName && (
              <S.Badge tone="success" variant="soft" size="xs">
                {`IDX: ${node.indexName}`}
              </S.Badge>
            )}
            <Spacer />
            {costPct !== null && (
              <S.Stack direction="row" align="center" gap={6}>
                <S.Box surface="muted" radius="full" overflow="hidden" layout={{ width: 64, height: 6 }}>
                  <S.Box
                    surface={costPct >= 60 ? 'danger' : costPct >= 25 ? 'warning' : 'primary'}
                    radius="full"
                    layout={{ width: `${costPct}%`, height: 6 }}
                  />
                </S.Box>
                <S.Text variant="mono" size="xs" tone="muted">
                  {`${costPct}%`}
                </S.Text>
              </S.Stack>
            )}
            {node.totalCost !== undefined && (
              <S.Text variant="mono" size="xs" tone="muted">
                {`cost ${node.totalCost.toFixed(1)}`}
              </S.Text>
            )}
            {node.planRows !== undefined && (
              <S.Text variant="mono" size="xs" tone="muted">
                {`est ${node.planRows}`}
              </S.Text>
            )}
            {node.actualRows !== undefined && (
              <S.Text variant="mono" size="xs" tone="muted">
                {`actual ${node.actualRows}`}
              </S.Text>
            )}
            {node.actualTimeMs !== undefined && (
              <S.Text variant="mono" size="xs" tone="primary">
                {`${node.actualTimeMs.toFixed(2)} ms`}
              </S.Text>
            )}
          </S.Stack>
          {(node.filter || node.detail) && (
            <S.Text variant="mono" size="xs" tone="muted" selectable>
              {node.filter || node.detail}
            </S.Text>
          )}
          {hasWarn && (
            <S.Stack direction="row" align="center" gap={6} wrap>
              {node.warnings!.map((w, i) => (
                <S.Badge key={i} tone="warning" variant="soft" size="xs">
                  {w}
                </S.Badge>
              ))}
            </S.Stack>
          )}
        </S.Stack>
      </S.Card>
      {node.children.map((child) => (
        <ExplainTreeNode key={child.id} node={child} rootCost={rootCost} depth={depth + 1} />
      ))}
    </S.Stack>
  );
}

export function SqlQueryTab({
  tab,
  session,
  completionSchema,
  t,
  onUpdateTab,
  onExecute,
  onExecuteMultiDb,
  onCancel,
  onFormat,
  onExplain,
  onToggleTxMode,
  onBeginTx,
  onCommitTx,
  onRollbackTx,
  onOpenSqlFile,
  onSaveSqlFile,
  onOpenHistory,
  onFixWithAi,
  onExportResult,
  onPinChartToBi,
  onExportChartSvg,
  onExportChartPng,
  onInspectCell,
  onCopyText,
  onOpenContextMenu,
  onShortcut,
}: SqlQueryTabProps) {
  const [exportOpen, setExportOpen] = useState(false);
  const [multiDbOpen, setMultiDbOpen] = useState(false);
  const [selectedMultiDbs, setSelectedMultiDbs] = useState<string[]>([]);
  const [pinnedResult, setPinnedResult] = useState<{ label: string; result: QueryResultSet } | null>(null);
  const [showPinDiff, setShowPinDiff] = useState(false);
  const [chartClickFilter, setChartClickFilter] = useState<{
    category: string;
    seriesIndex: number;
    datumIndex: number;
  } | null>(null);
  const exportAnchorId = useId().replace(/[^a-zA-Z0-9_-]/g, '_');
  const multiDbAnchorId = useId().replace(/[^a-zA-Z0-9_-]/g, '_');

  const language = engineToMonacoLanguage(session.connection.engine);
  const driver = isRelationalDriver(session.driver) ? session.driver : undefined;
  const supportsTransactions = driver?.supportsTransactions !== false;
  const supportsExplain = driver?.supportsExplain !== false;
  const supportsCancel = driver?.supportsCancel !== false;
  const activeResult: QueryResultSet | null =
    typeof tab.activeResultTab === 'number' ? tab.results[tab.activeResultTab] ?? null : null;

  const chartSourceIndex = useMemo(() => {
    if (typeof tab.activeResultTab === 'number' && tab.results[tab.activeResultTab]?.columns.length) {
      return tab.activeResultTab;
    }
    if (tab.chartResultIndex !== undefined && tab.results[tab.chartResultIndex]?.columns.length) {
      return tab.chartResultIndex;
    }
    return tab.results.findIndex((r) => r.columns.length > 0);
  }, [tab.activeResultTab, tab.chartResultIndex, tab.results]);

  const chartSourceResult: QueryResultSet | null =
    chartSourceIndex >= 0 ? tab.results[chartSourceIndex] ?? null : null;

  const effectiveChartConfig = useMemo<BiChartConfig | null>(() => {
    if (!chartSourceResult || chartSourceResult.columns.length === 0) return null;
    if (
      tab.chartConfig &&
      tab.chartConfig.xField &&
      chartSourceResult.columns.some((c) => c.name === tab.chartConfig!.xField)
    ) {
      return tab.chartConfig;
    }
    return recommendChartConfig(chartSourceResult);
  }, [chartSourceResult, tab.chartConfig]);

  const chartBundle = useMemo(() => {
    if (!chartSourceResult || !effectiveChartConfig) return null;
    return buildBiChartProps(chartSourceResult, effectiveChartConfig, {
      height: 250,
      activeFilter: chartClickFilter
        ? {
            category: chartClickFilter.category,
            seriesIndex: chartClickFilter.seriesIndex,
            datumIndex: chartClickFilter.datumIndex,
          }
        : null,
      emptyText: t('Query returned 0 rows'),
    });
  }, [chartClickFilter, chartSourceResult, effectiveChartConfig, t]);

  const handleSqlChartDatumClick = (detail: BiDatumClickDetail) => {
    if (!detail.category) return;
    setChartClickFilter((prev) =>
      prev && prev.category === detail.category && prev.datumIndex === detail.datumIndex
        ? null
        : { category: detail.category, seriesIndex: detail.seriesIndex, datumIndex: detail.datumIndex },
    );
  };

  const liveDiagnostics = useMemo<PluginCodeEditorDiagnostic[]>(() => {
    const syntaxDiags = checkSqlSyntaxDiagnostics(tab.sql, tab.dialect);
    return [...syntaxDiags, ...(tab.serverDiagnostics ?? []), ...(tab.diagnostics ?? [])];
  }, [tab.sql, tab.dialect, tab.serverDiagnostics, tab.diagnostics]);

  const gridColumns: PluginDataGridColumn[] = useMemo(() => {
    if (!activeResult) return [];
    return activeResult.columns.map((c) => ({
      name: c.name,
      type: c.dataType,
      primaryKey: c.isPrimaryKey,
      nullable: c.nullable,
      sortable: true,
    }));
  }, [activeResult]);

  const displayedRows = useMemo(() => {
    if (!activeResult) return [];
    const q = (tab.resultFilter || '').trim().toLowerCase();
    let rows = activeResult.rows;
    if (q) {
      rows = rows.filter((row) =>
        row.some((cell) => {
          if (cell === null || cell === undefined) return false;
          if (typeof cell === 'object') return JSON.stringify(cell).toLowerCase().includes(q);
          return String(cell).toLowerCase().includes(q);
        }),
      );
    }
    if (tab.resultSort) {
      const colIdx = activeResult.columns.findIndex((c) => c.name === tab.resultSort!.column);
      if (colIdx >= 0) {
        const dir = tab.resultSort.direction === 'desc' ? -1 : 1;
        rows = [...rows].sort((a, b) => compareCellValues(a[colIdx], b[colIdx]) * dir);
      }
    }
    return rows;
  }, [activeResult, tab.resultFilter, tab.resultSort]);

  const buildRowObj = (rowIndex: number): Record<string, unknown> => {
    const rowObj: Record<string, unknown> = {};
    if (!activeResult) return rowObj;
    const rawRow = displayedRows[rowIndex] ?? [];
    activeResult.columns.forEach((c, idx) => {
      rowObj[c.name] = rawRow[idx];
    });
    return rowObj;
  };

  const handleResultCellContextMenu = (detail: { rowIndex: number; colName: string; x: number; y: number }) => {
    if (!activeResult || !onOpenContextMenu) return;
    const rowObj = buildRowObj(detail.rowIndex);
    const cellVal = (rowObj[detail.colName] ?? null) as CellValue;
    const items: ContextMenuItem[] = [
      {
        id: 'inspect',
        label: t('Inspect / Edit Cell'),
        onSelect: () => onInspectCell(detail.rowIndex, detail.colName, cellVal, rowObj),
      },
      {
        id: 'copy-val',
        label: t('Copy Value'),
        onSelect: () => onCopyText?.(formatCellForClipboard(cellVal), detail.colName),
      },
      {
        id: 'copy-json',
        label: t('Copy Row as JSON'),
        onSelect: () => onCopyText?.(JSON.stringify(rowObj, null, 2), 'Row JSON'),
      },
    ];
    onOpenContextMenu(detail.x, detail.y, items);
  };

  const explainRootCost = useMemo(() => {
    if (!tab.explainResult) return 0;
    return tab.explainResult.totalCost ?? tab.explainResult.root.totalCost ?? 0;
  }, [tab.explainResult]);

  const pinDiffTableData = useMemo(() => {
    if (!showPinDiff || !pinnedResult || !activeResult) return null;
    const cols = activeResult.columns.slice(0, 8);
    const columns = [
      { key: '__idx', label: '#' },
      { key: '__status', label: 'Status' },
      ...cols.map((c) => ({ key: `c_${c.name}`, label: c.name })),
    ];
    const rowCount = Math.min(100, Math.max(pinnedResult.result.rows.length, activeResult.rows.length));
    const rows = Array.from({ length: rowCount }, (_, idx) => {
      const left = pinnedResult.result.rows[idx];
      const right = activeResult.rows[idx];
      const status = !left
        ? 'ADDED'
        : !right
          ? 'REMOVED'
          : JSON.stringify(left) === JSON.stringify(right)
            ? 'SAME'
            : 'CHANGED';
      const row = right ?? left ?? [];
      const out: Record<string, string | number> = { __idx: idx + 1, __status: status };
      cols.forEach((c, ci) => {
        const lv = left?.[ci];
        const rv = right?.[ci];
        const cellChanged = status === 'CHANGED' && JSON.stringify(lv) !== JSON.stringify(rv);
        out[`c_${c.name}`] = cellChanged
          ? `${String(lv ?? 'NULL')} -> ${String(rv ?? 'NULL')}`
          : String(row[ci] ?? 'NULL');
      });
      return out;
    });
    return { columns, rows };
  }, [showPinDiff, pinnedResult, activeResult]);

  return (
    <S.Stack direction="col" layout={{ flex: 1, minHeight: 0, width: '100%' }}>
      {/* SQL Query Toolbar */}
      <Toolbar>
        <S.Button
          variant="primary"
          size="sm"
          disabled={tab.running || !tab.sql.trim()}
          loading={tab.running}
          title="Cmd/Ctrl + Enter"
          onClick={() => onExecute(tab.sql)}
        >
          {t('Run')}
        </S.Button>

        {tab.selectedText.trim() && (
          <S.Button
            variant="secondary"
            size="sm"
            disabled={tab.running}
            onClick={() => onExecute(tab.selectedText)}
          >
            <Icon name="play" size={13} />
            {t('Run Selection')}
          </S.Button>
        )}

        {tab.running && (
          <S.Button
            variant="destructive"
            size="sm"
            disabled={!supportsCancel}
            title={!supportsCancel ? t('Query cancellation is unsupported by this driver.') : undefined}
            onClick={onCancel}
          >
            <Icon name="square" size={12} />
            {t('Cancel')}
          </S.Button>
        )}

        <S.Divider orientation="vertical" layout={{ height: 18 }} />

        <S.Button
          variant="ghost"
          size="sm"
          disabled={tab.running || !tab.sql.trim()}
          onClick={() => onFormat(tab.sql)}
        >
          {t('Format')}
        </S.Button>

        <S.Button
          variant="ghost"
          size="sm"
          disabled={!supportsExplain || tab.running || !tab.sql.trim()}
          title={!supportsExplain ? t('Server execution plans are unsupported by this driver.') : undefined}
          onClick={() => onExplain(tab.selectedText.trim() || tab.sql, false)}
        >
          {t('Explain')}
        </S.Button>

        {(session.family === 'postgres' || session.family === 'mysql') && (
          <S.Button
            variant="ghost"
            size="sm"
            disabled={tab.running || !tab.sql.trim()}
            onClick={() => onExplain(tab.selectedText.trim() || tab.sql, true)}
          >
            {t('Analyze')}
          </S.Button>
        )}

        <S.Divider orientation="vertical" layout={{ height: 18 }} />

        {/* Transaction controls */}
        <S.Button
          variant="ghost"
          size="sm"
          active={tab.txMode === 'manual'}
          disabled={!supportsTransactions || tab.running}
          title={
            supportsTransactions
              ? t('Toggle Auto / Manual Transaction Mode')
              : t('Manual transactions are unsupported by this driver.')
          }
          onClick={onToggleTxMode}
        >
          {tab.txMode === 'manual' ? t('Manual Tx') : t('Auto Tx')}
        </S.Button>

        {supportsTransactions && tab.txMode === 'manual' && (
          !tab.inTransaction ? (
            <S.Button variant="secondary" size="sm" onClick={onBeginTx}>
              {t('Begin')}
            </S.Button>
          ) : (
            <>
              <S.Button variant="primary" size="sm" onClick={onCommitTx}>
                {t('Commit')}
              </S.Button>
              <S.Button variant="destructive" size="sm" onClick={onRollbackTx}>
                {t('Rollback')}
              </S.Button>
            </>
          )
        )}

        <Spacer />

        <S.Badge tone="muted" variant="soft" size="sm">
          {`${tab.database || session.activeDatabase}${tab.schema && tab.schema !== tab.database ? `.${tab.schema}` : ''}`}
        </S.Badge>

        {onExecuteMultiDb && session.databases.length > 1 && (
          <>
            <S.Button
              anchorId={multiDbAnchorId}
              variant="ghost"
              size="sm"
              title={t('Multi-DB Batch Execute')}
              onClick={() => setMultiDbOpen((v) => !v)}
            >
              {t('Multi-DB')}
              <Icon name="chevron-down" size={12} />
            </S.Button>
            <S.Popover
              anchor={multiDbAnchorId}
              open={multiDbOpen}
              width={230}
              maxHeight={320}
              onClose={() => setMultiDbOpen(false)}
            >
              <S.Stack direction="col" gap={8} layout={{ p: 10 }}>
                <S.Text variant="body" size="sm" weight="semibold">
                  {t('Target Databases')}
                </S.Text>
                <S.ScrollArea axis="y" layout={{ maxHeight: 200 }}>
                  <S.Stack direction="col" gap={6}>
                    {session.databases.map((db) => {
                      const checked = selectedMultiDbs.includes(db.name);
                      return (
                        <S.Checkbox
                          key={db.name}
                          checked={checked}
                          label={db.name}
                          onChange={() =>
                            setSelectedMultiDbs((prev) =>
                              checked ? prev.filter((x) => x !== db.name) : [...prev, db.name],
                            )
                          }
                        />
                      );
                    })}
                  </S.Stack>
                </S.ScrollArea>
                <S.Button
                  variant="primary"
                  size="sm"
                  disabled={selectedMultiDbs.length === 0 || !tab.sql.trim()}
                  layout={{ width: '100%' }}
                  onClick={() => {
                    setMultiDbOpen(false);
                    onExecuteMultiDb(tab.selectedText.trim() || tab.sql, selectedMultiDbs);
                  }}
                >
                  {`${t('Run')} (${selectedMultiDbs.length})`}
                </S.Button>
              </S.Stack>
            </S.Popover>
          </>
        )}

        <S.Button variant="ghost" size="sm" onClick={onOpenSqlFile}>
          <Icon name="folder" size={13} />
          {t('Open .sql')}
        </S.Button>
        <S.Button variant="ghost" size="sm" onClick={onSaveSqlFile}>
          {t('Save .sql')}
        </S.Button>
        <S.Button variant="ghost" size="sm" onClick={() => onOpenHistory('snippets')}>
          <Icon name="book-open" size={13} />
          {t('Snippets')}
        </S.Button>
      </Toolbar>

      {/* Vertical Split: Top = Monaco Editor, Bottom = Multi-Result & Explain Pane */}
      <S.SplitPane
        direction="vertical"
        initialSize={260}
        minSize={120}
        maxSize={680}
        layout={{ flex: 1, minHeight: 0, width: '100%' }}
      >
        <S.Box layout={{ flex: 1, width: '100%', height: '100%', minHeight: 100 }}>
          <S.CodeEditor
            value={tab.sql}
            language={language}
            completionSchema={completionSchema}
            diagnostics={liveDiagnostics}
            placeholder="-- Write SQL here and press Cmd+Enter to execute"
            layout={{ width: '100%', height: '100%', border: 'none', radius: 'none' }}
            onChange={({ value }) =>
              onUpdateTab({ sql: value, dirty: true, serverDiagnostics: [] })
            }
            onSelection={({ selectedText }) => onUpdateTab({ selectedText })}
            onExecute={({ value, selectedText, currentStatement }) => {
              onUpdateTab({ sql: value, selectedText });
              const target = selectedText.trim() || currentStatement.trim() || value;
              if (target.trim()) onExecute(target);
            }}
            onFormat={({ value }) => onFormat(value)}
            onShortcut={onShortcut}
          />
        </S.Box>

        <S.Stack direction="col" layout={{ flex: 1, minHeight: 0, width: '100%', height: '100%' }}>
          {/* Result Tabs Bar */}
          <Toolbar py={4} gap={4}>
            {tab.results.map((res, idx) => (
              <S.Button
                key={idx}
                variant="ghost"
                size="xs"
                active={tab.activeResultTab === idx}
                onClick={() => onUpdateTab({ activeResultTab: idx, chartResultIndex: idx, resultSort: null })}
              >
                {`${t('Result')} ${idx + 1}`}
                <S.Badge tone="muted" variant="soft" size="xs">
                  {String(res.rowCount)}
                </S.Badge>
              </S.Button>
            ))}
            {chartSourceResult && (
              <S.Button
                variant="ghost"
                size="xs"
                active={tab.activeResultTab === 'chart'}
                onClick={() => {
                  setChartClickFilter(null);
                  onUpdateTab({
                    activeResultTab: 'chart',
                    chartResultIndex: chartSourceIndex,
                  });
                }}
              >
                <Icon name="bar-chart-2" size={13} />
                {t('Chart')}
              </S.Button>
            )}
            <S.Button
              variant="ghost"
              size="xs"
              active={tab.activeResultTab === 'messages'}
              onClick={() => onUpdateTab({ activeResultTab: 'messages' })}
            >
              {t('Messages')}
              {tab.messages.length > 0 && (
                <S.Badge tone="muted" variant="soft" size="xs">
                  {String(tab.messages.length)}
                </S.Badge>
              )}
            </S.Button>
            {tab.explainResult && (
              <S.Button
                variant="ghost"
                size="xs"
                active={tab.activeResultTab === 'explain'}
                onClick={() => onUpdateTab({ activeResultTab: 'explain' })}
              >
                {t('Explain Plan')}
              </S.Button>
            )}

            <Spacer />

            {activeResult && activeResult.columns.length > 0 && (
              <>
                <S.Button
                  variant={pinnedResult ? 'secondary' : 'ghost'}
                  size="xs"
                  title={t('Pin Result Snapshot for Diff')}
                  onClick={() => {
                    setPinnedResult({
                      label: `Pinned (${activeResult.rowCount} rows)`,
                      result: activeResult,
                    });
                    setShowPinDiff(false);
                  }}
                >
                  {pinnedResult ? t('Re-Pin') : t('Pin')}
                </S.Button>
                {pinnedResult && (
                  <S.Button
                    variant={showPinDiff ? 'primary' : 'ghost'}
                    size="xs"
                    onClick={() => setShowPinDiff((v) => !v)}
                  >
                    {showPinDiff ? t('Exit Diff') : t('Diff vs Pinned')}
                  </S.Button>
                )}
                <S.Input
                  type="search"
                  size="xs"
                  placeholder={t('Filter rows...')}
                  value={tab.resultFilter || ''}
                  layout={{ width: 150 }}
                  onChange={(val) => onUpdateTab({ resultFilter: val })}
                />
                <S.Button
                  anchorId={exportAnchorId}
                  variant="ghost"
                  size="xs"
                  onClick={() => setExportOpen((v) => !v)}
                >
                  {t('Export')}
                  <Icon name="chevron-down" size={12} />
                </S.Button>
                <S.Popover
                  anchor={exportAnchorId}
                  open={exportOpen}
                  width={210}
                  onClose={() => setExportOpen(false)}
                >
                  <MenuList>
                    {(
                      [
                        ['csv', t('Export CSV')],
                        ['tsv', t('Export TSV')],
                        ['json', t('Export JSON')],
                        ['markdown', t('Export Markdown')],
                        ['sql', t('Export SQL INSERT')],
                        ['xlsx', t('Export XLSX')],
                        ['copy-csv', t('Copy CSV to Clipboard')],
                        ['copy-tsv', t('Copy TSV (Spreadsheet)')],
                        ['copy-json', t('Copy JSON to Clipboard')],
                      ] as Array<[ExportFormat, string]>
                    ).map(([fmt, label]) => (
                      <MenuItem
                        key={fmt}
                        label={label}
                        onClick={() => {
                          setExportOpen(false);
                          onExportResult(activeResult, fmt);
                        }}
                      />
                    ))}
                  </MenuList>
                </S.Popover>
              </>
            )}
          </Toolbar>

          {/* Result Body */}
          <S.Stack direction="col" layout={{ flex: 1, minHeight: 0, width: '100%' }}>
            {pinDiffTableData && pinnedResult && activeResult ? (
              <S.ScrollArea axis="both" layout={{ flex: 1, minHeight: 0, p: 10 }}>
                <S.Stack direction="col" gap={8}>
                  <S.Stack direction="row" align="center" gap={8}>
                    <S.Text variant="body" size="sm" weight="semibold">
                      {`${t('Result Diff')}: ${pinnedResult.label} vs Current (${activeResult.rowCount} rows)`}
                    </S.Text>
                    <Spacer />
                    <S.Button variant="ghost" size="xs" onClick={() => setShowPinDiff(false)}>
                      {t('Close')}
                    </S.Button>
                  </S.Stack>
                  <S.Box surface="card" border="all" radius="none" overflow="hidden">
                    <S.Table
                      compact
                      striped
                      layout={{ border: 'none', radius: 'none' }}
                      columns={pinDiffTableData.columns}
                      rows={pinDiffTableData.rows}
                    />
                  </S.Box>
                </S.Stack>
              </S.ScrollArea>
            ) : tab.activeResultTab === 'chart' && chartSourceResult && effectiveChartConfig && chartBundle ? (
              <S.Stack direction="col" layout={{ flex: 1, minHeight: 0, width: '100%' }}>
                <Toolbar py={6} gap={6}>
                  <BiChartControlsBar
                    config={effectiveChartConfig}
                    columns={chartSourceResult.columns}
                    compact
                    t={t}
                    onChange={(patch) => {
                      setChartClickFilter(null);
                      onUpdateTab({ chartConfig: { ...effectiveChartConfig, ...patch } });
                    }}
                  />
                  <Spacer />
                  {chartClickFilter && (
                    <S.Stack direction="row" align="center" gap={4}>
                      <S.Button
                        variant="secondary"
                        size="xs"
                        onClick={() =>
                          onUpdateTab({
                            activeResultTab: Math.max(0, chartSourceIndex),
                            resultFilter: chartClickFilter.category,
                          })
                        }
                      >
                        {`${t('Filter rows')}: ${chartClickFilter.category}`}
                      </S.Button>
                      <S.Button
                        variant="ghost"
                        size="xs"
                        title={t('Clear')}
                        onClick={() => setChartClickFilter(null)}
                      >
                        <Icon name="x" size={12} />
                      </S.Button>
                    </S.Stack>
                  )}
                  {onPinChartToBi && (
                    <S.Button
                      variant="primary"
                      size="xs"
                      onClick={() =>
                        onPinChartToBi({
                          title: tab.title,
                          sql: chartSourceResult.sql || tab.sql,
                          result: chartSourceResult,
                          chartConfig: effectiveChartConfig,
                        })
                      }
                    >
                      {`+ ${t('Pin to BI Dashboard')}`}
                    </S.Button>
                  )}
                </Toolbar>
                <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0, p: 10 }}>
                  <BiChartView
                    {...chartBundle.props}
                    ariaLabel={`${tab.title} Chart`}
                    onDatumClick={handleSqlChartDatumClick}
                    onExportSvg={onExportChartSvg}
                    onExportPng={onExportChartPng}
                    onShortcut={onShortcut}
                  />
                </S.ScrollArea>
              </S.Stack>
            ) : tab.activeResultTab === 'messages' ? (
              <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0, p: 10 }}>
                {tab.messages.length === 0 ? (
                  <EmptyBox icon="file-code" title={t('No results')} />
                ) : (
                  <S.Stack direction="col" gap={6}>
                    {tab.messages.map((m, i) => (
                      <S.Card
                        key={i}
                        padding={8}
                        tone={m.level === 'error' ? 'danger' : m.level === 'success' ? 'success' : 'default'}
                      >
                        <S.Stack direction="row" align="start" gap={8}>
                          <S.Text variant="mono" size="xs" tone="muted" layout={{ flexShrink: 0 }}>
                            {new Date(m.time).toLocaleTimeString()}
                          </S.Text>
                          <S.Stack direction="col" gap={3} layout={{ flex: 1, minWidth: 0 }}>
                            <S.Stack direction="row" align="center" gap={6} wrap>
                              {m.line !== undefined && (
                                <S.Badge tone="danger" variant="soft" size="xs">
                                  {`L${m.line}${m.column !== undefined ? `:C${m.column}` : ''}`}
                                </S.Badge>
                              )}
                              <S.Text
                                variant="mono"
                                size="xs"
                                tone={m.level === 'error' ? 'danger' : m.level === 'success' ? 'success' : 'default'}
                                selectable
                              >
                                {m.text}
                              </S.Text>
                            </S.Stack>
                            {m.hint && (
                              <S.Text variant="mono" size="xs" tone="muted" selectable>
                                {`Hint: ${m.hint}`}
                              </S.Text>
                            )}
                          </S.Stack>
                          {m.level === 'error' && onFixWithAi && (
                            <S.Button
                              variant="secondary"
                              size="xs"
                              onClick={() => onFixWithAi(m.text, m.sql || tab.sql)}
                            >
                              <Icon name="sparkles" size={12} />
                              {t('Fix with AI')}
                            </S.Button>
                          )}
                        </S.Stack>
                      </S.Card>
                    ))}
                  </S.Stack>
                )}
              </S.ScrollArea>
            ) : tab.activeResultTab === 'explain' && tab.explainResult ? (
              <S.Stack direction="col" layout={{ flex: 1, minHeight: 0, width: '100%' }}>
                <Toolbar py={6} gap={8}>
                  <S.Badge tone="muted" variant="soft" size="xs">
                    {tab.explainResult.dialect.toUpperCase()}
                  </S.Badge>
                  {tab.explainResult.analyzed && (
                    <S.Badge tone="success" variant="soft" size="xs">
                      ANALYZE
                    </S.Badge>
                  )}
                  {tab.explainResult.totalCost !== undefined && (
                    <S.Text variant="mono" size="xs" tone="muted">
                      {`Total Cost: ${tab.explainResult.totalCost.toFixed(2)}`}
                    </S.Text>
                  )}
                  {tab.explainResult.actualTimeMs !== undefined && (
                    <S.Text variant="mono" size="xs" tone="muted">
                      {`Execution: ${tab.explainResult.actualTimeMs.toFixed(2)} ms`}
                    </S.Text>
                  )}
                  <Spacer />
                  <S.Tabs
                    variant="pill"
                    value={tab.explainViewMode || 'tree'}
                    items={[
                      { id: 'tree', label: t('Tree View') },
                      { id: 'raw', label: t('Raw Plan') },
                    ]}
                    onChange={(mode) => onUpdateTab({ explainViewMode: mode as 'tree' | 'raw' })}
                  />
                </Toolbar>
                {tab.explainViewMode === 'raw' ? (
                  <S.Box layout={{ flex: 1, minHeight: 120, width: '100%' }}>
                    <S.CodeEditor
                      value={tab.explainResult.rawText || ''}
                      language={tab.explainResult.rawJson ? 'json' : 'plaintext'}
                      readOnly
                      wordWrap="on"
                      layout={{ width: '100%', height: '100%', border: 'none', radius: 'none' }}
                      onShortcut={onShortcut}
                    />
                  </S.Box>
                ) : (
                  <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0, p: 10 }}>
                    <ExplainTreeNode node={tab.explainResult.root} rootCost={explainRootCost} />
                  </S.ScrollArea>
                )}
              </S.Stack>
            ) : activeResult ? (
              activeResult.columns.length > 0 ? (
                <S.DataGrid
                  columns={gridColumns}
                  rows={displayedRows}
                  sort={tab.resultSort ?? null}
                  editable={false}
                  loading={tab.running}
                  emptyMessage={tab.resultFilter ? t('No results') : t('Query returned 0 rows')}
                  layout={{ flex: 1, minHeight: 0, width: '100%', border: 'none', radius: 'none' }}
                  onSortChange={(nextSort) => onUpdateTab({ resultSort: nextSort })}
                  onCellDoubleClick={({ rowIndex, colName, value }) => {
                    onInspectCell(rowIndex, colName, value, buildRowObj(rowIndex));
                  }}
                  onCellContextMenu={handleResultCellContextMenu}
                  onCellCopy={({ text }) => onCopyText?.(text, 'Cell')}
                  onShortcut={onShortcut}
                />
              ) : (
                <EmptyBox
                  icon="check"
                  title={`${activeResult.commandTag ?? 'OK'} · ${activeResult.affectedRows} rows affected (${activeResult.executionMs} ms)`}
                />
              )
            ) : (
              <EmptyBox
                icon="play"
                title={t('Press Cmd+Enter or click Run to execute SQL')}
              />
            )}
          </S.Stack>

          {/* Result Status Strip */}
          <S.Stack
            direction="row"
            align="center"
            gap={10}
            layout={{ px: 10, py: 4, flexShrink: 0, surface: 'subtle', border: 'top' }}
          >
            {tab.running ? (
              <S.Text variant="mono" size="xs" tone="primary">
                {t('Executing query...')}
              </S.Text>
            ) : activeResult ? (
              <>
                <S.Text variant="mono" size="xs">
                  {tab.resultFilter
                    ? `${displayedRows.length} / ${activeResult.rowCount} ${t('rows')}`
                    : `${activeResult.rowCount} ${t('rows')}`}
                </S.Text>
                <S.Text variant="mono" size="xs" tone="muted">
                  {`${activeResult.columns.length} ${t('cols')}`}
                </S.Text>
                <S.Text variant="mono" size="xs" tone="muted">
                  {`${activeResult.executionMs} ms`}
                </S.Text>
                {activeResult.affectedRows > 0 && (
                  <S.Text variant="mono" size="xs" tone="success">
                    {`${activeResult.affectedRows} ${t('affected')}`}
                  </S.Text>
                )}
                {activeResult.truncated && (
                  <S.Badge tone="warning" variant="soft" size="xs">
                    truncated
                  </S.Badge>
                )}
                <Spacer />
                <S.Text variant="mono" size="xs" tone="muted" truncate layout={{ maxWidth: 420 }}>
                  {activeResult.sql}
                </S.Text>
              </>
            ) : (
              <S.Text variant="mono" size="xs" tone="muted">
                {t('Ready')}
              </S.Text>
            )}
          </S.Stack>
        </S.Stack>
      </S.SplitPane>
    </S.Stack>
  );
}
