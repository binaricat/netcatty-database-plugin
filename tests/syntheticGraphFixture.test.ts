import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderSemantic } from './_semanticTestHelper';
import { createUiTranslator } from '../src/ui/i18n';
import { Neo4jDriver } from '../src/drivers/neo4jDriver';
import {
  SYNTHETIC_GRAPH_CONNECTION_ID,
  SYNTHETIC_GRAPH_DATABASE,
  SYNTHETIC_GRAPH_DEFAULT_CYPHER,
  SYNTHETIC_GRAPH_EDGES,
  SYNTHETIC_GRAPH_NODES,
  createSyntheticGraphFixtureDriver,
  createSyntheticGraphFixtureSession,
  isSyntheticGraphFixtureDriver,
} from '../src/ui/syntheticGraphFixture';
import type { GraphWorkbenchTabState } from '../src/ui/types';

// @remote-dom/core references browser DOM base classes at module load time in Node SSR tests.
const g = globalThis as Record<string, unknown>;
for (const name of ['HTMLElement', 'Element', 'Node', 'MutationObserver', 'DocumentFragment', 'Text', 'Comment']) {
  if (typeof g[name] === 'undefined') g[name] = class {};
}

const [{ GraphWorkbenchTab }, { WelcomeView }] = await Promise.all([
  import('../src/ui/components/GraphWorkbenchTab'),
  import('../src/ui/components/WelcomeView'),
]);

test('synthetic graph fixture session is clearly labeled, read-only, and engine-agnostic at input level', async () => {
  const session = createSyntheticGraphFixtureSession();
  assert.equal(session.connectionId, SYNTHETIC_GRAPH_CONNECTION_ID);
  assert.equal(session.family, 'graph');
  assert.equal(session.activeDatabase, SYNTHETIC_GRAPH_DATABASE);
  assert.equal(session.connection.readOnly, true);
  assert.match(session.connection.name, /Synthetic/i);
  assert.ok(isSyntheticGraphFixtureDriver(session.driver));
  const driver = session.driver;

  const schema = await driver.getSchemaSummary();
  assert.equal(schema.database, SYNTHETIC_GRAPH_DATABASE);
  assert.ok(schema.labels.some((item) => item.label === 'Person'));
  assert.ok(schema.relationshipTypes.includes('KNOWS'));

  const result = await driver.executeCypher(SYNTHETIC_GRAPH_DEFAULT_CYPHER);
  assert.equal(result.nodes.length, SYNTHETIC_GRAPH_NODES.length);
  assert.equal(result.relationships.length, SYNTHETIC_GRAPH_EDGES.length);
  assert.equal(result.rowCount, SYNTHETIC_GRAPH_EDGES.length);

  await assert.rejects(
    () => driver.executeCypher('CREATE (n:Person {name: "Mallory"}) RETURN n'),
    /read-only/i,
  );
});

test('synthetic graph fixture driver filters by label, relationship type, and neighbor expansion', async () => {
  const driver = createSyntheticGraphFixtureDriver();

  const byRel = await driver.executeCypher('MATCH (a)-[r:`WORKS_AT`]->(b) RETURN a, r, b LIMIT 25');
  assert.equal(byRel.relationships.length, 2);
  assert.ok(byRel.relationships.every((rel) => rel.type === 'WORKS_AT'));
  assert.equal(byRel.nodes.length, 3);

  const byLabel = await driver.executeCypher(
    'MATCH (n:`Company`) OPTIONAL MATCH (n)-[r]-(m) RETURN n, r, m LIMIT 25',
  );
  assert.ok(byLabel.nodes.some((node) => node.labels.includes('Company')));
  assert.ok(byLabel.relationships.length >= 2);

  const neighbors = await driver.executeCypher(
    "MATCH (n)-[r]-(m) WHERE id(n) = 1 OR elementId(n) = '1' RETURN n, r, m LIMIT 50",
  );
  assert.ok(neighbors.nodes.some((node) => node.id === '1'));
  assert.ok(neighbors.relationships.every((rel) => rel.startNodeId === '1' || rel.endNodeId === '1'));
  assert.equal(neighbors.relationships.length, 4);
});

