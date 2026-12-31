/**
 * Interactive ER Diagram Tab powered by host-rendered `S.ErCanvas` (SDK v2):
 * - Displays FK ON DELETE / ON UPDATE actions on relations
 * - Double-click table card opens Table Data directly
 * - Native SVG export via host `onExportSvg` -> `ui.saveFile`
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type {
  PluginErRelation,
  PluginErTable,
  PluginWorkbenchShortcut,
} from '@netcatty/plugin-sdk/semantic';
import React, { useMemo } from 'react';
import { Icon } from '../../Icon';
import { EmptyBox, Spacer, StatusBanner, Toolbar } from '../semanticKit';
import type { ErDiagramTabState } from '../types';

export interface ErDiagramTabProps {
  tab: ErDiagramTabState;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdateTab: (patch: Partial<ErDiagramTabState>) => void;
  onReload: () => void;
  onDumpSql: () => void;
  onOpenSchemaDiff: () => void;
  onOpenTableData: (table: string, schema?: string) => void;
  onOpenTableStructure: (table: string, schema?: string) => void;
  onExportSvg?: (svg: string) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

export function ErDiagramTab({
  tab,
  t,
  onUpdateTab,
  onReload,
  onDumpSql,
  onOpenSchemaDiff,
  onOpenTableData,
  onOpenTableStructure,
  onExportSvg,
  onShortcut,
}: ErDiagramTabProps) {
  const { erTables, erRelations } = useMemo(() => {
    if (!tab.graph) return { erTables: [] as PluginErTable[], erRelations: [] as PluginErRelation[] };
    const q = tab.filter.trim().toLowerCase();
    const fkColsByTable = new Map<string, Set<string>>();
    for (const edge of tab.graph.edges) {
      const set = fkColsByTable.get(edge.sourceTable) ?? new Set<string>();
      for (const col of edge.sourceColumns) set.add(col);
      fkColsByTable.set(edge.sourceTable, set);
    }

    const filteredTables = tab.graph.tables.filter((tbl) => !q || tbl.name.toLowerCase().includes(q));
    const visibleNames = new Set(filteredTables.map((tbl) => tbl.name));

    const tables: PluginErTable[] = filteredTables.map((tbl) => {
      const fkSet = fkColsByTable.get(tbl.name) ?? new Set<string>();
      return {
        name: tbl.name,
        schema: tbl.schema,
        columns: tbl.columns.map((c) => ({
          name: c.name,
          type: c.dataType,
          isPk: c.isPrimaryKey,
          isFk: fkSet.has(c.name),
          nullable: c.nullable,
        })),
      };
    });

    const relations: PluginErRelation[] = [];
    for (const edge of tab.graph.edges) {
      if (!visibleNames.has(edge.sourceTable) || !visibleNames.has(edge.targetTable)) continue;
      relations.push({
        fromTable: edge.sourceTable,
        fromColumn: edge.sourceColumns[0] ?? '',
        toTable: edge.targetTable,
        toColumn: edge.targetColumns[0] ?? '',
        name: edge.name,
        onDelete: edge.onDelete,
        onUpdate: edge.onUpdate,
      });
    }

    return { erTables: tables, erRelations: relations };
  }, [tab.graph, tab.filter]);

  return (
    <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}>
      <Toolbar>
        <S.Badge tone="muted" variant="soft" size="sm">
          {`${tab.database}${tab.schema ? ` / ${tab.schema}` : ''}`}
        </S.Badge>
        <S.Input
          type="search"
          size="xs"
          placeholder={t('Filter tables...')}
          value={tab.filter}
          onChange={(value) => onUpdateTab({ filter: value })}
          layout={{ width: 200 }}
        />
        {tab.selectedTable && (
          <S.Stack direction="row" align="center" gap={6}>
            <S.Badge tone="primary" variant="soft" size="sm">
              {tab.selectedTable}
            </S.Badge>
            <S.Button
              variant="secondary"
              size="xs"
              onClick={() => onOpenTableData(tab.selectedTable!, tab.schema)}
            >
              {t('Open Data')}
            </S.Button>
            <S.Button
              variant="ghost"
              size="xs"
              onClick={() => onOpenTableStructure(tab.selectedTable!, tab.schema)}
            >
              {t('Design Structure')}
            </S.Button>
          </S.Stack>
        )}

        <Spacer />

        <S.Stack direction="row" align="center" gap={6}>
          <S.Button variant="secondary" size="sm" onClick={onDumpSql}>
            <Icon name="file-code" size={13} />
            {t('Dump SQL')}
          </S.Button>
          <S.Button variant="secondary" size="sm" onClick={onOpenSchemaDiff}>
            {t('Schema Diff')}
          </S.Button>
          <S.Button
            variant="ghost"
            size="xs"
            title={t('Refresh')}
            disabled={tab.loading}
            onClick={onReload}
          >
            <Icon name={tab.loading ? 'loader' : 'refresh'} size={14} />
          </S.Button>
        </S.Stack>
      </Toolbar>

      {tab.error && (
        <S.Box layout={{ px: 12, pt: 8, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={tab.error} />
        </S.Box>
      )}

      <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
        {tab.loading && !tab.graph ? (
          <EmptyBox icon="loader" title={t('Loading...')} />
        ) : (
          <S.ErCanvas
            tables={erTables}
            relations={erRelations}
            layout={{ flex: 1, minHeight: 360 }}
            onTableClick={({ table }) => onUpdateTab({ selectedTable: table })}
            onTableDoubleClick={({ table, schema }) => onOpenTableData(table, schema ?? tab.schema)}
            onExportSvg={onExportSvg ? ({ svg }) => onExportSvg(svg) : undefined}
            onShortcut={onShortcut}
          />
        )}
      </S.Stack>

      <S.Stack
        direction="row"
        align="center"
        gap={12}
        layout={{
          px: 12,
          py: 6,
          flexShrink: 0,
          surface: 'subtle',
          border: 'top',
        }}
      >
        <S.Text variant="mono" size="xs" tone="muted">
          {`${erTables.length} tables`}
        </S.Text>
        <S.Text variant="mono" size="xs" tone="muted">
          {`${erRelations.length} foreign keys`}
        </S.Text>
        <Spacer />
        <S.Text variant="caption" size="xs" tone="muted">
          {t('Drag cards to arrange · Scroll to zoom · Double-click to open data')}
        </S.Text>
      </S.Stack>
    </S.Stack>
  );
}
