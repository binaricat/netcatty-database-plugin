import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GraphNode, GraphRelationship } from '../src/drivers/types';
import {
  GRAPH_MAX_ZOOM,
  GRAPH_MIN_ZOOM,
  beginCanvasPan,
  beginNodeDrag,
  buildNodeCardName,
  computeEdgeGeometries,
  createGraphCanvasState,
  endNodeDrag,
  fitGraphToViewport,
  hasGraphPosition,
  limitGraphCanvasInputs,
  GRAPH_MAX_VISIBLE_EDGES,
  GRAPH_MAX_VISIBLE_NODES,
  safeGraphText,
  getNodeDisplayLabel,
  moveCanvasPan,
  moveNodeDrag,
  nudgeNode,
  panBy,
  relayoutGraphCanvas,
  screenToWorld,
  selectNode,
  syncGraphCanvasResult,
  worldToScreen,
  zoomAt,
} from '../src/ui/graphCanvasModel';
import { GraphResultCanvas } from '../src/ui/components/GraphResultCanvas';

const require = createRequire(import.meta.url);
const { validatePluginInlineStyle } = require('../vendor/host-policy/pluginViewStylePolicy.cjs') as {
  validatePluginInlineStyle: (source: string) => string;
};

const TWO_NODES: GraphNode[] = [
  { id: 'n1', labels: ['Person'], properties: { name: 'Alice', role: 'Architect' } },
  { id: 'n2', labels: ['Person'], properties: { name: 'Bob', role: 'Engineer' } },
];

const ONE_REL: GraphRelationship[] = [
  { id: 'r1', type: 'KNOWS', startNodeId: 'n1', endNodeId: 'n2', properties: { since: 2024 } },
];