test('synthetic graph fixture paints the real GraphResultCanvas through GraphWorkbenchTab', async () => {
  const session = createSyntheticGraphFixtureSession();
  assert.ok(isSyntheticGraphFixtureDriver(session.driver));
  const driver = session.driver;
  assert.equal(driver.family, 'graph');

  const schema = await driver.getSchemaSummary();
  const result = await driver.executeCypher(SYNTHETIC_GRAPH_DEFAULT_CYPHER);
  const t = createUiTranslator('en');

  const tab: GraphWorkbenchTabState = {
    id: 'tab-synthetic-graph',
    connectionId: session.connectionId,
    kind: 'graph',
    title: `${session.connection.name} · Graph`,
    database: session.activeDatabase,
    cypher: SYNTHETIC_GRAPH_DEFAULT_CYPHER,
    viewMode: 'graph',
    result,
    schema,
    selectedNodeId: '1',
    running: false,
  };

  const rendered = renderSemantic(
    React.createElement(GraphWorkbenchTab, {
      tab,
      driver,
      readOnly: true,
      t,
      onUpdateTab() {},
      onRunCypher: async () => {},
      onRefreshSchema: async () => {},
    }),
  );

  // Real shared GraphResultCanvas assertions
  assert.match(rendered.text, /synthetic \(SYNTHETIC\)/);
  assert.match(rendered.text, /Synthetic Fixture/);
  assert.match(rendered.text, /Read-Only/);

  // Named fixture nodes and incident edges rendered in the semantic graph tree
  assert.match(rendered.markup, /Alice Chen/);
  assert.match(rendered.markup, /Bob Patel/);
  assert.match(rendered.markup, /Carol Diaz/);
  assert.match(rendered.markup, /Acme Labs/);
  assert.match(rendered.markup, /Apollo Graph/);
  assert.match(rendered.markup, /Property Graphs/);
  assert.match(rendered.markup, /KNOWS/);
  assert.match(rendered.markup, /WORKS_AT/);

  // Node inspector renders for selected node with a Close control
  assert.match(rendered.text, /Alice Chen \(:Person #1\)/);
  assert.match(rendered.text, /Close/);

  // When no node is selected, the selected node inspector header is absent
  const unselected = renderSemantic(
    React.createElement(GraphWorkbenchTab, {
      tab: { ...tab, selectedNodeId: null },
      driver,
      readOnly: true,
      t,
      onUpdateTab() {},
      onRunCypher: async () => {},
      onRefreshSchema: async () => {},
    }),
  );
  assert.equal(unselected.text.includes('Alice Chen (:Person #1)'), false);

  // Semantic v2 safety invariants: zero inline <svg>, zero <canvas>
  assert.equal(/<svg\b/i.test(rendered.markup), false, 'Synthetic graph canvas must not emit inline <svg>');
  assert.equal(/<canvas\b/i.test(rendered.markup), false, 'Synthetic graph canvas must not emit inline <canvas>');
});

test('WelcomeView renders the Open Synthetic Graph quick-start button when wired', () => {
  const t = createUiTranslator('en');
  const rendered = renderSemantic(
    React.createElement(WelcomeView, {
      connections: [],
      connectedIds: new Set<string>(),
      connectingId: null,
      theme: 'dark',
      t,
      onNewConnection() {},
      onOpenSqliteFile() {},
      onLaunchSampleSqlite() {},
      onOpenSyntheticGraph() {},
      onConnect() {},
      onEdit() {},
    }),
  );
  assert.match(rendered.text, /Open Synthetic Graph/);
  assert.match(rendered.text, /in-memory property graph fixture/i);
});

test('GraphWorkbenchTab uses a neutral toolbar fallback when no database name is known and preserves explicit names', () => {
  const t = createUiTranslator('en');
  const driver = new Neo4jDriver();

  const baseTab: GraphWorkbenchTabState = {
    id: 'tab-live-graph-neutral',
    connectionId: 'conn-graph-1',
    kind: 'graph',
    title: 'Local Graph · Graph',
    database: '',
    cypher: 'MATCH (n) RETURN n LIMIT 10',
    viewMode: 'graph',
    result: {
      cypher: 'MATCH (n) RETURN n LIMIT 10',
      columns: ['n'],
      rows: [['Alice']],
      nodes: [{ id: '1', labels: ['Person'], properties: { name: 'Alice' } }],
      relationships: [],
      rowCount: 1,
      executionMs: 2,
      truncated: false,
    },
    schema: null,
    selectedNodeId: null,
    running: false,
  };

  const neutral = renderSemantic(
    React.createElement(GraphWorkbenchTab, {
      tab: baseTab,
      driver,
      t,
      onUpdateTab() {},
      onRunCypher: async () => {},
      onRefreshSchema: async () => {},
    }),
  );
  assert.match(neutral.text, /graph \(BOLT\)/);
  assert.equal(/neo4j/i.test(neutral.text), false, 'empty tab.database must not fabricate a branded engine fallback');

  const explicit = renderSemantic(
    React.createElement(GraphWorkbenchTab, {
      tab: { ...baseTab, database: 'analytics' },
      driver,
      t,
      onUpdateTab() {},
      onRunCypher: async () => {},
      onRefreshSchema: async () => {},
    }),
  );
  assert.match(explicit.text, /analytics \(BOLT\)/);
});
