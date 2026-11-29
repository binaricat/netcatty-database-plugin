import React, { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/style.css';
import type { GraphNode, GraphRelationship } from '../src/drivers/types';
import { GraphResultCanvas } from '../src/ui/components/GraphResultCanvas';
import { buildNodeCardName, type GraphPoint } from '../src/ui/graphCanvasModel';

const FIXTURE_NODES: GraphNode[] = [
  {
    id: '1',
    labels: ['Person'],
    properties: { name: 'Alice Chen', role: 'Graph Architect', team: 'Core' },
  },
  {
    id: '2',
    labels: ['Person'],
    properties: { name: 'Bob Patel', role: 'Staff Engineer', team: 'Platform' },
  },
  {
    id: '3',
    labels: ['Person'],
    properties: { name: 'Carol Diaz', role: 'Data Lead', team: 'Analytics' },
  },
  {
    id: '4',
    labels: ['Company'],
    properties: { name: 'Acme Labs', industry: 'Infrastructure', founded: 2019 },
  },
  {
    id: '5',
    labels: ['Project'],
    properties: { title: 'Apollo Graph', status: 'Active', quarter: 'Q4' },
  },
  {
    id: '6',
    labels: ['Topic'],
    properties: { name: 'Cypher Query', category: 'Database' },
  },
];

const FIXTURE_RELATIONSHIPS: GraphRelationship[] = [
  { id: '101', type: 'KNOWS', startNodeId: '1', endNodeId: '2', properties: { since: 2022 } },
  { id: '102', type: 'MENTORS', startNodeId: '2', endNodeId: '1', properties: { topic: 'Bolt' } },
  { id: '103', type: 'WORKS_AT', startNodeId: '1', endNodeId: '4', properties: { role: 'Principal' } },
  { id: '104', type: 'WORKS_AT', startNodeId: '2', endNodeId: '4', properties: { role: 'Staff' } },
  { id: '105', type: 'LEADS', startNodeId: '1', endNodeId: '5', properties: { primary: true } },
  { id: '106', type: 'CONTRIBUTES', startNodeId: '3', endNodeId: '5', properties: { commits: 142 } },
  { id: '107', type: 'SPONSORS', startNodeId: '4', endNodeId: '5', properties: { budget: 'Tier-1' } },
  { id: '108', type: 'USES', startNodeId: '5', endNodeId: '6', properties: { version: 5 } },
];

const FIXTURE_CYPHER =
  'MATCH (n)-[r]->(m) WHERE n:Person OR n:Company OR n:Project RETURN n, r, m LIMIT 50';

function GraphCanvasSmokeApp() {
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>('1');
  const [filterText, setFilterText] = useState('');
  const [livePositions, setLivePositions] = useState<Record<string, GraphPoint>>({});
  const [expandedLog, setExpandedLog] = useState<string>('');

  const { visibleNodes, visibleRels } = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const nodes = q
      ? FIXTURE_NODES.filter(
          (n) =>
            n.id.toLowerCase().includes(q) ||
            n.labels.some((l) => l.toLowerCase().includes(q)) ||
            JSON.stringify(n.properties).toLowerCase().includes(q),
        )
      : FIXTURE_NODES;
    const idSet = new Set(nodes.map((n) => n.id));
    const rels = FIXTURE_RELATIONSHIPS.filter(
      (r) => idSet.has(r.startNodeId) && idSet.has(r.endNodeId),
    );
    return { visibleNodes: nodes, visibleRels: rels };
  }, [filterText]);

  const selectedNode = useMemo(
    () => FIXTURE_NODES.find((n) => n.id === selectedNodeId) ?? null,
    [selectedNodeId],
  );

  const selectedRels = useMemo(() => {
    if (!selectedNode) return [];
    return FIXTURE_RELATIONSHIPS.filter(
      (r) => r.startNodeId === selectedNode.id || r.endNodeId === selectedNode.id,
    );
  }, [selectedNode]);

  const selectedPos = selectedNode ? livePositions[selectedNode.id] : undefined;

  return (
    <div className="ndb-workbench" data-theme="dark" style={{ height: '100vh', width: '100vw' }}>
      <div className="ndb-topbar">
        <div className="ndb-topbar-left">
          <strong className="ndb-brand-title">Neo4j Graph Result Canvas · Interactive Smoke</strong>
          <span className="ndb-context-chip ndb-mono">neo4j (BOLT)</span>
        </div>
        <div className="ndb-topbar-right">
          <span className="ndb-muted ndb-mono">{`${visibleNodes.length} nodes · ${visibleRels.length} relationships`}</span>
        </div>
      </div>

      <div className="ndb-graph-chips-bar">
        <span className="ndb-muted ndb-mono" style={{ fontSize: '11px' }}>Cypher:</span>
        <span className="ndb-tag ndb-mono">{FIXTURE_CYPHER}</span>
        {expandedLog && <span className="ndb-tag ndb-tag-ssh ndb-mono">{expandedLog}</span>}
      </div>

      <div className="ndb-graph-result-wrap">
        <div className="ndb-subtoolbar">
          <div className="ndb-compact-search">
            <input
              type="text"
              style={{ width: '240px', paddingLeft: '10px' }}
              placeholder="Filter nodes by label or property..."
              value={filterText}
              onChange={(e) => setFilterText(e.currentTarget.value)}
            />
          </div>
          {selectedNode && (
            <div className="ndb-er-selection">
              <span className="ndb-tag ndb-mono">
                {`:${selectedNode.labels.join(':') || 'Node'} #${selectedNode.id}`}
              </span>
              {selectedPos && (
                <span className="ndb-tag ndb-tag-ok ndb-mono">
                  {`(${Math.round(selectedPos.x)}, ${Math.round(selectedPos.y)})`}
                </span>
              )}
            </div>
          )}
          <div className="ndb-spacer" />
          <span className="ndb-muted ndb-mono">
            {`${visibleNodes.length} nodes · ${visibleRels.length} relationships`}
          </span>
        </div>

        <div className="ndb-graph-canvas-host">
          <GraphResultCanvas
            nodes={visibleNodes}
            relationships={visibleRels}
            selectedNodeId={selectedNodeId}
            onSelectNode={(id) => setSelectedNodeId(id)}
            onExpandNode={(node) => setExpandedLog(`Expand requested: ${buildNodeCardName(node)}`)}
            onNodePositionChange={(nodeId, pos) => {
              setLivePositions((prev) => ({ ...prev, [nodeId]: pos }));
            }}
          />
        </div>

        {selectedNode && (
          <div className="ndb-graph-inspector">
            <div className="ndb-graph-inspector-head">
              <strong className="ndb-mono">{buildNodeCardName(selectedNode)}</strong>
              <span className="ndb-muted ndb-mono">
                {`${Object.keys(selectedNode.properties).length} props · ${selectedRels.length} edges`}
              </span>
            </div>
            <pre className="ndb-code-pre ndb-mono">
              {JSON.stringify(selectedNode.properties, null, 2)}
            </pre>
          </div>
        )}
      </div>

      <div className="ndb-result-strip ndb-mono">
        <span>{`${visibleRels.length} rows`}</span>
        <span>{`${visibleNodes.length} nodes`}</span>
        <span>{`${visibleRels.length} rels`}</span>
        <span>4 ms</span>
        <span className="ndb-spacer" />
        <span className="ndb-muted">
          Drag nodes to arrange · Scroll to zoom · Double-click a node to expand neighbors
        </span>
      </div>
    </div>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(<GraphCanvasSmokeApp />);
}
