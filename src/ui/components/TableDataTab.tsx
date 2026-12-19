/**
 * Flagship Database Table Data Tab (SDK v2 Semantic):
 * - WHERE filter bar + toggleable Visual Filter Builder (`buildWhereFromRules`)
 * - Column Visibility Picker (`hiddenColumns` via `S.Popover`)
 * - Foreign Key inline jump (`foreignKey` + `onFkJump`)
 * - Virtualized editable `S.DataGrid` with multi-step Undo/Redo (`Cmd/Ctrl+Z`, `Cmd/Ctrl+Shift+Z`),
 *   inline double-click edit, amber dirty cells, green inserted rows, red deleted rows,
 *   Cmd+C cell copy feedback, sort click, and right-click context menu
 * - Read-Only Safe Mode enforcement
 * - Pending Changes Bar with Undo/Redo, Preview SQL (Monaco diff), Commit (atomic tx), and Discard
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { PluginDataGridColumn, PluginWorkbenchShortcut } from '@netcatty/plugin-sdk/semantic';
import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Icon } from '../../Icon';
import type { CellValue } from '../../drivers/types';
import { buildWhereFromRules, exportSqlInList, type FilterOperator, type FilterRule } from '../../sql/index';
import { hasPendingGridEdits, pushGridUndo, redoGridEdit, undoGridEdit } from '../gridHistory';
import { MenuItem, MenuList, Spacer, StatusBanner, StatusDot, Toolbar } from '../semanticKit';
import { coerceCellInput, engineToSqlDialect, formatCellForClipboard } from '../sessionManager';
import type { ActiveSession, ContextMenuItem, TableDataTabState } from '../types';
import type { ExportFormat } from './SqlQueryTab';

const FILTER_OPERATORS: FilterOperator[] = [
  '=',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'LIKE',
  'NOT LIKE',
  'ILIKE',
  'IN',
  'NOT IN',
  'IS NULL',
  'IS NOT NULL',
];

export interface TableDataTabProps {
  tab: TableDataTabState;
  session: ActiveSession;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdateTab: (patch: Partial<TableDataTabState>) => void;
  onReload: (opts?: {
    page?: number;
    pageSize?: number;
    whereClause?: string;
    sort?: TableDataTabState['sort'];
    preservePending?: boolean;
  }) => void;
  onOpenStructure: () => void;
  onAnalyzeInBi?: () => void;
  onOpenImport: () => void;
  onExportData: (format: ExportFormat) => void;
  onPreviewChanges: () => void;
  onCommitChanges: () => void;
  onDiscardChanges: () => void;
  onInspectCell: (rowIndex: number, colName: string, value: CellValue, rowObj: Record<string, CellValue>) => void;
  onCopyText: (text: string, label: string) => void;
  onCopyRowAsSql: (rowObj: Record<string, CellValue>) => void;
  onFkJump?: (detail: { table: string; column: string; schema?: string; value: unknown }) => void;
  onSaveSqliteFile?: () => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuItem[]) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

export function TableDataTab({
  tab,
  session,
  t,
  onUpdateTab,
  onReload,
  onOpenStructure,
  onAnalyzeInBi,
  onOpenImport,
  onExportData,
  onPreviewChanges,
  onCommitChanges,
  onDiscardChanges,
  onInspectCell,
  onCopyText,
  onCopyRowAsSql,
  onFkJump,
  onSaveSqliteFile,
  onOpenContextMenu,
  onShortcut,
}: TableDataTabProps) {
  const [exportOpen, setExportOpen] = useState(false);
  const [colsOpen, setColsOpen] = useState(false);
  const [distinctOpen, setDistinctOpen] = useState(false);
  const [distinctCol, setDistinctCol] = useState('');
  const [bulkCol, setBulkCol] = useState('');
  const [bulkValue, setBulkValue] = useState('');
  const [bulkNull, setBulkNull] = useState(false);
  const exportAnchorId = useId().replace(/[^a-zA-Z0-9_-]/g, '_');
  const colsAnchorId = useId().replace(/[^a-zA-Z0-9_-]/g, '_');
  const distinctAnchorId = useId().replace(/[^a-zA-Z0-9_-]/g, '_');

  const autoRefreshSec = tab.autoRefreshSec ?? 0;
  const hasPending = hasPendingGridEdits(tab);
  const onReloadRef = useRef(onReload);
  onReloadRef.current = onReload;
  const loadingRef = useRef(tab.loading);
  loadingRef.current = tab.loading;

  useEffect(() => {
    if (autoRefreshSec <= 0 || hasPending) return;
    const timer = setInterval(() => {
      if (loadingRef.current) return;
      onReloadRef.current({ preservePending: true });
    }, autoRefreshSec * 1000);
    return () => clearInterval(timer);
  }, [autoRefreshSec, hasPending, tab.id]);

  const readOnly = Boolean(session.connection.readOnly);
  const isEditable = !readOnly && session.family !== 'clickhouse';
  const dialect = engineToSqlDialect(session.connection.engine);

  const distinctValues = useMemo(() => {
    if (!distinctOpen) return [] as Array<{ value: CellValue; label: string; count: number }>;
    const colName = distinctCol || tab.columns[0]?.name || '';
    const idx = tab.columns.findIndex((c) => c.name === colName);
    if (idx < 0) return [] as Array<{ value: CellValue; label: string; count: number }>;
    const counts = new Map<string, { value: CellValue; label: string; count: number }>();
    for (const row of tab.rows) {
      const val = row[idx];
      const label = val === null || val === undefined ? 'NULL' : String(val);
      const existing = counts.get(label);
      if (existing) existing.count++;
      else counts.set(label, { value: val, label, count: 1 });
    }
    return Array.from(counts.values()).sort((a, b) => b.count - a.count).slice(0, 40);
  }, [distinctOpen, distinctCol, tab.columns, tab.rows]);

  const handleApplyBulkEdit = () => {
    if (!isEditable || tab.selectedRowIndices.length === 0) return;
    const targetCol = bulkCol || tab.columns[0]?.name;
    if (!targetCol) return;
    const colStruct = tab.structure?.columns.find((c) => c.name === targetCol);
    const nextVal = coerceCellInput(bulkValue, bulkNull, colStruct);
    const nextDirty = { ...tab.dirtyCells };
    for (const rowIndex of tab.selectedRowIndices) {
      if (rowIndex >= 0 && rowIndex < tab.rows.length) {
        nextDirty[`${rowIndex}:${targetCol}`] = nextVal;
      }
    }
    const nextState = pushGridUndo(
      {
        dirtyCells: tab.dirtyCells,
        insertedRows: tab.insertedRows,
        deletedRowIndices: tab.deletedRowIndices,
      },
      {
        dirtyCells: nextDirty,
        insertedRows: tab.insertedRows,
        deletedRowIndices: tab.deletedRowIndices,
      },
      tab.undoStack ?? [],
    );
    onUpdateTab({
      ...nextState.current,
      undoStack: nextState.undoStack,
      redoStack: nextState.redoStack,
      dirty: nextState.dirty,
    });
  };

  const structColMap = useMemo(() => {
    const map = new Map<string, NonNullable<TableDataTabState['structure']>['columns'][number]>();
    for (const c of tab.structure?.columns ?? []) map.set(c.name, c);
    return map;
  }, [tab.structure]);

  const fkColMap = useMemo(() => {
    const map = new Map<string, { table: string; column: string; schema?: string }>();
    for (const fk of tab.structure?.foreignKeys ?? []) {
      fk.columns.forEach((col, i) => {
        const refCol = fk.referencedColumns[i] ?? fk.referencedColumns[0] ?? 'id';
        map.set(col, {
          table: fk.referencedTable,
          column: refCol,
          schema: fk.referencedSchema || undefined,
        });
      });
    }
    return map;
  }, [tab.structure]);

  const gridColumns: PluginDataGridColumn[] = useMemo(() => {
    const cols =
      tab.columns.length > 0
        ? tab.columns
        : (tab.structure?.columns ?? []).map((c) => ({
            name: c.name,
            dataType: c.dataType,
            nullable: c.nullable,
            isPrimaryKey: c.isPrimaryKey,
          }));
    return cols.map((c) => {
      const sc = structColMap.get(c.name);
      const fk = fkColMap.get(c.name);
      return {
        name: c.name,
        type: sc?.dataType || c.dataType,
        primaryKey: sc?.isPrimaryKey ?? c.isPrimaryKey,
        nullable: sc?.nullable ?? c.nullable,
        sortable: true,
        foreignKey: fk,
      };
    });
  }, [tab.columns, tab.structure, structColMap, fkColMap]);

  const totalPages = Math.max(1, Math.ceil(tab.totalRows / Math.max(1, tab.pageSize)));
  const dirtyCount = Object.keys(tab.dirtyCells).length;
  const insertCount = tab.insertedRows.length;
  const deleteCount = tab.deletedRowIndices.length;
  const canUndo = (tab.undoStack?.length ?? 0) > 0;
  const canRedo = (tab.redoStack?.length ?? 0) > 0;
  const hiddenSet = useMemo(() => new Set(tab.hiddenColumns ?? []), [tab.hiddenColumns]);

  const getRowObject = (rowIndex: number): Record<string, CellValue> => {
    const obj: Record<string, CellValue> = {};
    if (rowIndex < tab.rows.length) {
      const raw = tab.rows[rowIndex] ?? [];
      gridColumns.forEach((col, i) => {
        const key = `${rowIndex}:${col.name}`;
        obj[col.name] = Object.prototype.hasOwnProperty.call(tab.dirtyCells, key)
          ? tab.dirtyCells[key]
          : (raw[i] ?? null);
      });
    } else {
      const ins = tab.insertedRows[rowIndex - tab.rows.length] ?? {};
      for (const col of gridColumns) {
        const key = `${rowIndex}:${col.name}`;
        obj[col.name] = Object.prototype.hasOwnProperty.call(tab.dirtyCells, key)
          ? tab.dirtyCells[key]
          : (ins[col.name] ?? null);
      }
    }
    return obj;
  };

  const applyEditMutation = (next: {
    dirtyCells?: Record<string, CellValue>;
    insertedRows?: Record<string, CellValue>[];
    deletedRowIndices?: number[];
    selectedRowIndices?: number[];
  }) => {
    const currentSnap = {
      dirtyCells: tab.dirtyCells,
      insertedRows: tab.insertedRows,
      deletedRowIndices: tab.deletedRowIndices,
    };
    const nextSnap = {
      dirtyCells: next.dirtyCells ?? tab.dirtyCells,
      insertedRows: next.insertedRows ?? tab.insertedRows,
      deletedRowIndices: next.deletedRowIndices ?? tab.deletedRowIndices,
    };
    const res = pushGridUndo(currentSnap, nextSnap, tab.undoStack ?? []);
    onUpdateTab({
      ...res.current,
      undoStack: res.undoStack,
      redoStack: res.redoStack,
      dirty: res.dirty,
      ...(next.selectedRowIndices !== undefined ? { selectedRowIndices: next.selectedRowIndices } : {}),
    });
  };

  const handleUndo = () => {
    const res = undoGridEdit(
      { dirtyCells: tab.dirtyCells, insertedRows: tab.insertedRows, deletedRowIndices: tab.deletedRowIndices },
      tab.undoStack ?? [],
      tab.redoStack ?? [],
    );
    if (res) {
      onUpdateTab({ ...res.current, undoStack: res.undoStack, redoStack: res.redoStack, dirty: res.dirty });
    }
  };

  const handleRedo = () => {
    const res = redoGridEdit(
      { dirtyCells: tab.dirtyCells, insertedRows: tab.insertedRows, deletedRowIndices: tab.deletedRowIndices },
      tab.undoStack ?? [],
      tab.redoStack ?? [],
    );
    if (res) {
      onUpdateTab({ ...res.current, undoStack: res.undoStack, redoStack: res.redoStack, dirty: res.dirty });
    }
  };

  const handleGridShortcut = (detail: { shortcut: PluginWorkbenchShortcut }) => {
    if (detail.shortcut === 'mod+z' && canUndo) {
      handleUndo();
      return;
    }
    if (detail.shortcut === 'mod+shift+z' && canRedo) {
      handleRedo();
      return;
    }
    onShortcut?.(detail);
  };

  const handleCellEdit = (rowIndex: number, colName: string, rawValue: unknown, isNull: boolean) => {
    if (!isEditable) return;
    const colStruct = structColMap.get(colName);
    const coerced = coerceCellInput(rawValue, isNull, colStruct);

    if (rowIndex >= tab.rows.length) {
      const insIdx = rowIndex - tab.rows.length;
      const nextInserted = tab.insertedRows.map((r, i) => (i === insIdx ? { ...r, [colName]: coerced } : r));
      applyEditMutation({ insertedRows: nextInserted });
      return;
    }

    const colIdx = gridColumns.findIndex((c) => c.name === colName);
    const origVal = colIdx >= 0 ? tab.rows[rowIndex]?.[colIdx] : undefined;
    const key = `${rowIndex}:${colName}`;
    const nextDirty = { ...tab.dirtyCells };
    if (origVal === coerced) {
      delete nextDirty[key];
    } else {
      nextDirty[key] = coerced;
    }
    applyEditMutation({ dirtyCells: nextDirty });
  };

  const handleAddRow = () => {
    if (!isEditable) return;
    const blank: Record<string, CellValue> = {};
    for (const col of gridColumns) {
      blank[col.name] = null;
    }
    applyEditMutation({ insertedRows: [...tab.insertedRows, blank] });
  };

  const handleDeleteSelected = () => {
    if (!isEditable || tab.selectedRowIndices.length === 0) return;
    const existingDeletes = new Set(tab.deletedRowIndices);
    const insertedToDrop = new Set<number>();
    for (const idx of tab.selectedRowIndices) {
      if (idx < tab.rows.length) {
        if (existingDeletes.has(idx)) existingDeletes.delete(idx);
        else existingDeletes.add(idx);
      } else {
        insertedToDrop.add(idx - tab.rows.length);
      }
    }
    const nextInserted = tab.insertedRows.filter((_, i) => !insertedToDrop.has(i));
    const nextDeleted = Array.from(existingDeletes).sort((a, b) => a - b);
    applyEditMutation({
      deletedRowIndices: nextDeleted,
      insertedRows: nextInserted,
      selectedRowIndices: [],
    });
  };

  const handleCellContextMenu = (detail: { rowIndex: number; colName: string; x: number; y: number }) => {
    const rowObj = getRowObject(detail.rowIndex);
    const cellVal = rowObj[detail.colName] ?? null;
    const isDeleted = tab.deletedRowIndices.includes(detail.rowIndex);
    const fk = fkColMap.get(detail.colName);

    const items: ContextMenuItem[] = [
      {
        id: 'inspect',
        label: t('Inspect / Edit Cell'),
        onSelect: () => onInspectCell(detail.rowIndex, detail.colName, cellVal, rowObj),
      },
      ...(fk && cellVal !== null && onFkJump
        ? [
            {
              id: 'fk-jump',
              label: `${t('Jump to FK')} → ${fk.table}.${fk.column}`,
              onSelect: () => onFkJump({ table: fk.table, column: fk.column, schema: fk.schema, value: cellVal }),
            },
          ]
        : []),
      {
        id: 'copy-val',
        label: t('Copy Value'),
        onSelect: () => onCopyText(formatCellForClipboard(cellVal), detail.colName),
      },
      {
        id: 'copy-json',
        label: t('Copy Row as JSON'),
        onSelect: () => onCopyText(JSON.stringify(rowObj, null, 2), 'Row JSON'),
      },
      {
        id: 'copy-sql',
        label: t('Copy Row as SQL INSERT'),
        onSelect: () => onCopyRowAsSql(rowObj),
      },
      ...(isEditable
        ? [
            {
              id: 'set-null',
              label: t('Set NULL'),
              dividerBefore: true,
              disabled: isDeleted,
              onSelect: () => handleCellEdit(detail.rowIndex, detail.colName, null, true),
            },
            {
              id: 'dup-row',
              label: t('Duplicate Row'),
              onSelect: () => {
                const clone: Record<string, CellValue> = { ...rowObj };
                for (const c of tab.structure?.columns ?? []) {
                  if (c.isAutoIncrement) clone[c.name] = null;
                }
                applyEditMutation({ insertedRows: [...tab.insertedRows, clone] });
              },
            },
            {
              id: 'del-row',
              label: isDeleted ? t('Undo') : t('Delete Row'),
              danger: !isDeleted,
              dividerBefore: true,
              onSelect: () => {
                if (detail.rowIndex >= tab.rows.length) {
                  const insIdx = detail.rowIndex - tab.rows.length;
                  applyEditMutation({ insertedRows: tab.insertedRows.filter((_, i) => i !== insIdx) });
                } else {
                  const next = isDeleted
                    ? tab.deletedRowIndices.filter((i) => i !== detail.rowIndex)
                    : [...tab.deletedRowIndices, detail.rowIndex].sort((a, b) => a - b);
                  applyEditMutation({ deletedRowIndices: next });
                }
              },
            },
          ]
        : []),
    ];
    onOpenContextMenu(detail.x, detail.y, items);
  };

  // Visual Filter Builder helpers
  const rules = tab.filterRules ?? [];
  const updateRule = (idx: number, patch: Partial<FilterRule>) => {
    const next = rules.map((r, i) => (i === idx ? { ...r, ...patch } : r));
    onUpdateTab({ filterRules: next });
  };
  const addRule = () => {
    const defaultCol = gridColumns[0]?.name ?? '';
    const next: FilterRule[] = [
      ...rules,
      {
        id: `r-${Date.now()}-${rules.length}`,
        column: defaultCol,
        operator: '=',
        value: '',
        combinator: 'AND',
        enabled: true,
      },
    ];
    onUpdateTab({ filterRules: next, showFilterBuilder: true });
  };
  const applyFilterRules = () => {
    const compiled = buildWhereFromRules(rules, dialect);
    onUpdateTab({ whereClause: compiled });
    onReload({ page: 1, whereClause: compiled });
  };

  const toggleColumnHidden = (colName: string) => {
    const next = new Set(tab.hiddenColumns ?? []);
    if (next.has(colName)) next.delete(colName);
    else next.add(colName);
    onUpdateTab({ hiddenColumns: Array.from(next) });
  };

  return (
    <S.Stack direction="col" layout={{ flex: 1, minHeight: 0, width: '100%' }}>
      {/* Top Bar: WHERE filter + Builder + Column Picker + Actions */}
      <Toolbar>
        <S.Stack direction="row" align="center" gap={6} layout={{ flex: 1, minWidth: 240 }}>
          <S.Badge tone="muted" variant="outline" size="xs">
            WHERE
          </S.Badge>
          <S.Input
            type="text"
            size="sm"
            placeholder={t('Filter WHERE clause...')}
            value={tab.whereClause}
            layout={{ flex: 1, minWidth: 140 }}
            onChange={(val) => onUpdateTab({ whereClause: val })}
            onSubmit={() => onReload({ page: 1, whereClause: tab.whereClause })}
          />
          <S.Button
            variant="secondary"
            size="sm"
            disabled={tab.loading}
            onClick={() => onReload({ page: 1, whereClause: tab.whereClause })}
          >
            {t('Apply')}
          </S.Button>
          {tab.appliedWhere && (
            <S.Button
              variant="ghost"
              size="sm"
              onClick={() => {
                onUpdateTab({ whereClause: '', appliedWhere: '', filterRules: [] });
                onReload({ page: 1, whereClause: '' });
              }}
            >
              {t('Clear')}
            </S.Button>
          )}
        </S.Stack>

        <S.Button
          variant="ghost"
          size="sm"
          active={Boolean(tab.showFilterBuilder)}
          onClick={() => {
            if (!tab.showFilterBuilder && rules.length === 0) {
              addRule();
            } else {
              onUpdateTab({ showFilterBuilder: !tab.showFilterBuilder });
            }
          }}
        >
          {t('Filter Builder')}
          {rules.length > 0 && (
            <S.Badge tone="primary" variant="soft" size="xs">
              {String(rules.length)}
            </S.Badge>
          )}
        </S.Button>

        {tab.sort && (
          <S.Button
            variant="outline"
            size="xs"
            title="Click to clear ORDER BY"
            onClick={() => onReload({ page: 1, sort: null })}
          >
            {`ORDER BY ${tab.sort.column} ${tab.sort.direction.toUpperCase()} ×`}
          </S.Button>
        )}

        <Spacer />

        {readOnly && (
          <S.Badge tone="warning" variant="soft" size="xs">
            {t('Read-Only')}
          </S.Badge>
        )}

        {isEditable && (
          <>
            <S.Button variant="secondary" size="sm" onClick={handleAddRow}>
              <Icon name="plus" size={13} />
              {t('Add Row')}
            </S.Button>
            <S.Button
              variant="ghost"
              size="sm"
              disabled={tab.selectedRowIndices.length === 0}
              onClick={handleDeleteSelected}
            >
              {`${t('Delete Selected')}${tab.selectedRowIndices.length > 0 ? ` (${tab.selectedRowIndices.length})` : ''}`}
            </S.Button>
          </>
        )}

        {/* Column Visibility Picker */}
        <S.Button
          anchorId={colsAnchorId}
          variant="ghost"
          size="sm"
          onClick={() => setColsOpen((v) => !v)}
        >
          {t('Columns')}
          {hiddenSet.size > 0 && (
            <S.Badge tone="muted" variant="soft" size="xs">
              {`${gridColumns.length - hiddenSet.size}/${gridColumns.length}`}
            </S.Badge>
          )}
          <Icon name="chevron-down" size={12} />
        </S.Button>
        <S.Popover anchor={colsAnchorId} open={colsOpen} width={230} maxHeight={320} onClose={() => setColsOpen(false)}>
          {colsOpen && (
            <S.Stack direction="col" gap={8} layout={{ p: 10 }}>
              <S.Stack direction="row" align="center" gap={6}>
                <S.Text variant="body" size="sm" weight="semibold">
                  {t('Visible Columns')}
                </S.Text>
                <Spacer />
                {hiddenSet.size > 0 && (
                  <S.Button
                    variant="ghost"
                    size="xs"
                    onClick={() => onUpdateTab({ hiddenColumns: [] })}
                  >
                    {t('Show All')}
                  </S.Button>
                )}
              </S.Stack>
              <S.ScrollArea axis="y" layout={{ maxHeight: 240 }}>
                <S.Stack direction="col" gap={6}>
                  {gridColumns.map((col, colIdx) => (
                    <S.Stack key={`${colIdx}:${col.name}`} direction="row" align="center" gap={6}>
                      <S.Checkbox
                        checked={!hiddenSet.has(col.name)}
                        label={col.name}
                        onChange={() => toggleColumnHidden(col.name)}
                      />
                      <Spacer />
                      {col.primaryKey && (
                        <S.Badge tone="warning" variant="soft" size="xs">
                          PK
                        </S.Badge>
                      )}
                    </S.Stack>
                  ))}
                </S.Stack>
              </S.ScrollArea>
            </S.Stack>
          )}
        </S.Popover>

        {!readOnly && (
          <S.Button variant="ghost" size="sm" onClick={onOpenImport}>
            {t('Import')}
          </S.Button>
        )}

        {onAnalyzeInBi && (
          <S.Button
            variant="ghost"
            size="sm"
            title={t('Analyze in BI Dashboard')}
            onClick={onAnalyzeInBi}
          >
            <Icon name="bar-chart-2" size={13} />
            {t('BI Analyze')}
          </S.Button>
        )}

        <S.Button
          anchorId={exportAnchorId}
          variant="ghost"
          size="sm"
          onClick={() => setExportOpen((v) => !v)}
        >
          {t('Export')}
          <Icon name="chevron-down" size={12} />
        </S.Button>
        <S.Popover anchor={exportAnchorId} open={exportOpen} width={210} onClose={() => setExportOpen(false)}>
          {exportOpen && (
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
                    onExportData(fmt);
                  }}
                />
              ))}
              {tab.columns.length > 0 && tab.rows.length > 0 && (
                <MenuItem
                  label={t('Copy as SQL IN (...)')}
                  onClick={() => {
                    setExportOpen(false);
                    const colIdx = Math.max(
                      0,
                      tab.columns.findIndex((c) => c.name === (distinctCol || tab.columns[0]?.name)),
                    );
                    const colName = tab.columns[colIdx]?.name;
                    const sourceRows =
                      tab.selectedRowIndices.length > 0
                        ? tab.selectedRowIndices.map((idx) => tab.rows[idx]).filter(Boolean)
                        : tab.rows;
                    const inSql = exportSqlInList(
                      sourceRows.map((r) => r[colIdx]),
                      dialect,
                      colName,
                    );
                    onCopyText(inSql, 'SQL IN (...)');
                  }}
                />
              )}
            </MenuList>
          )}
        </S.Popover>

        {/* Column Distinct-Value Quick Filter Popover */}
        {tab.columns.length > 0 && (
          <>
            <S.Button
              anchorId={distinctAnchorId}
              variant="ghost"
              size="sm"
              title={t('Distinct Values Filter')}
              onClick={() => setDistinctOpen((v) => !v)}
            >
              {t('Distinct')}
              <Icon name="chevron-down" size={12} />
            </S.Button>
            <S.Popover
              anchor={distinctAnchorId}
              open={distinctOpen}
              width={250}
              maxHeight={340}
              onClose={() => setDistinctOpen(false)}
            >
              {distinctOpen && (
                <S.Stack direction="col" gap={8} layout={{ p: 8 }}>
                  <S.Select
                    size="xs"
                    value={distinctCol || tab.columns[0]?.name || ''}
                    options={tab.columns.map((c) => ({ value: c.name, label: c.name }))}
                    onChange={(val) => setDistinctCol(val)}
                  />
                  <S.ScrollArea axis="y" layout={{ maxHeight: 260 }}>
                    <MenuList>
                      {distinctValues.map((item, idx) => (
                        <MenuItem
                          key={idx}
                          label={item.label}
                          shortcut={String(item.count)}
                          onClick={() => {
                            const col = distinctCol || tab.columns[0]?.name || '';
                            const where =
                              item.value === null || item.value === undefined
                                ? `${col} IS NULL`
                                : typeof item.value === 'number'
                                  ? `${col} = ${item.value}`
                                  : `${col} = '${String(item.value).replaceAll("'", "''")}'`;
                            setDistinctOpen(false);
                            onUpdateTab({ whereClause: where, appliedWhere: where });
                            onReload({ page: 1, whereClause: where });
                          }}
                        />
                      ))}
                    </MenuList>
                  </S.ScrollArea>
                </S.Stack>
              )}
            </S.Popover>
          </>
        )}

        {/* Auto-Refresh Timer */}
        <S.Select
          size="xs"
          value={String(autoRefreshSec)}
          options={[
            { value: '0', label: t('Auto: Off') },
            ...[2, 5, 10, 30].map((sec) => ({
              value: String(sec),
              label:
                hasPending && autoRefreshSec === sec
                  ? t('Auto: {sec}s (Paused)', { sec })
                  : t('Auto: {sec}s', { sec }),
            })),
          ]}
          onChange={(val) => onUpdateTab({ autoRefreshSec: Number(val) || 0 })}
        />

        <S.Button variant="ghost" size="sm" onClick={onOpenStructure}>
          {t('Design Structure')}
        </S.Button>

        {session.family === 'sqlite' && onSaveSqliteFile && (
          <S.Button variant="secondary" size="sm" onClick={onSaveSqliteFile}>
            {t('Save .sqlite')}
          </S.Button>
        )}

        <S.Button
          variant="ghost"
          size="xs"
          title={t('Refresh')}
          disabled={tab.loading}
          onClick={() => onReload()}
        >
          <Icon name={tab.loading ? 'loader' : 'refresh'} size={14} />
        </S.Button>
      </Toolbar>

      {/* Bulk Edit Selected Rows Bar */}
      {isEditable && tab.selectedRowIndices.length > 0 && tab.columns.length > 0 && (
        <Toolbar py={6} gap={8}>
          <S.Text variant="caption" weight="semibold" size="xs">
            {`${t('Bulk Edit')} (${tab.selectedRowIndices.length})`}
          </S.Text>
          <S.Select
            size="xs"
            value={bulkCol || tab.columns[0]?.name || ''}
            options={tab.columns.map((c) => ({ value: c.name, label: c.name }))}
            onChange={(val) => setBulkCol(val)}
          />
          <S.Input
            type="text"
            size="xs"
            disabled={bulkNull}
            placeholder={bulkNull ? 'NULL' : t('New value...')}
            value={bulkValue}
            layout={{ width: 180 }}
            onChange={(val) => setBulkValue(val)}
            onSubmit={handleApplyBulkEdit}
          />
          <S.Checkbox checked={bulkNull} label="NULL" onChange={(checked) => setBulkNull(checked)} />
          <S.Button variant="secondary" size="xs" onClick={handleApplyBulkEdit}>
            {t('Apply')}
          </S.Button>
        </Toolbar>
      )}

      {/* Visual WHERE Filter Builder Panel */}
      {tab.showFilterBuilder && (
        <S.Stack
          direction="col"
          gap={8}
          layout={{ px: 10, py: 8, flexShrink: 0, surface: 'subtle', border: 'bottom' }}
        >
          <S.Stack direction="col" gap={6}>
            {rules.map((rule, idx) => {
              const noValueOp = rule.operator === 'IS NULL' || rule.operator === 'IS NOT NULL';
              return (
                <S.Stack key={rule.id || idx} direction="row" align="center" gap={6}>
                  {idx > 0 ? (
                    <S.Select
                      size="xs"
                      value={rule.combinator || 'AND'}
                      options={[
                        { value: 'AND', label: 'AND' },
                        { value: 'OR', label: 'OR' },
                      ]}
                      layout={{ width: 72 }}
                      onChange={(val) => updateRule(idx, { combinator: val as 'AND' | 'OR' })}
                    />
                  ) : (
                    <S.Box layout={{ width: 72 }}>
                      <S.Badge tone="muted" variant="outline" size="xs">
                        WHERE
                      </S.Badge>
                    </S.Box>
                  )}
                  <S.Select
                    size="xs"
                    value={rule.column}
                    options={gridColumns.map((col) => ({ value: col.name, label: col.name }))}
                    onChange={(val) => updateRule(idx, { column: val })}
                  />
                  <S.Select
                    size="xs"
                    value={rule.operator}
                    options={FILTER_OPERATORS.map((op) => ({ value: op, label: op }))}
                    onChange={(val) => updateRule(idx, { operator: val as FilterOperator })}
                  />
                  {!noValueOp && (
                    <S.Input
                      type="text"
                      size="xs"
                      placeholder={rule.operator === 'IN' || rule.operator === 'NOT IN' ? '1, 2, 3' : 'value...'}
                      value={rule.value ?? ''}
                      layout={{ flex: 1 }}
                      onChange={(val) => updateRule(idx, { value: val })}
                      onSubmit={applyFilterRules}
                    />
                  )}
                  <S.Button
                    variant="ghost"
                    size="xs"
                    title="Remove rule"
                    onClick={() => onUpdateTab({ filterRules: rules.filter((_, i) => i !== idx) })}
                  >
                    <Icon name="x" size={12} />
                  </S.Button>
                </S.Stack>
              );
            })}
          </S.Stack>
          <S.Stack direction="row" align="center" gap={6}>
            <S.Button variant="ghost" size="xs" onClick={addRule}>
              <Icon name="plus" size={12} />
              {t('Add Rule')}
            </S.Button>
            <Spacer />
            <S.Button
              variant="ghost"
              size="xs"
              onClick={() => {
                onUpdateTab({ filterRules: [], whereClause: '', appliedWhere: '', showFilterBuilder: false });
                onReload({ page: 1, whereClause: '' });
              }}
            >
              {t('Clear')}
            </S.Button>
            <S.Button variant="primary" size="xs" onClick={applyFilterRules}>
              {t('Apply Rules')}
            </S.Button>
          </S.Stack>
        </S.Stack>
      )}

      {tab.error && (
        <S.Box layout={{ px: 10, py: 6, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={tab.error} />
        </S.Box>
      )}

      {/* Main Editable Virtualized DataGrid */}
      <S.DataGrid
        columns={gridColumns}
        rows={tab.rows}
        dirtyCells={tab.dirtyCells}
        deletedRowIndices={tab.deletedRowIndices}
        insertedRows={tab.insertedRows}
        selectedRowIndices={tab.selectedRowIndices}
        hiddenColumns={tab.hiddenColumns ?? []}
        sort={tab.sort}
        editable={isEditable}
        loading={tab.loading}
        emptyMessage={t('Table has no matching rows')}
        layout={{ flex: 1, minHeight: 0, width: '100%', border: 'none', radius: 'none' }}
        onCellEdit={({ rowIndex, colName, value, isNull }) =>
          handleCellEdit(rowIndex, colName, value, isNull)
        }
        onCellContextMenu={handleCellContextMenu}
        onCellCopy={({ text }) => onCopyText(text, 'Cell')}
        onFkJump={
          onFkJump
            ? ({ targetTable, targetColumn, targetSchema, value }) =>
                onFkJump({ table: targetTable, column: targetColumn, schema: targetSchema, value })
            : undefined
        }
        onSortChange={(nextSort) => onReload({ page: 1, sort: nextSort })}
        onRowSelect={({ selectedRowIndices }) => onUpdateTab({ selectedRowIndices })}
        onShortcut={handleGridShortcut}
      />

      {/* Pending Changes Bar */}
      {hasPending && !readOnly && (
        <S.Stack
          direction="row"
          align="center"
          gap={8}
          wrap
          layout={{ px: 12, py: 7, flexShrink: 0, surface: 'warning-soft', border: 'top' }}
        >
          <StatusDot tone="warning" size={8} />
          <S.Text variant="body" size="sm" weight="semibold">
            {t('Pending changes')}
          </S.Text>
          {insertCount > 0 && (
            <S.Badge tone="success" variant="soft" size="xs">
              {`+${insertCount} insert`}
            </S.Badge>
          )}
          {dirtyCount > 0 && (
            <S.Badge tone="warning" variant="soft" size="xs">
              {`~${dirtyCount} cell`}
            </S.Badge>
          )}
          {deleteCount > 0 && (
            <S.Badge tone="danger" variant="soft" size="xs">
              {`-${deleteCount} delete`}
            </S.Badge>
          )}
          <Spacer />
          <S.Button
            variant="ghost"
            size="xs"
            disabled={!canUndo}
            title={`${t('Undo')} (Cmd/Ctrl+Z)`}
            onClick={handleUndo}
          >
            {t('Undo')}
          </S.Button>
          <S.Button
            variant="ghost"
            size="xs"
            disabled={!canRedo}
            title={`${t('Redo')} (Cmd/Ctrl+Shift+Z)`}
            onClick={handleRedo}
          >
            {t('Redo')}
          </S.Button>
          <S.Divider orientation="vertical" layout={{ height: 16 }} />
          <S.Button variant="secondary" size="xs" onClick={onPreviewChanges}>
            <Icon name="file-code" size={12} />
            {t('Preview SQL')}
          </S.Button>
          <S.Button variant="ghost" size="xs" onClick={onDiscardChanges}>
            {t('Discard')}
          </S.Button>
          <S.Button variant="primary" size="xs" onClick={onCommitChanges}>
            {t('Commit')}
          </S.Button>
        </S.Stack>
      )}

      {/* Pagination & Metrics Footer */}
      <S.Stack
        direction="row"
        align="center"
        gap={10}
        layout={{ px: 10, py: 5, flexShrink: 0, surface: 'subtle', border: 'top' }}
      >
        <S.Button
          variant="ghost"
          size="xs"
          disabled={tab.loading || tab.page <= 1}
          onClick={() => onReload({ page: tab.page - 1 })}
        >
          {t('Prev')}
        </S.Button>
        <S.Text variant="mono" size="xs">
          {`${t('Page')} ${tab.page} / ${totalPages}`}
        </S.Text>
        <S.Button
          variant="ghost"
          size="xs"
          disabled={tab.loading || tab.page >= totalPages}
          onClick={() => onReload({ page: tab.page + 1 })}
        >
          {t('Next')}
        </S.Button>
        <S.Select
          size="xs"
          value={String(tab.pageSize)}
          options={[
            { value: '50', label: '50 / page' },
            { value: '100', label: '100 / page' },
            { value: '500', label: '500 / page' },
          ]}
          onChange={(val) => onReload({ page: 1, pageSize: Number(val) })}
        />
        <S.Text variant="mono" size="xs" tone="muted">
          {`${tab.totalEstimated ? '~' : ''}${tab.totalRows.toLocaleString()} ${t('total rows')}`}
        </S.Text>
        <S.Text variant="mono" size="xs" tone="muted">
          {`${tab.executionMs} ms`}
        </S.Text>
        <Spacer />
        <S.Text variant="caption" tone="muted" size="xs" truncate>
          {readOnly ? t('Read-Only Mode') : t('Double-click cell to edit · Right-click for actions')}
        </S.Text>
      </S.Stack>
    </S.Stack>
  );
}
