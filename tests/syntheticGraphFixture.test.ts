import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

const require = createRequire(import.meta.url);
const { validatePluginInlineStyle } = require('../vendor/host-policy/pluginViewStylePolicy.cjs') as {
  validatePluginInlineStyle: (source: string) => string;
};

function decodeHtmlAttr(raw: string): string {
  return raw
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function getDirectChildDivClasses(html: string, parentClass: string): string[] {
  const startMatch = new RegExp(`<div\\b[^>]*class="[^"]*\\b${parentClass}\\b[^"]*"[^>]*>`).exec(html);
  assert.ok(startMatch, `Expected container .${parentClass} in rendered HTML`);
  const tagRe = /<\/?div\b[^>]*>/g;
  tagRe.lastIndex = startMatch.index + startMatch[0].length;
  let depth = 1;
  const directChildren: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html)) !== null) {
    const token = match[0];
    if (token.startsWith('</div')) {
      depth -= 1;
      if (depth === 0) break;
    } else {
      if (depth === 1) {
        const cls = token.match(/\bclass="([^"]*)"/)?.[1] ?? '';
        directChildren.push(cls);
      }
      depth += 1;
    }
  }
  assert.equal(depth, 0, `Expected balanced <div> tags inside .${parentClass}`);
  return directChildren;
}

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

  const html = renderToStaticMarkup(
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
  assert.match(html, /role="application"/);
  assert.match(html, /aria-label="Graph result canvas"/);
  assert.match(html, /synthetic \(SYNTHETIC\)/);
  assert.match(html, /Synthetic Fixture/);
  assert.match(html, /Read-Only/);

  // Named fixture nodes and incident edges rendered in the canvas
  assert.match(html, /Alice Chen \(:Person #1\)/);
  assert.match(html, /Bob Patel \(:Person #2\)/);
  assert.match(html, /Carol Diaz \(:Person #3\)/);
  assert.match(html, /Acme Labs \(:Company #4\)/);
  assert.match(html, /Apollo Graph \(:Project #5\)/);
  assert.match(html, /Property Graphs \(:Topic #6\)/);
  assert.match(html, /ndb-graph-edge-line/);
  assert.match(html, /KNOWS/);
  assert.match(html, /WORKS_AT/);

  // Node inspector renders as a sibling of ndb-graph-canvas-host inside ndb-graph-result-wrap with a Close control
  assert.deepEqual(
    getDirectChildDivClasses(html, 'ndb-graph-result-wrap'),
    ['ndb-subtoolbar', 'ndb-graph-canvas-host', 'ndb-graph-inspector'],
  );
  const inspectorHtml = html.slice(html.indexOf('<div class="ndb-graph-inspector">'));
  assert.match(inspectorHtml, /ndb-graph-inspector-head/);
  assert.match(inspectorHtml, /<strong[^>]*>Alice Chen \(:Person #1\)<\/strong>/);
  assert.match(inspectorHtml, /<button[^>]*aria-label="Close"[^>]*>Close<\/button>/);

  // When no node is selected, the inspector is absent and only the toolbar + canvas host remain
  const unselectedHtml = renderToStaticMarkup(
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
  assert.equal(unselectedHtml.includes('ndb-graph-inspector'), false);
  assert.deepEqual(
    getDirectChildDivClasses(unselectedHtml, 'ndb-graph-result-wrap'),
    ['ndb-subtoolbar', 'ndb-graph-canvas-host'],
  );

  // Host Remote DOM safety invariants: zero er-canvas, zero <svg>, zero <canvas>
  assert.equal(html.includes('er-canvas'), false, 'Synthetic graph must use GraphResultCanvas, not er-canvas');
  assert.equal(/<svg\b/i.test(html), false, 'Synthetic graph canvas must not emit inline <svg>');
  assert.equal(/<canvas\b/i.test(html), false, 'Synthetic graph canvas must not emit inline <canvas>');

  // Every emitted inline style must pass the pinned Netcatty host stylesheet policy
  for (const match of html.matchAll(/\sstyle="([^"]*)"/g)) {
    const raw = decodeHtmlAttr(match[1]);
    assert.doesNotThrow(
      () => validatePluginInlineStyle(raw),
      `Inline style must pass host policy: ${raw}`,
    );
  }
});

test('WelcomeView renders the Open Synthetic Graph quick-start button when wired', () => {
  const t = createUiTranslator('en');
  const html = renderToStaticMarkup(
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
  assert.match(html, /Open Synthetic Graph/);
  assert.match(html, /in-memory property graph fixture/i);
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

  const neutralHtml = renderToStaticMarkup(
    React.createElement(GraphWorkbenchTab, {
      tab: baseTab,
      driver,
      t,
      onUpdateTab() {},
      onRunCypher: async () => {},
      onRefreshSchema: async () => {},
    }),
  );
  assert.match(neutralHtml, /graph \(BOLT\)/);
  assert.equal(/neo4j/i.test(neutralHtml), false, 'empty tab.database must not fabricate a branded engine fallback');

  const explicitHtml = renderToStaticMarkup(
    React.createElement(GraphWorkbenchTab, {
      tab: { ...baseTab, database: 'analytics' },
      driver,
      t,
      onUpdateTab() {},
      onRunCypher: async () => {},
      onRefreshSchema: async () => {},
    }),
  );
  assert.match(explicitHtml, /analytics \(BOLT\)/);
});