function decodeHtmlAttr(raw: string): string {
  return raw
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

test('initial layout assigns deterministic finite positions to all nodes', () => {
  const nodes: GraphNode[] = [
    { id: 'a', labels: ['Person'], properties: { name: 'Alice' } },
    { id: 'b', labels: ['Person'], properties: { name: 'Bob' } },
    { id: 'c', labels: ['Company'], properties: { name: 'Acme Labs' } },
    { id: 'd', labels: ['Project'], properties: { title: 'Apollo' } },
    { id: 'e', labels: ['Topic'], properties: { name: 'Graphs' } },
  ];
  const rels: GraphRelationship[] = [
    { id: 'e1', type: 'KNOWS', startNodeId: 'a', endNodeId: 'b', properties: {} },
    { id: 'e2', type: 'WORKS_AT', startNodeId: 'a', endNodeId: 'c', properties: {} },
    { id: 'e3', type: 'WORKS_AT', startNodeId: 'b', endNodeId: 'c', properties: {} },
    { id: 'e4', type: 'LEADS', startNodeId: 'a', endNodeId: 'd', properties: {} },
    { id: 'e5', type: 'TAGGED', startNodeId: 'd', endNodeId: 'e', properties: {} },
  ];

  const first = createGraphCanvasState(nodes, rels, { seed: 7, bounds: { width: 900, height: 600 } });
  const second = createGraphCanvasState(nodes, rels, { seed: 7, bounds: { width: 900, height: 600 } });

  assert.equal(first.nodes.length, 5);
  assert.equal(first.edges.length, 5);
  for (const node of first.nodes) {
    assert.ok(Number.isFinite(node.x), `node ${node.id} x must be finite`);
    assert.ok(Number.isFinite(node.y), `node ${node.id} y must be finite`);
    assert.deepEqual(first.positions[node.id], second.positions[node.id], 'same seed must be deterministic');
  }

  // Ensure nodes are cleanly separated after layout
  for (let i = 0; i < first.nodes.length; i++) {
    for (let j = i + 1; j < first.nodes.length; j++) {
      const dist = Math.hypot(
        first.nodes[i].x - first.nodes[j].x,
        first.nodes[i].y - first.nodes[j].y,
      );
      assert.ok(dist >= 80, `nodes ${first.nodes[i].id} and ${first.nodes[j].id} should not overlap (dist=${dist})`);
    }
  }

  const empty = createGraphCanvasState([], []);
  assert.equal(empty.nodes.length, 0);
  assert.equal(empty.edges.length, 0);

  const single = createGraphCanvasState([nodes[0]], []);
  assert.equal(single.nodes.length, 1);
  assert.ok(Number.isFinite(single.nodes[0].x) && Number.isFinite(single.nodes[0].y));
});

test('dragging node A by (dx, dy) moves only A and updates connected edge endpoints live', () => {
  const initial = createGraphCanvasState(TWO_NODES, ONE_REL, {
    initialPositions: {
      n1: { x: 200, y: 240 },
      n2: { x: 520, y: 240 },
    },
  });
  const edgesBefore = computeEdgeGeometries(initial);
  assert.equal(edgesBefore.length, 1);
  assert.equal(edgesBefore[0].centerStartX, 200);
  assert.equal(edgesBefore[0].centerStartY, 240);
  assert.equal(edgesBefore[0].centerEndX, 520);
  assert.equal(edgesBefore[0].centerEndY, 240);

  const dx = 75;
  const dy = -110;
  const started = beginNodeDrag(initial, 'n1', 300, 300, 1);
  assert.equal(started.selectedNodeId, 'n1');
  assert.equal(started.drag?.kind, 'node');

  const moved = moveNodeDrag(started, 300 + dx, 300 + dy);
  assert.deepEqual(moved.positions.n1, { x: 200 + dx, y: 240 + dy });
  assert.deepEqual(moved.positions.n2, { x: 520, y: 240 });
  assert.equal(moved.drag?.moved, true);

  const edgesAfter = computeEdgeGeometries(moved);
  assert.equal(edgesAfter.length, 1);
  assert.equal(edgesAfter[0].centerStartX, 200 + dx);
  assert.equal(edgesAfter[0].centerStartY, 240 + dy);
  assert.equal(edgesAfter[0].centerEndX, 520);
  assert.equal(edgesAfter[0].centerEndY, 240);
  assert.notEqual(edgesAfter[0].startX, edgesBefore[0].startX);
  assert.notEqual(edgesAfter[0].startY, edgesBefore[0].startY);
  assert.notEqual(edgesAfter[0].angleDeg, edgesBefore[0].angleDeg);
  assert.ok(edgesAfter[0].length > 0);

  // Midpoint stays centered between updated endpoints
  assert.ok(Math.abs(edgesAfter[0].midX - (edgesAfter[0].startX + edgesAfter[0].endX) / 2) < 0.05);
  assert.ok(Math.abs(edgesAfter[0].midY - (edgesAfter[0].startY + edgesAfter[0].endY) / 2) < 0.05);

  const ended = endNodeDrag(moved);
  assert.equal(ended.drag, null);
  assert.deepEqual(ended.positions.n1, { x: 275, y: 130 });
});

test('selectNode updates and clears selectedNodeId and ignores unknown ids', () => {
  const state = createGraphCanvasState(TWO_NODES, ONE_REL);
  assert.equal(state.selectedNodeId, null);

  const selA = selectNode(state, 'n1');
  assert.equal(selA.selectedNodeId, 'n1');

  const selUnknown = selectNode(selA, 'missing-id');
  assert.equal(selUnknown.selectedNodeId, 'n1');

  const selB = selectNode(selA, 'n2');
  assert.equal(selB.selectedNodeId, 'n2');

  const cleared = selectNode(selB, null);
  assert.equal(cleared.selectedNodeId, null);
});

test('syncGraphCanvasResult preserves coordinates of still-present ids and lays out only newcomers', () => {
  const initial = createGraphCanvasState(TWO_NODES, ONE_REL, {
    initialPositions: {
      n1: { x: 180, y: 150 },
      n2: { x: 460, y: 310 },
    },
    selectedNodeId: 'n1',
  });

  // Drag n1 to a custom spot first
  const dragged = endNodeDrag(moveNodeDrag(beginNodeDrag(initial, 'n1', 100, 100), 220, 140));
  assert.deepEqual(dragged.positions.n1, { x: 300, y: 190 });

  // Result updates: n1 and n2 stay, n3 is a newcomer connected to n2
  const updatedNodes: GraphNode[] = [
    ...TWO_NODES,
    { id: 'n3', labels: ['Company'], properties: { name: 'Acme Corp' } },
  ];
  const updatedRels: GraphRelationship[] = [
    ...ONE_REL,
    { id: 'r2', type: 'WORKS_AT', startNodeId: 'n2', endNodeId: 'n3', properties: {} },
  ];

  const synced = syncGraphCanvasResult(dragged, updatedNodes, updatedRels);
  assert.deepEqual(synced.positions.n1, { x: 300, y: 190 }, 'dragged node n1 must keep its position');
  assert.deepEqual(synced.positions.n2, { x: 460, y: 310 }, 'existing node n2 must keep its position');
  assert.ok(synced.positions.n3, 'newcomer n3 must receive coordinates');
  assert.ok(Number.isFinite(synced.positions.n3.x) && Number.isFinite(synced.positions.n3.y));
  assert.equal(synced.selectedNodeId, 'n1');
  assert.equal(synced.edges.length, 2);

  // Relayout resets coordinates cleanly
  const relaid = relayoutGraphCanvas(synced, { seed: 2 });
  assert.equal(relaid.nodes.length, 3);
  for (const node of relaid.nodes) {
    assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y));
  }
});

