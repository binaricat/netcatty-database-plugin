/**
 * Interactive property-graph result canvas shared by node/edge graph engines.
 * Drivers adapt protocol-specific results into GraphCanvasInputNode and
 * GraphCanvasInputEdge; this view has no engine-specific query protocol.
 *
 * Built exclusively on `@netcatty/plugin-sdk/semantic` primitives:
 * - Interactive `S.ErCanvas` mode mapping graph nodes/edges with deterministic
 *   `graphCanvasModel` layout coordinates, click selection, double-click neighbor
 *   expansion, pan/zoom/drag, and SVG export.
 * - Inspector Cards mode displaying filterable interactive `S.Card` node tiles
 *   and a structured relationships list.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type {
  PluginErColumn,
  PluginErRelation,
  PluginErTable,
} from '@netcatty/plugin-sdk/semantic';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../Icon';
import type {
  GraphCanvasInputEdge,
  GraphCanvasInputNode,
  GraphCanvasNode,
  GraphCanvasState,
  GraphPoint,
} from '../graphCanvasModel';
import {
  GRAPH_DEFAULT_BOUNDS,
  createGraphCanvasState,
  fitGraphToViewport,
  hasGraphPosition,
  relayoutGraphCanvas,
  safeGraphText,
  selectNode,
  syncGraphCanvasResult,
  zoomAt,
} from '../graphCanvasModel';
import {
  EmptyBox,
  SectionHeader,
  Spacer,
  StatusBanner,
  StatusDot,
  Toolbar,
  type SemanticTone,
} from '../semanticKit';

export interface GraphResultCanvasProps {
  nodes: readonly GraphCanvasInputNode[];
  relationships: readonly GraphCanvasInputEdge[];
  selectedNodeId?: string | null;
  t?: (key: string, vars?: Record<string, string | number>) => string;
  onSelectNode?: (nodeId: string | null) => void;
  onExpandNode?: (node: GraphCanvasInputNode) => void;
  onNodePositionChange?: (nodeId: string, position: GraphPoint) => void;
  onExportSvg?: (svg: string) => void;
}

type CanvasViewMode = 'canvas' | 'cards';

const IDENTITY_T = (key: string): string => key;

const TONE_PALETTE: ReadonlyArray<SemanticTone> = [
  'primary',
  'success',
  'warning',
  'danger',
  'muted',
  'default',
];

const DOT_TONE_PALETTE: ReadonlyArray<'primary' | 'success' | 'warning' | 'danger' | 'muted'> = [
  'primary',
  'success',
  'warning',
  'danger',
  'muted',
  'primary',
];

const CANVAS_SCALE_X = 2.2;
const CANVAS_SCALE_Y = 1.8;
const MAX_CARD_PROPS = 6;

function createKnownPositionRecord(): Record<string, GraphPoint> {
  return Object.create(null) as Record<string, GraphPoint>;
}

function toneForIndex(toneIndex: number): SemanticTone {
  return TONE_PALETTE[Math.abs(toneIndex) % TONE_PALETTE.length] ?? 'primary';
}

function dotToneForIndex(toneIndex: number): 'primary' | 'success' | 'warning' | 'danger' | 'muted' {
  return DOT_TONE_PALETTE[Math.abs(toneIndex) % DOT_TONE_PALETTE.length] ?? 'primary';
}

function formatPropValue(value: unknown, maxLen = 28): string {
  const text = safeGraphText(value);
  if (!text) return 'null';
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function buildErTableDescriptor(item: GraphCanvasNode): {
  schema: string;
  name: string;
  key: string;
} {
  const labels = item.node.labels && item.node.labels.length > 0 ? item.node.labels : [item.primaryLabel];
  const schema = `:${labels.join(':')}`;
  const rawName = item.displayLabel === `#${item.id}` ? `#${item.id}` : `${item.displayLabel} (#${item.id})`;
  return {
    schema,
    name: rawName,
    key: `${schema}.${rawName}`,
  };
}

export function GraphResultCanvas({
  nodes,
  relationships,
  selectedNodeId = null,
  t = IDENTITY_T,
  onSelectNode,
  onExpandNode,
  onNodePositionChange,
  onExportSvg,
}: GraphResultCanvasProps) {
  const knownPositionsRef = useRef<Record<string, GraphPoint>>(createKnownPositionRecord());
  const prevNodeIdsRef = useRef<Set<string>>(new Set(nodes.map((n) => n.id)));
  const selectedNodeIdRef = useRef<string | null>(selectedNodeId);
  selectedNodeIdRef.current = selectedNodeId;
  const positionChangeRef = useRef(onNodePositionChange);
  positionChangeRef.current = onNodePositionChange;

  const [viewMode, setViewMode] = useState<CanvasViewMode>('canvas');
  const [labelFilter, setLabelFilter] = useState<string | null>(null);
  const [canvasResetVersion, setCanvasResetVersion] = useState(0);

  const persistKnownPositions = useCallback((positions: Record<string, GraphPoint>) => {
    knownPositionsRef.current = Object.assign(
      createKnownPositionRecord(),
      knownPositionsRef.current,
      positions,
    );
  }, []);

  const [state, setState] = useState<GraphCanvasState>(() => {
    const initial = createGraphCanvasState(nodes, relationships, {
      selectedNodeId,
      bounds: GRAPH_DEFAULT_BOUNDS,
    });
    knownPositionsRef.current = Object.assign(createKnownPositionRecord(), initial.positions);
    return initial;
  });

  const stateRef = useRef(state);

  const commitState = useCallback(
    (updater: (prev: GraphCanvasState) => GraphCanvasState): GraphCanvasState => {
      const prev = stateRef.current;
      const next = updater(prev);
      if (next !== prev) {
        stateRef.current = next;
        setState(next);
      }
      return next;
    },
    [],
  );

  // Sync external node/relationship updates while preserving coordinates of still-present IDs
  useEffect(() => {
    const incomingIds = new Set(nodes.map((n) => n.id));
    let hasOverlap = false;
    for (const id of incomingIds) {
      if (prevNodeIdsRef.current.has(id) || hasGraphPosition(knownPositionsRef.current, id)) {
        hasOverlap = true;
        break;
      }
    }
    prevNodeIdsRef.current = incomingIds;

    commitState((prev) => {
      if (!hasOverlap && nodes.length > 0) {
        const fresh = createGraphCanvasState(nodes, relationships, {
          bounds: prev.bounds,
          selectedNodeId: selectedNodeIdRef.current,
          seed: prev.layoutSeed,
        });
        persistKnownPositions(fresh.positions);
        return fitGraphToViewport(fresh, prev.bounds.width, prev.bounds.height, 68);
      }

      const synced = syncGraphCanvasResult(prev, nodes, relationships, {
        bounds: prev.bounds,
        preservedPositions: knownPositionsRef.current,
      });
      persistKnownPositions(synced.positions);
      return synced;
    });
  }, [nodes, relationships, persistKnownPositions, commitState]);

  // Keep local selection synced when parent updates selectedNodeId
  useEffect(() => {
    commitState((prev) => {
      if (prev.selectedNodeId === selectedNodeId) return prev;
      return selectNode(prev, selectedNodeId);
    });
  }, [selectedNodeId, commitState]);

  // Clear label filter if the filtered label no longer exists in current nodes
  useEffect(() => {
    if (!labelFilter) return;
    if (!state.nodes.some((n) => n.primaryLabel === labelFilter)) {
      setLabelFilter(null);
    }
  }, [labelFilter, state.nodes]);

  const handleSelectNode = useCallback(
    (nodeId: string | null) => {
      commitState((prev) => selectNode(prev, nodeId));
      onSelectNode?.(nodeId);
    },
    [commitState, onSelectNode],
  );

  const handleZoomStep = useCallback(
    (factor: number) => {
      commitState((prev) => {
        const anchorX = prev.bounds.width / 2;
        const anchorY = prev.bounds.height / 2;
        return zoomAt(prev, prev.viewport.zoom * factor, anchorX, anchorY);
      });
    },
    [commitState],
  );

  const handleFitView = useCallback(() => {
    commitState((prev) => fitGraphToViewport(prev, prev.bounds.width, prev.bounds.height, 68));
    setCanvasResetVersion((v) => v + 1);
  }, [commitState]);

  const handleRelayout = useCallback(() => {
    const fitted = commitState((prev) => {
      const laidOut = relayoutGraphCanvas(prev, {
        bounds: prev.bounds,
        seed: prev.layoutSeed + 1,
      });
      return fitGraphToViewport(laidOut, prev.bounds.width, prev.bounds.height, 68);
    });
    persistKnownPositions(fitted.positions);
    for (const node of fitted.nodes) {
      if (hasGraphPosition(fitted.positions, node.id)) {
        positionChangeRef.current?.(node.id, fitted.positions[node.id]);
      }
    }
    setCanvasResetVersion((v) => v + 1);
  }, [commitState, persistKnownPositions]);

  const distinctLabels = useMemo(() => {
    const counts = new Map<string, { toneIndex: number; count: number }>();
    for (const node of state.nodes) {
      const existing = counts.get(node.primaryLabel);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(node.primaryLabel, { toneIndex: node.toneIndex, count: 1 });
      }
    }
    return Array.from(counts.entries()).slice(0, 6);
  }, [state.nodes]);

  const visibleNodes = useMemo(() => {
    if (!labelFilter) return state.nodes;
    return state.nodes.filter((item) => item.primaryLabel === labelFilter);
  }, [state.nodes, labelFilter]);

  const visibleNodeIdSet = useMemo(
    () => new Set(visibleNodes.map((item) => item.id)),
    [visibleNodes],
  );

  const visibleEdges = useMemo(
    () =>
      state.edges.filter(
        (edge) => visibleNodeIdSet.has(edge.sourceId) && visibleNodeIdSet.has(edge.targetId),
      ),
    [state.edges, visibleNodeIdSet],
  );

  const nodeById = useMemo(() => {
    const map = new Map<string, GraphCanvasNode>();
    for (const item of state.nodes) {
      map.set(item.id, item);
    }
    return map;
  }, [state.nodes]);

  const edgeCountByNodeId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const edge of visibleEdges) {
      counts.set(edge.sourceId, (counts.get(edge.sourceId) ?? 0) + 1);
      if (edge.targetId !== edge.sourceId) {
        counts.set(edge.targetId, (counts.get(edge.targetId) ?? 0) + 1);
      }
    }
    return counts;
  }, [visibleEdges]);

  const { erTables, erRelations, erLookup } = useMemo(() => {
    const tables: PluginErTable[] = [];
    const lookup = new Map<string, GraphCanvasNode>();
    const tableKeyByNodeId = new Map<string, string>();
    const zoomScale = state.viewport.zoom || 1;

    for (const item of visibleNodes) {
      const desc = buildErTableDescriptor(item);
      tableKeyByNodeId.set(item.id, desc.key);
      lookup.set(desc.key, item);
      lookup.set(desc.name, item);

      const props = item.node.properties ?? {};
      const entries = Object.entries(props);
      const cols: PluginErColumn[] = [
        {
          name: 'id',
          type: `#${item.id}`,
          isPk: true,
        },
      ];
      for (const [k, v] of entries.slice(0, MAX_CARD_PROPS)) {
        cols.push({
          name: k,
          type: formatPropValue(v, 22),
        });
      }
      if (entries.length > MAX_CARD_PROPS) {
        cols.push({
          name: `+${entries.length - MAX_CARD_PROPS} more`,
          type: 'props',
          nullable: true,
        });
      }

      tables.push({
        name: desc.name,
        schema: desc.schema,
        columns: cols,
        x: Math.round(item.x * CANVAS_SCALE_X * zoomScale),
        y: Math.round(item.y * CANVAS_SCALE_Y * zoomScale),
      });
    }

    const relations: PluginErRelation[] = [];
    for (const edge of visibleEdges) {
      const fromKey = tableKeyByNodeId.get(edge.sourceId);
      const toKey = tableKeyByNodeId.get(edge.targetId);
      if (!fromKey || !toKey) continue;
      relations.push({
        fromTable: fromKey,
        fromColumn: 'id',
        toTable: toKey,
        toColumn: 'id',
        name: edge.type ? `:${edge.type}` : 'REL',
      });
    }

    return { erTables: tables, erRelations: relations, erLookup: lookup };
  }, [visibleNodes, visibleEdges, state.viewport.zoom]);

  const resolveErNode = useCallback(
    (detail: { table: string; schema?: string }): GraphCanvasNode | undefined => {
      const fullKey = detail.schema ? `${detail.schema}.${detail.table}` : detail.table;
      return erLookup.get(fullKey) ?? erLookup.get(detail.table);
    },
    [erLookup],
  );

  const edgeTableRows = useMemo(() => {
    return visibleEdges.map((edge) => {
      const src = nodeById.get(edge.sourceId);
      const dst = nodeById.get(edge.targetId);
      const propEntries = Object.entries(edge.relationship.properties ?? {});
      const propsPreview =
        propEntries.length === 0
          ? '—'
          : propEntries
              .slice(0, 4)
              .map(([k, v]) => `${k}: ${formatPropValue(v, 20)}`)
              .join(', ');
      return {
        source: src ? `${src.displayLabel} (#${src.id})` : `#${edge.sourceId}`,
        type: edge.type ? `:${edge.type}` : 'REL',
        target: dst ? `${dst.displayLabel} (#${dst.id})` : `#${edge.targetId}`,
        props: propsPreview,
      };
    });
  }, [visibleEdges, nodeById]);

  const zoomPercent = Math.round(state.viewport.zoom * 100);
  const canvasKey = `${state.layoutSeed}-${canvasResetVersion}-${labelFilter ?? 'all'}`;

  return (
    <S.Stack
      direction="col"
      layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}
    >
      <Toolbar px={10} py={5} gap={6}>
        <S.Tabs
          variant="pill"
          value={viewMode}
          items={[
            { id: 'canvas', label: t('Canvas'), badge: visibleNodes.length },
            { id: 'cards', label: t('Cards'), badge: visibleEdges.length },
          ]}
          onChange={(id) => setViewMode(id as CanvasViewMode)}
        />

        {distinctLabels.length > 0 && (
          <S.Stack direction="row" align="center" gap={4} wrap>
            {distinctLabels.map(([label, meta]) => {
              const isActive = labelFilter === label;
              return (
                <S.Button
                  key={label}
                  variant={isActive ? 'secondary' : 'ghost'}
                  size="xs"
                  active={isActive}
                  title={isActive ? t('Clear label filter') : `${t('Filter')} :${label}`}
                  onClick={() => setLabelFilter((prev) => (prev === label ? null : label))}
                >
                  <S.Stack direction="row" align="center" gap={4}>
                    <StatusDot tone={dotToneForIndex(meta.toneIndex)} size={6} />
                    <S.Text variant="mono" size="xs">
                      {`:${label} (${meta.count})`}
                    </S.Text>
                  </S.Stack>
                </S.Button>
              );
            })}
          </S.Stack>
        )}

        <Spacer />

        <S.Stack direction="row" align="center" gap={4} layout={{ flexShrink: 0 }}>
          {state.selectedNodeId && (
            <S.Button
              variant="ghost"
              size="xs"
              title={t('Clear selection')}
              onClick={() => handleSelectNode(null)}
            >
              {t('Clear')}
            </S.Button>
          )}
          <S.Button
            variant="outline"
            size="xs"
            title={t('Zoom out')}
            onClick={() => handleZoomStep(1 / 1.2)}
          >
            {'−'}
          </S.Button>
          <S.Text variant="mono" size="xs" tone="muted">
            {`${zoomPercent}%`}
          </S.Text>
          <S.Button
            variant="outline"
            size="xs"
            title={t('Zoom in')}
            onClick={() => handleZoomStep(1.2)}
          >
            {'+'}
          </S.Button>
          <S.Button
            variant="outline"
            size="xs"
            title={t('Fit graph')}
            onClick={handleFitView}
          >
            {t('Fit')}
          </S.Button>
          <S.Button
            variant="secondary"
            size="xs"
            title={t('Reset layout')}
            onClick={handleRelayout}
          >
            <Icon name="refresh" size={12} />
            {t('Layout')}
          </S.Button>
        </S.Stack>
      </Toolbar>

      {state.truncation && (
        <S.Box layout={{ px: 10, pt: 6, flexShrink: 0 }}>
          <StatusBanner
            tone="warning"
            icon="alert-circle"
            message={t('Showing {shown} of {total} nodes', {
              shown: state.nodes.length,
              total: state.truncation.nodeTotal,
            })}
          />
        </S.Box>
      )}

      {visibleNodes.length === 0 ? (
        <EmptyBox
          icon="database"
          title={t('No graph nodes to display')}
          description={
            labelFilter
              ? t('No nodes match the selected label filter.')
              : t('Run a query returning nodes and relationships to explore the graph.')
          }
          actionLabel={labelFilter ? t('Show all labels') : undefined}
          onAction={labelFilter ? () => setLabelFilter(null) : undefined}
        />
      ) : viewMode === 'canvas' ? (
        <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
          <S.ErCanvas
            key={canvasKey}
            tables={erTables}
            relations={erRelations}
            layout={{ flex: 1, minHeight: 300 }}
            onTableClick={(detail) => {
              const hit = resolveErNode(detail);
              if (hit) handleSelectNode(hit.id);
            }}
            onTableDoubleClick={(detail) => {
              const hit = resolveErNode(detail);
              if (hit) onExpandNode?.(hit.node);
            }}
            onExportSvg={onExportSvg ? ({ svg }) => onExportSvg(svg) : undefined}
          />
        </S.Stack>
      ) : (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={12} layout={{ p: 12 }}>
            <SectionHeader
              title={t('Nodes')}
              count={visibleNodes.length}
              subtitle={
                labelFilter ? `${t('Filtered by')} :${labelFilter}` : undefined
              }
            />

            <S.Grid columns={3} gap={8}>
              {visibleNodes.map((item) => {
                const isSelected = state.selectedNodeId === item.id;
                const propEntries = Object.entries(item.node.properties ?? {});
                const relDegree = edgeCountByNodeId.get(item.id) ?? 0;
                const nodeTone = toneForIndex(item.toneIndex);

                return (
                  <S.Card
                    key={item.id}
                    padding={10}
                    interactive
                    selected={isSelected}
                    tone={isSelected ? 'primary' : 'default'}
                    onClick={() => handleSelectNode(item.id)}
                  >
                    <S.Stack direction="col" gap={6}>
                      <S.Stack direction="row" align="center" gap={6}>
                        <StatusDot tone={dotToneForIndex(item.toneIndex)} size={7} />
                        <S.Badge tone={nodeTone} variant="soft" size="xs">
                          {`:${item.primaryLabel}`}
                        </S.Badge>
                        <S.Text variant="mono" size="xs" tone="muted" truncate>
                          {`#${item.id}`}
                        </S.Text>
                        <Spacer />
                        {onExpandNode && (
                          <S.Button
                            variant="ghost"
                            size="xs"
                            title={t('Expand Neighbors')}
                            onClick={() => onExpandNode(item.node)}
                          >
                            <Icon name="plus" size={12} />
                            {t('Expand')}
                          </S.Button>
                        )}
                      </S.Stack>

                      <S.Text variant="body" size="sm" weight="semibold" truncate>
                        {item.displayLabel}
                      </S.Text>

                      {propEntries.length > 0 ? (
                        <S.Stack direction="col" gap={2}>
                          {propEntries.slice(0, 4).map(([k, v]) => (
                            <S.Stack key={k} direction="row" align="center" gap={6}>
                              <S.Text variant="mono" size="xs" tone="muted">
                                {`${k}:`}
                              </S.Text>
                              <S.Text variant="mono" size="xs" truncate layout={{ flex: 1 }}>
                                {formatPropValue(v, 32)}
                              </S.Text>
                            </S.Stack>
                          ))}
                          {propEntries.length > 4 && (
                            <S.Text variant="caption" size="xs" tone="muted">
                              {`+${propEntries.length - 4} more properties`}
                            </S.Text>
                          )}
                        </S.Stack>
                      ) : (
                        <S.Text variant="caption" size="xs" tone="muted">
                          {t('No properties')}
                        </S.Text>
                      )}

                      <S.Stack direction="row" align="center" gap={6}>
                        <S.Badge tone="muted" variant="outline" size="xs">
                          {`${relDegree} edges`}
                        </S.Badge>
                        {item.node.labels && item.node.labels.length > 1 && (
                          <S.Text variant="mono" size="xs" tone="muted" truncate>
                            {item.node.labels.slice(1).map((l) => `:${l}`).join(' ')}
                          </S.Text>
                        )}
                      </S.Stack>
                    </S.Stack>
                  </S.Card>
                );
              })}
            </S.Grid>

            {edgeTableRows.length > 0 && (
              <S.Stack direction="col" gap={6}>
                <SectionHeader title={t('Relationships')} count={edgeTableRows.length} />
                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                  <S.Table
                    compact
                    striped
                    columns={[
                      { key: 'source', label: t('Source') },
                      { key: 'type', label: t('Type') },
                      { key: 'target', label: t('Target') },
                      { key: 'props', label: t('Properties') },
                    ]}
                    rows={edgeTableRows}
                  />
                </S.Box>
              </S.Stack>
            )}
          </S.Stack>
        </S.ScrollArea>
      )}
    </S.Stack>
  );
}
