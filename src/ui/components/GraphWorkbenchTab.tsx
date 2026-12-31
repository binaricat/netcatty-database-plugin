/**
 * Neo4j / Graph Database Specialist Workbench Tab (SDK v2 Semantic):
 * - Cypher editor (`S.CodeEditor`) with History & Snippets bar + clickable label/rel chips
 * - Visual Graph view powered by semantic `GraphResultCanvas` (`S.ErCanvas` + Node/Edge Cards)
 * - Visual Node / Relationship Create, Edit, Delete panel (parameterized Cypher CREATE/SET/DELETE)
 * - EXPLAIN / PROFILE Cypher Plan tree & raw JSON view
 * - Tabular view (`S.DataGrid`) and structured JSON view
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type {
  PluginDataGridColumn,
  PluginWorkbenchShortcut,
} from '@netcatty/plugin-sdk/semantic';
import React, { useMemo, useState } from 'react';
import { Icon } from '../../Icon';
import type {
  CypherPlanNode,
  GraphExplainPlanResult,
} from '../../drivers/neo4jDriver';
import type {
  GraphDriver,
  GraphNode,
  GraphQueryResult,
  GraphRelationship,
} from '../../drivers/types';
import { buildNodeCardName } from '../graphCanvasModel';
import {
  CodeBlock,
  EmptyBox,
  Spacer,
  StatusBanner,
  Toolbar,
} from '../semanticKit';
import type { GraphWorkbenchTabState } from '../types';
import { GraphResultCanvas } from './GraphResultCanvas';

export interface GraphWorkbenchTabProps {
  tab: GraphWorkbenchTabState;
  driver: GraphDriver;
  readOnly?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdateTab: (patch: Partial<GraphWorkbenchTabState>) => void;
  onRunCypher: (cypherOverride?: string) => Promise<void>;
  onRefreshSchema: () => Promise<void>;
  onExportSvg?: (svg: string) => void;
  onCopyText?: (text: string, label: string) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

type ExtendedGraphDriver = GraphDriver & {
  readonly isSyntheticFixture?: boolean;
  explainCypher?: (
    cypher: string,
    mode?: 'EXPLAIN' | 'PROFILE',
    options?: { database?: string },
  ) => Promise<GraphExplainPlanResult>;
  createNode?: (
    labels: readonly string[],
    properties?: Record<string, unknown>,
    database?: string,
  ) => Promise<GraphQueryResult>;
  updateNode?: (
    nodeId: string,
    properties: Record<string, unknown>,
    options?: { replaceAll?: boolean; database?: string },
  ) => Promise<GraphQueryResult>;
  deleteNode?: (
    nodeId: string,
    detach?: boolean,
    database?: string,
  ) => Promise<GraphQueryResult>;
  createRelationship?: (
    startNodeId: string,
    endNodeId: string,
    relType: string,
    properties?: Record<string, unknown>,
    database?: string,
  ) => Promise<GraphQueryResult>;
  updateRelationship?: (
    relId: string,
    properties: Record<string, unknown>,
    options?: { replaceAll?: boolean; database?: string },
  ) => Promise<GraphQueryResult>;
  deleteRelationship?: (relId: string, database?: string) => Promise<GraphQueryResult>;
};

const CYPHER_SNIPPETS: Array<{ title: string; cypher: string }> = [
  {
    title: 'Sample Graph',
    cypher: 'MATCH (n) OPTIONAL MATCH (n)-[r]->(m) RETURN n, r, m LIMIT 50',
  },
  {
    title: 'Label Counts',
    cypher: 'MATCH (n) RETURN labels(n) AS labels, count(*) AS total ORDER BY total DESC LIMIT 25',
  },
  {
    title: 'Rel Type Counts',
    cypher: 'MATCH ()-[r]->() RETURN type(r) AS relType, count(*) AS total ORDER BY total DESC LIMIT 25',
  },
  {
    title: 'Orphan Nodes',
    cypher: 'MATCH (n) WHERE NOT (n)--() RETURN n LIMIT 50',
  },
  {
    title: 'Shortest Path',
    cypher: 'MATCH (a), (b) WHERE elementId(a) <> elementId(b) MATCH p = shortestPath((a)-[*..4]-(b)) RETURN p LIMIT 5',
  },
  {
    title: 'Constraints',
    cypher: 'SHOW CONSTRAINTS',
  },
];

function escapeCypherIdent(name: string): string {
  return '`' + name.replaceAll('`', '``') + '`';
}

function CypherPlanBranch({ node, depth = 0 }: { node: CypherPlanNode; depth?: number }) {
  return (
    <S.Stack direction="col" gap={4} layout={{ pl: depth * 18, pt: depth > 0 ? 4 : 0 }}>
      <S.Stack direction="row" align="center" gap={6} wrap>
        <S.Badge tone="primary" variant="soft" size="xs">
          {node.operatorType}
        </S.Badge>
        {node.identifiers.length > 0 && (
          <S.Text variant="mono" size="xs" tone="muted">
            {`(${node.identifiers.join(', ')})`}
          </S.Text>
        )}
        {node.estimatedRows !== undefined && (
          <S.Badge tone="muted" variant="outline" size="xs">
            {`estRows: ${Math.round(node.estimatedRows)}`}
          </S.Badge>
        )}
        {node.rows !== undefined && (
          <S.Badge tone="success" variant="soft" size="xs">
            {`rows: ${node.rows}`}
          </S.Badge>
        )}
        {node.dbHits !== undefined && (
          <S.Badge tone="warning" variant="soft" size="xs">
            {`dbHits: ${node.dbHits}`}
          </S.Badge>
        )}
      </S.Stack>
      {node.children.map((child, idx) => (
        <CypherPlanBranch key={`${child.operatorType}-${idx}`} node={child} depth={depth + 1} />
      ))}
    </S.Stack>
  );
}

export function GraphWorkbenchTab({
  tab,
  driver,
  readOnly = false,
  t,
  onUpdateTab,
  onRunCypher,
  onRefreshSchema,
  onExportSvg,
  onCopyText,
  onShortcut,
}: GraphWorkbenchTabProps) {
  const extDriver = driver as ExtendedGraphDriver;
  const [nodeFilter, setNodeFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  // Cypher History & Snippets
  const [cypherHistory, setCypherHistory] = useState<Array<{ cypher: string; ts: number }>>([]);
  const [customSnippets, setCustomSnippets] = useState<Array<{ title: string; cypher: string }>>([]);
  const [showHistoryBar, setShowHistoryBar] = useState(false);
  const [newSnippetTitle, setNewSnippetTitle] = useState('');

  // EXPLAIN / PROFILE Plan view
  const [planResult, setPlanResult] = useState<GraphExplainPlanResult | null>(null);
  const [showPlanView, setShowPlanView] = useState(false);
  const [planShowRaw, setPlanShowRaw] = useState(false);

  // Visual Node / Relationship CRUD panel
  const [showCrudPanel, setShowCrudPanel] = useState(false);
  const [crudMode, setCrudMode] = useState<'createNode' | 'createRel'>('createNode');
  const [nodeLabelsInput, setNodeLabelsInput] = useState('Person');
  const [nodePropsJson, setNodePropsJson] = useState('{\n  "name": "Alice"\n}');
  const [relStartId, setRelStartId] = useState('');
  const [relEndId, setRelEndId] = useState('');
  const [relTypeInput, setRelTypeInput] = useState('KNOWS');
  const [relPropsJson, setRelPropsJson] = useState('{\n  "since": 2026\n}');

  // Selected Node inline Edit / Delete
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [editNodePropsJson, setEditNodePropsJson] = useState('{}');
  const [editNodeReplaceAll, setEditNodeReplaceAll] = useState(false);
  const [confirmDeleteNodeId, setConfirmDeleteNodeId] = useState<string | null>(null);

  const recordAndRunCypher = async (cypherOverride?: string) => {
    const stmt = (cypherOverride ?? tab.cypher).trim();
    if (stmt) {
      setCypherHistory((prev) => [
        { cypher: stmt, ts: Date.now() },
        ...prev.filter((h) => h.cypher !== stmt).slice(0, 29),
      ]);
    }
    setShowPlanView(false);
    await onRunCypher(cypherOverride);
  };

  const handleExplainOrProfile = async (mode: 'EXPLAIN' | 'PROFILE') => {
    if (!extDriver.explainCypher || !tab.cypher.trim()) return;
    setBusy(true);
    setLocalError(null);
    try {
      const res = await extDriver.explainCypher(tab.cypher, mode, {
        database: tab.database || undefined,
      });
      setPlanResult(res);
      setShowPlanView(true);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateNode = async () => {
    if (readOnly || !extDriver.createNode) return;
    setBusy(true);
    setLocalError(null);
    try {
      const labels = nodeLabelsInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const props = nodePropsJson.trim() ? (JSON.parse(nodePropsJson) as Record<string, unknown>) : {};
      await extDriver.createNode(labels, props, tab.database || undefined);
      setShowCrudPanel(false);
      await onRefreshSchema();
      await recordAndRunCypher();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateRelationship = async () => {
    if (readOnly || !extDriver.createRelationship) return;
    if (!relStartId.trim() || !relEndId.trim() || !relTypeInput.trim()) return;
    setBusy(true);
    setLocalError(null);
    try {
      const props = relPropsJson.trim() ? (JSON.parse(relPropsJson) as Record<string, unknown>) : {};
      await extDriver.createRelationship(
        relStartId.trim(),
        relEndId.trim(),
        relTypeInput.trim(),
        props,
        tab.database || undefined,
      );
      setShowCrudPanel(false);
      await onRefreshSchema();
      await recordAndRunCypher();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveNodeProps = async (node: GraphNode) => {
    if (readOnly || !extDriver.updateNode) return;
    setBusy(true);
    setLocalError(null);
    try {
      const props = JSON.parse(editNodePropsJson) as Record<string, unknown>;
      await extDriver.updateNode(node.id, props, {
        replaceAll: editNodeReplaceAll,
        database: tab.database || undefined,
      });
      setEditingNodeId(null);
      await recordAndRunCypher();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteNode = async (node: GraphNode) => {
    if (readOnly || !extDriver.deleteNode) return;
    setBusy(true);
    setLocalError(null);
    try {
      await extDriver.deleteNode(node.id, true, tab.database || undefined);
      setConfirmDeleteNodeId(null);
      onUpdateTab({ selectedNodeId: null });
      await onRefreshSchema();
      await recordAndRunCypher();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRel = async (rel: GraphRelationship) => {
    if (readOnly || !extDriver.deleteRelationship) return;
    setBusy(true);
    setLocalError(null);
    try {
      await extDriver.deleteRelationship(rel.id, tab.database || undefined);
      await recordAndRunCypher();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const { filteredNodes, filteredRelationships } = useMemo(() => {
    const nodes = tab.result?.nodes ?? [];
    const rels = tab.result?.relationships ?? [];
    const q = nodeFilter.trim().toLowerCase();

    const visibleNodes = q
      ? nodes.filter(
          (n) =>
            n.id.toLowerCase().includes(q) ||
            n.labels.some((l) => l.toLowerCase().includes(q)) ||
            JSON.stringify(n.properties).toLowerCase().includes(q),
        )
      : nodes;

    const visibleIds = new Set(visibleNodes.map((n) => n.id));
    const visibleRels = rels.filter(
      (r) => visibleIds.has(r.startNodeId) && visibleIds.has(r.endNodeId),
    );

    return { filteredNodes: visibleNodes, filteredRelationships: visibleRels };
  }, [tab.result, nodeFilter]);

  const selectedNode: GraphNode | null = useMemo(() => {
    if (!tab.selectedNodeId || !tab.result) return null;
    return tab.result.nodes.find((n) => n.id === tab.selectedNodeId) ?? null;
  }, [tab.selectedNodeId, tab.result]);

  const selectedNodeRels: GraphRelationship[] = useMemo(() => {
    if (!selectedNode || !tab.result) return [];
    return tab.result.relationships.filter(
      (r) => r.startNodeId === selectedNode.id || r.endNodeId === selectedNode.id,
    );
  }, [selectedNode, tab.result]);

  const gridColumns: PluginDataGridColumn[] = useMemo(() => {
    const cols = tab.result?.columns ?? [];
    return cols.map((name) => ({
      name,
      type: 'cypher',
    }));
  }, [tab.result]);

  const expandNodeNeighbors = (node: GraphNode) => {
    const numericId = /^\d+$/.test(node.id);
    const cypher = numericId
      ? `MATCH (n)-[r]-(m) WHERE id(n) = ${node.id} OR elementId(n) = '${node.id.replaceAll("'", "\\'")}' RETURN n, r, m LIMIT 50`
      : `MATCH (n)-[r]-(m) WHERE elementId(n) = '${node.id.replaceAll("'", "\\'")}' RETURN n, r, m LIMIT 50`;
    onUpdateTab({ cypher });
    void recordAndRunCypher(cypher);
  };

  const runTemplate = (cypher: string) => {
    onUpdateTab({ cypher });
    void recordAndRunCypher(cypher);
  };

  const viewTabs = useMemo(() => {
    const items: Array<{ id: string; label: string }> = [
      { id: 'graph', label: t('Graph') },
      { id: 'table', label: t('Table') },
      { id: 'json', label: 'JSON' },
    ];
    if (planResult) {
      items.push({ id: 'plan', label: planResult.mode });
    }
    return items;
  }, [t, planResult]);

  const activeViewTabId = showPlanView && planResult ? 'plan' : tab.viewMode;

  const schema = tab.schema;
  const nodeCount = tab.result?.nodes.length ?? 0;
  const relCount = tab.result?.relationships.length ?? 0;
  const displayError = localError || tab.error;

  return (
    <S.Stack
      direction="col"
      layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}
    >
      <Toolbar>
        <S.Badge tone="muted" variant="soft" size="sm">
          {extDriver.isSyntheticFixture
            ? `${tab.database.trim() || 'synthetic'} (SYNTHETIC)`
            : `${tab.database.trim() || 'graph'} (${driver.transportProtocol.toUpperCase()})`}
        </S.Badge>
        {extDriver.isSyntheticFixture && (
          <S.Badge tone="warning" variant="soft" size="xs">
            {t('Synthetic Fixture')}
          </S.Badge>
        )}
        {readOnly && (
          <S.Badge tone="warning" variant="soft" size="xs">
            {t('Read-Only')}
          </S.Badge>
        )}

        <S.Button
          variant="primary"
          size="sm"
          disabled={tab.running || busy}
          loading={tab.running}
          onClick={() => void recordAndRunCypher()}
        >
          {`▶ ${t('Run Cypher')}`}
        </S.Button>

        {extDriver.explainCypher && (
          <>
            <S.Button
              variant="secondary"
              size="xs"
              disabled={tab.running || busy}
              onClick={() => void handleExplainOrProfile('EXPLAIN')}
            >
              {'EXPLAIN'}
            </S.Button>
            <S.Button
              variant="ghost"
              size="xs"
              disabled={tab.running || busy}
              onClick={() => void handleExplainOrProfile('PROFILE')}
            >
              {'PROFILE'}
            </S.Button>
          </>
        )}

        {!readOnly && extDriver.createNode && (
          <S.Button
            variant={showCrudPanel ? 'secondary' : 'ghost'}
            size="xs"
            active={showCrudPanel}
            onClick={() => setShowCrudPanel((v) => !v)}
          >
            <Icon name="plus" size={13} />
            {'Node / Rel'}
          </S.Button>
        )}

        <S.Button
          variant={showHistoryBar ? 'secondary' : 'ghost'}
          size="xs"
          active={showHistoryBar}
          onClick={() => setShowHistoryBar((v) => !v)}
        >
          <Icon name="history" size={13} />
          {'Snippets & History'}
        </S.Button>

        <Spacer />

        <S.Stack direction="row" align="center" gap={6} layout={{ flexShrink: 0 }}>
          <S.Tabs
            variant="pill"
            value={activeViewTabId}
            items={viewTabs}
            onChange={(id) => {
              if (id === 'plan') {
                setShowPlanView(true);
              } else {
                setShowPlanView(false);
                onUpdateTab({ viewMode: id as 'graph' | 'table' | 'json' });
              }
            }}
          />
          <S.Button
            variant="ghost"
            size="xs"
            title={t('Refresh')}
            disabled={tab.running}
            onClick={() => void onRefreshSchema()}
          >
            <Icon name={tab.running ? 'loader' : 'refresh'} size={14} />
          </S.Button>
        </S.Stack>
      </Toolbar>

      {/* Cypher History & Snippets Bar */}
      {showHistoryBar && (
        <S.Stack
          direction="col"
          gap={6}
          layout={{ px: 10, py: 8, flexShrink: 0, surface: 'subtle', border: 'bottom' }}
        >
          <S.Stack direction="row" align="center" gap={6} wrap>
            <S.Text variant="caption" size="xs" tone="muted" weight="medium">
              {'Snippets:'}
            </S.Text>
            {[...CYPHER_SNIPPETS, ...customSnippets].map((s, idx) => (
              <S.Button
                key={`${s.title}-${idx}`}
                variant="outline"
                size="xs"
                title={s.cypher}
                onClick={() => runTemplate(s.cypher)}
              >
                {s.title}
              </S.Button>
            ))}
            <Spacer />
            <S.Input
              size="xs"
              placeholder="Save current as snippet..."
              value={newSnippetTitle}
              onChange={(value) => setNewSnippetTitle(value)}
              layout={{ width: 180 }}
            />
            <S.Button
              variant="secondary"
              size="xs"
              disabled={!newSnippetTitle.trim() || !tab.cypher.trim()}
              onClick={() => {
                setCustomSnippets((prev) => [
                  ...prev,
                  { title: newSnippetTitle.trim(), cypher: tab.cypher.trim() },
                ]);
                setNewSnippetTitle('');
              }}
            >
              {'Save Snippet'}
            </S.Button>
          </S.Stack>

          {cypherHistory.length > 0 && (
            <S.Stack direction="row" align="center" gap={6} wrap>
              <S.Text variant="caption" size="xs" tone="muted" weight="medium">
                {`Recent (${cypherHistory.length}):`}
              </S.Text>
              {cypherHistory.slice(0, 8).map((h, i) => (
                <S.Button
                  key={i}
                  variant="ghost"
                  size="xs"
                  title={h.cypher}
                  onClick={() => onUpdateTab({ cypher: h.cypher })}
                >
                  <S.Text variant="mono" size="xs">
                    {h.cypher.length > 42 ? `${h.cypher.slice(0, 39)}...` : h.cypher}
                  </S.Text>
                </S.Button>
              ))}
            </S.Stack>
          )}
        </S.Stack>
      )}

      {/* Visual Node / Relationship Create Panel */}
      {showCrudPanel && !readOnly && (
        <S.Stack
          direction="col"
          gap={8}
          layout={{ px: 10, py: 8, flexShrink: 0, surface: 'subtle', border: 'bottom' }}
        >
          <S.Stack direction="row" align="center" gap={8}>
            <S.Tabs
              variant="pill"
              value={crudMode}
              items={[
                { id: 'createNode', label: 'Create Node' },
                { id: 'createRel', label: 'Create Relationship' },
              ]}
              onChange={(id) => {
                const next = id as 'createNode' | 'createRel';
                setCrudMode(next);
                if (next === 'createRel' && selectedNode && !relStartId) {
                  setRelStartId(selectedNode.id);
                }
              }}
            />
            <Spacer />
            <S.Button variant="ghost" size="xs" onClick={() => setShowCrudPanel(false)}>
              {t('Cancel')}
            </S.Button>
          </S.Stack>

          {crudMode === 'createNode' ? (
            <S.Stack direction="col" gap={6}>
              <S.Stack direction="row" align="center" gap={6}>
                <S.Input
                  size="xs"
                  placeholder="Labels (comma-separated, e.g. Person, Engineer)"
                  value={nodeLabelsInput}
                  onChange={(value) => setNodeLabelsInput(value)}
                  layout={{ flex: 1, minWidth: 160 }}
                />
                <S.Button
                  variant="primary"
                  size="xs"
                  disabled={busy}
                  onClick={() => void handleCreateNode()}
                >
                  {'CREATE Node'}
                </S.Button>
              </S.Stack>
              <S.CodeEditor
                value={nodePropsJson}
                language="json"
                height={90}
                minimap={false}
                onChange={(d) => setNodePropsJson(d.value)}
              />
            </S.Stack>
          ) : (
            <S.Stack direction="col" gap={6}>
              <S.Stack direction="row" align="center" gap={6} wrap>
                <S.Input
                  size="xs"
                  placeholder="Start Node ID"
                  value={relStartId}
                  onChange={(value) => setRelStartId(value)}
                  layout={{ flex: 1, minWidth: 120 }}
                />
                <S.Input
                  size="xs"
                  placeholder="REL_TYPE"
                  value={relTypeInput}
                  onChange={(value) => setRelTypeInput(value)}
                  layout={{ flex: 1, minWidth: 120 }}
                />
                <S.Input
                  size="xs"
                  placeholder="End Node ID"
                  value={relEndId}
                  onChange={(value) => setRelEndId(value)}
                  layout={{ flex: 1, minWidth: 120 }}
                />
                <S.Button
                  variant="primary"
                  size="xs"
                  disabled={busy || !relStartId.trim() || !relEndId.trim() || !relTypeInput.trim()}
                  onClick={() => void handleCreateRelationship()}
                >
                  {'CREATE Rel'}
                </S.Button>
              </S.Stack>
              <S.CodeEditor
                value={relPropsJson}
                language="json"
                height={80}
                minimap={false}
                onChange={(d) => setRelPropsJson(d.value)}
              />
            </S.Stack>
          )}
        </S.Stack>
      )}

      {schema && (schema.labels.length > 0 || schema.relationshipTypes.length > 0) && (
        <S.Stack
          direction="row"
          align="center"
          gap={4}
          wrap
          layout={{ px: 10, py: 5, flexShrink: 0, surface: 'subtle', border: 'bottom' }}
        >
          {schema.labels.slice(0, 14).map((item) => (
            <S.Button
              key={`lbl-${item.label}`}
              variant="outline"
              size="xs"
              title={`MATCH (n:${escapeCypherIdent(item.label)}) RETURN n LIMIT 25`}
              onClick={() =>
                runTemplate(
                  `MATCH (n:${escapeCypherIdent(item.label)}) OPTIONAL MATCH (n)-[r]-(m) RETURN n, r, m LIMIT 25`,
                )
              }
            >
              <S.Text variant="mono" size="xs" tone="primary">
                {`:${item.label}${item.count !== undefined ? ` (${item.count})` : ''}`}
              </S.Text>
            </S.Button>
          ))}
          {schema.relationshipTypes.slice(0, 10).map((rel) => (
            <S.Button
              key={`rel-${rel}`}
              variant="ghost"
              size="xs"
              title={`MATCH (a)-[r:${escapeCypherIdent(rel)}]->(b) RETURN a, r, b LIMIT 25`}
              onClick={() =>
                runTemplate(`MATCH (a)-[r:${escapeCypherIdent(rel)}]->(b) RETURN a, r, b LIMIT 25`)
              }
            >
              <S.Text variant="mono" size="xs" tone="muted">
                {`-[:${rel}]->`}
              </S.Text>
            </S.Button>
          ))}
        </S.Stack>
      )}

      {displayError && (
        <S.Box layout={{ px: 10, pt: 8, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={displayError} />
        </S.Box>
      )}

      <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
        <S.SplitPane
          direction="vertical"
          initialSize={180}
          minSize={100}
          maxSize={420}
          layout={{ flex: 1, minHeight: 0 }}
        >
          <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0 }}>
            <S.CodeEditor
              value={tab.cypher}
              language="sql"
              lineNumbers="on"
              minimap={false}
              wordWrap="on"
              placeholder="MATCH (n)-[r]->(m) RETURN n, r, m LIMIT 25"
              layout={{ flex: 1, minHeight: 90 }}
              onChange={(detail) => onUpdateTab({ cypher: detail.value })}
              onExecute={() => void recordAndRunCypher()}
              onShortcut={onShortcut}
            />
          </S.Stack>

          <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0 }}>
            {showPlanView && planResult ? (
              <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
                <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
                  <S.Stack direction="row" align="center" gap={8} wrap>
                    <S.Text variant="h3" size="sm" weight="semibold">
                      {`${planResult.mode} Execution Plan`}
                    </S.Text>
                    <S.Badge tone="muted" variant="soft" size="xs">
                      {`${planResult.executionMs} ms`}
                    </S.Badge>
                    <S.Badge tone="muted" variant="soft" size="xs">
                      {`${planResult.rowCount} rows`}
                    </S.Badge>
                    <Spacer />
                    <S.Button
                      variant="ghost"
                      size="xs"
                      onClick={() => setPlanShowRaw((v) => !v)}
                    >
                      {planShowRaw ? 'Plan Tree' : 'Raw JSON'}
                    </S.Button>
                  </S.Stack>
                  {planShowRaw ? (
                    <CodeBlock
                      code={JSON.stringify(planResult.rawPlan ?? planResult, null, 2)}
                      maxHeight={480}
                    />
                  ) : planResult.plan ? (
                    <S.Box surface="card" border="all" radius="none" layout={{ p: 12 }}>
                      <CypherPlanBranch node={planResult.plan} />
                    </S.Box>
                  ) : (
                    <S.Text variant="caption" size="sm" tone="muted">
                      {'No plan tree returned by server.'}
                    </S.Text>
                  )}
                </S.Stack>
              </S.ScrollArea>
            ) : tab.viewMode === 'graph' ? (
              <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
                <Toolbar px={10} py={5} gap={6}>
                  <S.Input
                    type="search"
                    size="xs"
                    placeholder={t('Filter nodes by label or property...')}
                    value={nodeFilter}
                    onChange={(value) => setNodeFilter(value)}
                    layout={{ width: 220 }}
                  />

                  {selectedNode && (
                    <S.Stack direction="row" align="center" gap={6} wrap>
                      <S.Badge tone="primary" variant="soft" size="xs">
                        {`:${selectedNode.labels.join(':') || 'Node'} #${selectedNode.id}`}
                      </S.Badge>
                      <S.Button
                        variant="secondary"
                        size="xs"
                        onClick={() => expandNodeNeighbors(selectedNode)}
                      >
                        {t('Expand Neighbors')}
                      </S.Button>
                      {!readOnly && extDriver.updateNode && (
                        <S.Button
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            setEditingNodeId(selectedNode.id);
                            setEditNodePropsJson(JSON.stringify(selectedNode.properties, null, 2));
                            setEditNodeReplaceAll(false);
                          }}
                        >
                          {'Edit Props'}
                        </S.Button>
                      )}
                      {!readOnly && extDriver.deleteNode && (
                        confirmDeleteNodeId === selectedNode.id ? (
                          <>
                            <S.Button
                              variant="destructive"
                              size="xs"
                              disabled={busy}
                              onClick={() => void handleDeleteNode(selectedNode)}
                            >
                              {'Confirm DETACH DELETE'}
                            </S.Button>
                            <S.Button
                              variant="ghost"
                              size="xs"
                              onClick={() => setConfirmDeleteNodeId(null)}
                            >
                              {t('Cancel')}
                            </S.Button>
                          </>
                        ) : (
                          <S.Button
                            variant="destructive"
                            size="xs"
                            onClick={() => setConfirmDeleteNodeId(selectedNode.id)}
                          >
                            {t('Delete')}
                          </S.Button>
                        )
                      )}
                      {onCopyText && (
                        <S.Button
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            onCopyText(JSON.stringify(selectedNode, null, 2), 'Node JSON')
                          }
                        >
                          {t('Copy JSON')}
                        </S.Button>
                      )}
                    </S.Stack>
                  )}

                  <Spacer />
                  <S.Text variant="mono" size="xs" tone="muted">
                    {`${nodeCount} nodes · ${relCount} relationships`}
                  </S.Text>
                </Toolbar>

                {filteredNodes.length > 0 ? (
                  <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
                    <GraphResultCanvas
                      nodes={filteredNodes}
                      relationships={filteredRelationships}
                      selectedNodeId={tab.selectedNodeId}
                      t={t}
                      onSelectNode={(nodeId) => onUpdateTab({ selectedNodeId: nodeId })}
                      onExpandNode={(node) => {
                        const hit = tab.result?.nodes.find((item) => item.id === node.id);
                        if (hit) expandNodeNeighbors(hit);
                      }}
                      onExportSvg={onExportSvg}
                    />
                  </S.Stack>
                ) : (
                  <EmptyBox
                    icon="database"
                    title={
                      tab.result
                        ? t('No graph nodes in result')
                        : t('Ready to explore graph')
                    }
                    description={
                      tab.result
                        ? t('Query returned tabular records without graph nodes. Switch to Table or JSON view.')
                        : t('Run a Cypher query returning nodes and relationships to explore the graph.')
                    }
                  />
                )}

                {selectedNode && (
                  <S.Stack
                    direction="col"
                    gap={8}
                    layout={{
                      px: 12,
                      py: 8,
                      flexShrink: 0,
                      surface: 'card',
                      border: 'top',
                    }}
                  >
                    <S.Stack direction="row" align="center" gap={8}>
                      <S.Text variant="mono" size="sm" weight="semibold" truncate>
                        {buildNodeCardName(selectedNode)}
                      </S.Text>
                      <Spacer />
                      <S.Text variant="mono" size="xs" tone="muted">
                        {`${Object.keys(selectedNode.properties).length} props · ${selectedNodeRels.length} edges`}
                      </S.Text>
                      <S.Button
                        variant="ghost"
                        size="xs"
                        title={t('Close')}
                        onClick={() => onUpdateTab({ selectedNodeId: null })}
                      >
                        {t('Close')}
                      </S.Button>
                    </S.Stack>

                    {editingNodeId === selectedNode.id ? (
                      <S.Stack direction="col" gap={6}>
                        <S.CodeEditor
                          value={editNodePropsJson}
                          language="json"
                          height={120}
                          minimap={false}
                          onChange={(d) => setEditNodePropsJson(d.value)}
                        />
                        <S.Stack direction="row" align="center" gap={8}>
                          <S.Checkbox
                            checked={editNodeReplaceAll}
                            label="Replace all properties (SET =)"
                            onChange={(checked) => setEditNodeReplaceAll(checked)}
                          />
                          <Spacer />
                          <S.Button
                            variant="ghost"
                            size="xs"
                            onClick={() => setEditingNodeId(null)}
                          >
                            {t('Cancel')}
                          </S.Button>
                          <S.Button
                            variant="primary"
                            size="xs"
                            disabled={busy}
                            onClick={() => void handleSaveNodeProps(selectedNode)}
                          >
                            {'Save Properties'}
                          </S.Button>
                        </S.Stack>
                      </S.Stack>
                    ) : (
                      <S.Stack direction="col" gap={6}>
                        <CodeBlock
                          code={JSON.stringify(selectedNode.properties, null, 2)}
                          maxHeight={140}
                        />
                        {selectedNodeRels.length > 0 && !readOnly && extDriver.deleteRelationship && (
                          <S.Stack direction="row" align="center" gap={6} wrap>
                            {selectedNodeRels.map((rel) => (
                              <S.Stack
                                key={rel.id}
                                direction="row"
                                align="center"
                                gap={4}
                                layout={{
                                  pl: 8,
                                  pr: 4,
                                  py: 2,
                                  surface: 'subtle',
                                  border: 'all',
                                  radius: 'none',
                                }}
                              >
                                <S.Text variant="mono" size="xs">
                                  {`${rel.startNodeId} -[:${rel.type}]-> ${rel.endNodeId}`}
                                </S.Text>
                                <S.Button
                                  variant="destructive"
                                  size="xs"
                                  disabled={busy}
                                  title={t('Delete')}
                                  onClick={() => void handleDeleteRel(rel)}
                                >
                                  <Icon name="x" size={11} />
                                </S.Button>
                              </S.Stack>
                            ))}
                          </S.Stack>
                        )}
                      </S.Stack>
                    )}
                  </S.Stack>
                )}
              </S.Stack>
            ) : tab.viewMode === 'table' ? (
              <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
                <S.DataGrid
                  columns={gridColumns}
                  rows={tab.result?.rows ?? []}
                  loading={tab.running}
                  emptyMessage={t('No Cypher rows returned.')}
                  layout={{ flex: 1, minHeight: 200 }}
                  onShortcut={onShortcut}
                />
              </S.Stack>
            ) : (
              <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
                <S.Box layout={{ p: 12 }}>
                  <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
                    <S.Text variant="mono" size="xs" selectable>
                      {JSON.stringify(
                        tab.result
                          ? {
                              columns: tab.result.columns,
                              rowCount: tab.result.rowCount,
                              nodes: tab.result.nodes,
                              relationships: tab.result.relationships,
                              counters: tab.result.counters,
                              rows: tab.result.rows,
                            }
                          : { status: 'Run a Cypher query to see results.' },
                        null,
                        2,
                      )}
                    </S.Text>
                  </S.Box>
                </S.Box>
              </S.ScrollArea>
            )}
          </S.Stack>
        </S.SplitPane>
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
          {`${tab.result?.rowCount ?? 0} rows`}
        </S.Text>
        <S.Text variant="mono" size="xs" tone="muted">
          {`${nodeCount} nodes`}
        </S.Text>
        <S.Text variant="mono" size="xs" tone="muted">
          {`${relCount} rels`}
        </S.Text>
        {tab.result && (
          <S.Text variant="mono" size="xs" tone="muted">
            {`${tab.result.executionMs} ms`}
          </S.Text>
        )}
        <Spacer />
        <S.Text variant="caption" size="xs" tone="muted">
          {t('Drag nodes to arrange · Scroll to zoom · Double-click a node to expand neighbors')}
        </S.Text>
      </S.Stack>
    </S.Stack>
  );
}