test('viewport pan, zoomAt, and screen/world mapping remain consistent for node drags after zoom', () => {
  const initial = createGraphCanvasState(TWO_NODES, ONE_REL, {
    initialPositions: {
      n1: { x: 200, y: 200 },
      n2: { x: 420, y: 200 },
    },
  });

  // Pan viewport
  const panned = panBy(initial, 60, -40);
  assert.deepEqual(panned.viewport, { x: 60, y: -40, zoom: 1 });

  // Interactive background pan
  const panDragged = endNodeDrag(moveCanvasPan(beginCanvasPan(panned, 100, 100), 140, 130));
  assert.deepEqual(panDragged.viewport, { x: 100, y: -10, zoom: 1 });

  // Screen <-> world round-trip
  const anchorScreen = { x: 350, y: 250 };
  const worldBeforeZoom = screenToWorld(panDragged.viewport, anchorScreen);
  const zoomed = zoomAt(panDragged, 2.0, anchorScreen.x, anchorScreen.y);
  assert.equal(zoomed.viewport.zoom, 2.0);
  const screenAfterZoom = worldToScreen(zoomed.viewport, worldBeforeZoom);
  assert.ok(Math.abs(screenAfterZoom.x - anchorScreen.x) < 0.05, 'zoom anchor x stays stationary');
  assert.ok(Math.abs(screenAfterZoom.y - anchorScreen.y) < 0.05, 'zoom anchor y stays stationary');

  // Dragging n1 by (100, 50) screen px at 2x zoom must move world position by (50, 25)
  // so that its screen position moves by exactly (100, 50) screen px!
  const nodeScreenBefore = worldToScreen(zoomed.viewport, zoomed.positions.n1);
  const afterDrag = endNodeDrag(
    moveNodeDrag(beginNodeDrag(zoomed, 'n1', nodeScreenBefore.x, nodeScreenBefore.y), nodeScreenBefore.x + 100, nodeScreenBefore.y + 50),
  );
  assert.deepEqual(afterDrag.positions.n1, { x: 250, y: 225 });
  const nodeScreenAfter = worldToScreen(afterDrag.viewport, afterDrag.positions.n1);
  assert.ok(Math.abs(nodeScreenAfter.x - (nodeScreenBefore.x + 100)) < 0.05);
  assert.ok(Math.abs(nodeScreenAfter.y - (nodeScreenBefore.y + 50)) < 0.05);

  // Zoom clamping bounds
  assert.equal(zoomAt(zoomed, 99, 0, 0).viewport.zoom, GRAPH_MAX_ZOOM);
  assert.equal(zoomAt(zoomed, 0.01, 0, 0).viewport.zoom, GRAPH_MIN_ZOOM);

  // Fit to viewport produces finite centered transform
  const fitted = fitGraphToViewport(afterDrag, 800, 500, 60);
  assert.ok(fitted.viewport.zoom >= GRAPH_MIN_ZOOM && fitted.viewport.zoom <= GRAPH_MAX_ZOOM);
  assert.ok(Number.isFinite(fitted.viewport.x) && Number.isFinite(fitted.viewport.y));

  // Keyboard nudge updates node coordinates directly in world space
  const nudged = nudgeNode(fitted, 'n2', -24, 24);
  assert.deepEqual(nudged.positions.n2, { x: 396, y: 224 });
});

test('computeEdgeGeometries separates parallel bidirectional edges and handles self-loops', () => {
  const rels: GraphRelationship[] = [
    { id: 'r1', type: 'KNOWS', startNodeId: 'n1', endNodeId: 'n2', properties: {} },
    { id: 'r2', type: 'MENTORS', startNodeId: 'n2', endNodeId: 'n1', properties: {} },
    { id: 'r3', type: 'FOLLOWS', startNodeId: 'n1', endNodeId: 'n1', properties: {} },
  ];
  const state = createGraphCanvasState(TWO_NODES, rels, {
    initialPositions: {
      n1: { x: 200, y: 250 },
      n2: { x: 520, y: 250 },
    },
  });
  const geoms = computeEdgeGeometries(state);
  assert.equal(geoms.length, 3);

  const g1 = geoms.find((g) => g.id === 'r1')!;
  const g2 = geoms.find((g) => g.id === 'r2')!;
  const loop = geoms.find((g) => g.id === 'r3')!;

  assert.notEqual(g1.midY, g2.midY, 'parallel edges between same pair must offset perpendicularly');
  assert.ok(g1.labelAngleDeg >= -90 && g1.labelAngleDeg <= 90, 'label stays upright');
  assert.ok(g2.labelAngleDeg >= -90 && g2.labelAngleDeg <= 90, 'reverse edge label stays upright');
  assert.equal(loop.isSelfLoop, true);
  assert.ok(Number.isFinite(loop.midX) && Number.isFinite(loop.midY));
});

test('GraphResultCanvas renders accessible pure-HTML graph nodes/edges with policy-valid inline styles and zero er-canvas/svg/canvas', () => {
  const html = renderToStaticMarkup(
    React.createElement(GraphResultCanvas, {
      nodes: TWO_NODES,
      relationships: ONE_REL,
      selectedNodeId: 'n1',
    }),
  );

  // Accessible canvas region and node names
  assert.match(html, /role="application"/);
  assert.match(html, /aria-label="Graph result canvas"/);
  assert.ok(html.includes(buildNodeCardName(TWO_NODES[0])), 'Alice accessible name rendered');
  assert.ok(html.includes(buildNodeCardName(TWO_NODES[1])), 'Bob accessible name rendered');
  assert.match(html, />Alice</);
  assert.match(html, />Bob</);
  assert.match(html, />KNOWS</);
  assert.match(html, /is-selected/);

  // Strictly no er-canvas widget, no SVG, no Canvas, no draggable attribute
  assert.equal(html.includes('data-plugin-widget="er-canvas"'), false);
  assert.equal(/<svg\b/i.test(html), false, 'must not emit <svg>');
  assert.equal(/<canvas\b/i.test(html), false, 'must not emit <canvas>');
  assert.equal(/\bdraggable=/i.test(html), false, 'must not emit HTML draggable attribute');

  // Every inline style attribute must pass Netcatty host style policy
  const styleMatches = [...html.matchAll(/\bstyle="([^"]*)"/g)];
  assert.ok(styleMatches.length >= 4, 'expected inline transform styles on world, edges, and nodes');
  for (const match of styleMatches) {
    const cssDecls = decodeHtmlAttr(match[1]);
    assert.doesNotThrow(
      () => validatePluginInlineStyle(cssDecls),
      `Inline style failed host policy: ${cssDecls}`,
    );
  }
});

test('shared canvas accepts engine-agnostic vertices and edges without Neo4j-only fields', () => {
  const vertices = [
    { id: 'vid-1', labels: ['player'], properties: { name: 'Lin' } },
    { id: 'vid-2' },
  ];
  const edges = [
    { id: 'e-follow', type: 'follows', startNodeId: 'vid-1', endNodeId: 'vid-2' },
  ];
  const initial = createGraphCanvasState(vertices, edges);
  assert.equal(initial.nodes.length, 2);
  assert.equal(initial.edges.length, 1);
  assert.equal(initial.edges[0].type, 'follows');
  assert.equal(getNodeDisplayLabel(vertices[0]), 'Lin');
  assert.equal(getNodeDisplayLabel(vertices[1]), '#vid-2');
  const dragged = beginNodeDrag(initial, 'vid-1', 0, 0);
  const moved = moveNodeDrag(dragged, 80, 0);
  const before = computeEdgeGeometries(initial)[0];
  const after = computeEdgeGeometries(moved)[0];
  assert.equal(moved.positions['vid-2'].x, initial.positions['vid-2'].x);
  assert.ok(Math.abs(after.startX - before.startX) > 1);
  assert.equal(after.targetId, 'vid-2');
});

test('large graphs are capped so the rendered tree stays within the host view budget', () => {
  const nodes = Array.from({ length: 1000 }, (_, i) => ({ id: `n${i}` }));
  const edges = Array.from({ length: 800 }, (_, i) => ({
    id: `e${i}`,
    startNodeId: `n${i}`,
    endNodeId: `n${i + 1}`,
  }));
  const limited = limitGraphCanvasInputs(nodes, edges);
  assert.equal(limited.nodes.length, GRAPH_MAX_VISIBLE_NODES);
  assert.ok(limited.edges.length <= GRAPH_MAX_VISIBLE_EDGES);
  assert.ok(limited.truncation);
  assert.equal(limited.truncation?.nodeTotal, 1000);
  const state = createGraphCanvasState(nodes, edges);
  assert.equal(state.nodes.length, GRAPH_MAX_VISIBLE_NODES);
  assert.ok(state.edges.length <= GRAPH_MAX_VISIBLE_EDGES);
  assert.ok(state.truncation && state.truncation.hiddenNodes > 0);
});

test('position records keep unusual string ids and labels tolerate odd property values', () => {
  const nodes = [
    { id: '__proto__', properties: { name: 'Proto' } },
    { id: 'constructor', properties: { name: { toString: 'ordinary property' } } },
  ];
  const state = createGraphCanvasState(nodes, []);
  assert.equal(state.nodes.length, 2);
  assert.equal(hasGraphPosition(state.positions, '__proto__'), true);
  assert.equal(hasGraphPosition(state.positions, 'constructor'), true);
  assert.ok(Number.isFinite(state.positions['__proto__'].x));
  assert.equal(typeof safeGraphText({ toString: 'ordinary property' }), 'string');
  assert.doesNotThrow(() => getNodeDisplayLabel(nodes[1]));
});
