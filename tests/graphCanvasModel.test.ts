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
  getGraphKineticEnergy,
  getGraphMaxSpeed,
  hasGraphPosition,
  isGraphSimulationActive,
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
  stepGraphSimulation,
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

test('instant moveNodeDrag repositions pinned node A by (dx, dy) and updates connected edge endpoints live', () => {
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
  const edges = [
    { id: 'e-weird', type: 'LINKS', startNodeId: '__proto__', endNodeId: 'constructor' },
  ];
  const state = createGraphCanvasState(nodes, edges);
  assert.equal(state.nodes.length, 2);
  assert.equal(hasGraphPosition(state.positions, '__proto__'), true);
  assert.equal(hasGraphPosition(state.positions, 'constructor'), true);
  assert.ok(Number.isFinite(state.positions['__proto__'].x));
  assert.equal(typeof safeGraphText({ toString: 'ordinary property' }), 'string');
  assert.doesNotThrow(() => getNodeDisplayLabel(nodes[1]));

  const dragged = moveNodeDrag(beginNodeDrag(state, '__proto__', 100, 100), 320, 180);
  const stepped = stepGraphSimulation(dragged, 32);
  assert.equal(hasGraphPosition(stepped.positions, '__proto__'), true);
  assert.equal(hasGraphPosition(stepped.positions, 'constructor'), true);
  assert.ok(Number.isFinite(stepped.positions['constructor'].x));
  assert.ok(Number.isFinite(stepped.positions['constructor'].y));
});

test('elastic drag pins the dragged node at the pointer-mapped world position across simulation steps', () => {
  const base = createGraphCanvasState(TWO_NODES, ONE_REL, {
    initialPositions: {
      n1: { x: 200, y: 240 },
      n2: { x: 380, y: 240 },
    },
  });
  const zoomed = zoomAt(base, 1.5, 200, 240);
  const started = beginNodeDrag(zoomed, 'n1', 300, 300, 1);
  const moved = moveNodeDrag(started, 300 - 300, 300 + 150);
  // Screen delta (-300, +150) at 1.5x zoom maps to world delta (-200, +100) -> (0, 340)
  const expectedPinned = { x: 0, y: 340 };
  assert.deepEqual(moved.positions.n1, expectedPinned);

  const snapshotBefore = {
    n1: { ...moved.positions.n1 },
    n2: { ...moved.positions.n2 },
  };
  let sim = moved;
  for (let i = 0; i < 15; i++) {
    sim = stepGraphSimulation(sim, 16);
    assert.deepEqual(sim.positions.n1, expectedPinned, `pinned node n1 must stay fixed at step ${i + 1}`);
    const pinnedNode = sim.nodes.find((node) => node.id === 'n1')!;
    assert.equal(pinnedNode.x, expectedPinned.x);
    assert.equal(pinnedNode.y, expectedPinned.y);
    assert.equal(sim.velocities.n1, undefined, 'pinned node must carry zero velocity');
  }

  // Input state must not be mutated and stepping must be deterministic
  assert.deepEqual({ n1: moved.positions.n1, n2: moved.positions.n2 }, snapshotBefore);
  assert.deepEqual(stepGraphSimulation(moved, 32).positions, stepGraphSimulation(moved, 32).positions);
  assert.equal(stepGraphSimulation(moved, 0), moved);
  assert.equal(stepGraphSimulation(moved, Number.NaN), moved);
});

test('connected neighbors follow a dragged node elastically without teleporting in a single step', () => {
  const initial = createGraphCanvasState(TWO_NODES, ONE_REL, {
    initialPositions: {
      n1: { x: 200, y: 240 },
      n2: { x: 380, y: 240 },
    },
  });

  // Drag A (n1) 360px to the left while pinned
  const dragged = moveNodeDrag(beginNodeDrag(initial, 'n1', 200, 240), -160, 240);
  const targetA = dragged.positions.n1;
  assert.deepEqual(targetA, { x: -160, y: 240 });
  const distBeforeSteps = Math.hypot(
    dragged.positions.n2.x - targetA.x,
    dragged.positions.n2.y - targetA.y,
  );

  // One single 16ms step must initiate motion toward A without jumping all the way there
  const oneStep = stepGraphSimulation(dragged, 16);
  const movedAfterOneStep = Math.hypot(
    oneStep.positions.n2.x - initial.positions.n2.x,
    oneStep.positions.n2.y - initial.positions.n2.y,
  );
  assert.ok(movedAfterOneStep > 0.5, `neighbor B should start moving in 1 step (got ${movedAfterOneStep})`);
  assert.ok(movedAfterOneStep < 40, `neighbor B must not teleport in 1 step (got ${movedAfterOneStep})`);
  assert.ok(oneStep.positions.n2.x < initial.positions.n2.x, 'neighbor B must move left toward A');

  // Additional steps while A remains pinned pull B noticeably closer to A
  let sim = oneStep;
  for (let i = 0; i < 24; i++) {
    sim = stepGraphSimulation(sim, 16);
  }
  const distAfterSteps = Math.hypot(
    sim.positions.n2.x - targetA.x,
    sim.positions.n2.y - targetA.y,
  );
  const totalMovedB = Math.hypot(
    sim.positions.n2.x - initial.positions.n2.x,
    sim.positions.n2.y - initial.positions.n2.y,
  );
  assert.deepEqual(sim.positions.n1, targetA, 'A stays pinned throughout drag');
  assert.ok(totalMovedB > 120, `neighbor B should visibly follow dragged A (moved=${totalMovedB})`);
  assert.ok(distAfterSteps < distBeforeSteps - 120, 'edge length should contract elastically toward rest length');

  // Edge geometries track both pinned A and moving B
  const edge = computeEdgeGeometries(sim)[0];
  assert.equal(edge.centerStartX, sim.positions.n1.x);
  assert.equal(edge.centerStartY, sim.positions.n1.y);
  assert.equal(edge.centerEndX, sim.positions.n2.x);
  assert.equal(edge.centerEndY, sim.positions.n2.y);
});

test('unconnected isolated nodes are not yanked across the canvas when a distant cluster is dragged', () => {
  const threeNodes: GraphNode[] = [
    ...TWO_NODES,
    { id: 'n3', labels: ['Topic'], properties: { name: 'Isolated' } },
  ];
  const initial = createGraphCanvasState(threeNodes, ONE_REL, {
    initialPositions: {
      n1: { x: 200, y: 240 },
      n2: { x: 380, y: 240 },
      n3: { x: 1100, y: 820 },
    },
  });

  // Drag A far left and step repeatedly while pinned, then release and step more
  let sim = moveNodeDrag(beginNodeDrag(initial, 'n1', 200, 240), -180, 120);
  for (let i = 0; i < 30; i++) {
    sim = stepGraphSimulation(sim, 16);
  }
  sim = endNodeDrag(sim);
  for (let i = 0; i < 30; i++) {
    sim = stepGraphSimulation(sim, 16);
  }

  const movedB = Math.hypot(
    sim.positions.n2.x - initial.positions.n2.x,
    sim.positions.n2.y - initial.positions.n2.y,
  );
  const movedC = Math.hypot(
    sim.positions.n3.x - initial.positions.n3.x,
    sim.positions.n3.y - initial.positions.n3.y,
  );

  assert.ok(movedB > 120, `connected neighbor B must follow significantly (movedB=${movedB})`);
  assert.ok(movedC < 0.5, `isolated node C must not be yanked (movedC=${movedC})`);
  assert.ok(movedC < movedB * 0.01, `isolated C displacement (${movedC}) must be negligible vs B (${movedB})`);
});

test('nearby isolated node stays bounded on stage when a dragged node sweeps through repulsion range', () => {
  const threeNodes: GraphNode[] = [
    { id: 'a', labels: ['Person'], properties: { name: 'Alice' } },
    { id: 'b', labels: ['Person'], properties: { name: 'Bob' } },
    { id: 'c', labels: ['Topic'], properties: { name: 'Isolated' } },
  ];
  const abEdge: GraphRelationship[] = [
    { id: 'e1', type: 'KNOWS', startNodeId: 'a', endNodeId: 'b', properties: {} },
  ];

  // Default 820x500 stage places c directly along the drag path of a
  const initial = createGraphCanvasState(threeNodes, abEdge);
  const a0 = initial.positions.a;
  const c0 = initial.positions.c;
  const targetA = { x: 275.96, y: 448.42 };

  // Replicate GraphResultCanvas stepping: 64ms on first pointermove, 16ms thereafter
  let sim = beginNodeDrag(initial, 'a', a0.x, a0.y, 1);
  for (let i = 1; i <= 40; i++) {
    const t = i / 40;
    const x = a0.x + (targetA.x - a0.x) * t;
    const y = a0.y + (targetA.y - a0.y) * t;
    sim = moveNodeDrag(sim, x, y);
    sim = stepGraphSimulation(sim, i === 1 ? 64 : 16);
  }
  sim = endNodeDrag(sim);
  for (let i = 0; i < 180; i++) {
    sim = stepGraphSimulation(sim, 16);
  }

  const movedB = Math.hypot(
    sim.positions.b.x - initial.positions.b.x,
    sim.positions.b.y - initial.positions.b.y,
  );
  const movedC = Math.hypot(sim.positions.c.x - c0.x, sim.positions.c.y - c0.y);

  assert.equal(isGraphSimulationActive(sim), false, 'simulation must settle cleanly to rest');
  assert.ok(movedB > 40, `connected neighbor b must still follow elastically (movedB=${movedB})`);
  assert.ok(movedC <= 25, `nearby isolated node c must stay bounded (movedC=${movedC})`);
  assert.ok(
    sim.positions.c.x >= 40 &&
      sim.positions.c.x <= initial.bounds.width - 40 &&
      sim.positions.c.y >= 40 &&
      sim.positions.c.y <= initial.bounds.height - 40,
    `nearby isolated node c must remain inside the default 820x500 stage (pos=${JSON.stringify(sim.positions.c)})`,
  );

  // Even when A is dragged directly onto C and held before release, C stays capped and A separates cleanly
  let overlapSim = moveNodeDrag(beginNodeDrag(initial, 'a', a0.x, a0.y, 2), c0.x, c0.y);
  overlapSim = stepGraphSimulation(overlapSim, 64);
  for (let i = 0; i < 30; i++) {
    overlapSim = stepGraphSimulation(overlapSim, 16);
  }
  overlapSim = endNodeDrag(overlapSim);
  for (let i = 0; i < 180; i++) {
    overlapSim = stepGraphSimulation(overlapSim, 16);
  }
  const overlapMovedC = Math.hypot(overlapSim.positions.c.x - c0.x, overlapSim.positions.c.y - c0.y);
  const finalDistAC = Math.hypot(
    overlapSim.positions.a.x - overlapSim.positions.c.x,
    overlapSim.positions.a.y - overlapSim.positions.c.y,
  );
  assert.equal(isGraphSimulationActive(overlapSim), false, 'direct-contact drag must settle to rest');
  assert.ok(overlapMovedC <= 25, `isolated c displacement must stay capped on direct contact (moved=${overlapMovedC})`);
  assert.ok(finalDistAC >= 80, `released active node a should separate from c without overlapping (dist=${finalDistAC})`);
});

test('dragging one component does not re-relax distant independent components', () => {
  const nodes: GraphNode[] = [
    { id: 'a', labels: ['Person'], properties: { name: 'Alice' } },
    { id: 'b', labels: ['Person'], properties: { name: 'Bob' } },
    { id: 'd', labels: ['Project'], properties: { name: 'Delta' } },
    { id: 'e', labels: ['Project'], properties: { name: 'Echo' } },
    { id: 'f', labels: ['Topic'], properties: { name: 'Foxtrot' } },
    { id: 'g', labels: ['Topic'], properties: { name: 'Golf' } },
  ];
  const rels: GraphRelationship[] = [
    { id: 'r1', type: 'KNOWS', startNodeId: 'a', endNodeId: 'b', properties: {} },
    { id: 'r2', type: 'DEPENDS_ON', startNodeId: 'd', endNodeId: 'e', properties: {} },
    { id: 'r3', type: 'RELATED', startNodeId: 'f', endNodeId: 'g', properties: {} },
  ];

  // D-E is at layout rest length (~168) and F-G is user-arranged wider (490); both are far from A-B
  const initial = createGraphCanvasState(nodes, rels, {
    initialPositions: {
      a: { x: 180, y: 220 },
      b: { x: 360, y: 220 },
      d: { x: 1200, y: 220 },
      e: { x: 1368, y: 220 },
      f: { x: 1200, y: 620 },
      g: { x: 1690, y: 620 },
    },
  });

  const deLenBefore = Math.hypot(
    initial.positions.e.x - initial.positions.d.x,
    initial.positions.e.y - initial.positions.d.y,
  );
  const fgLenBefore = Math.hypot(
    initial.positions.g.x - initial.positions.f.x,
    initial.positions.g.y - initial.positions.f.y,
  );

  // Drag A using the same 64ms initial + 16ms stepping and full post-release settle
  let sim = beginNodeDrag(initial, 'a', 180, 220, 1);
  for (let i = 1; i <= 40; i++) {
    const t = i / 40;
    sim = moveNodeDrag(sim, 180 - 220 * t, 220 + 180 * t);
    sim = stepGraphSimulation(sim, i === 1 ? 64 : 16);
  }
  sim = endNodeDrag(sim);
  for (let i = 0; i < 180; i++) {
    sim = stepGraphSimulation(sim, 16);
  }

  const movedB = Math.hypot(
    sim.positions.b.x - initial.positions.b.x,
    sim.positions.b.y - initial.positions.b.y,
  );
  const movedD = Math.hypot(
    sim.positions.d.x - initial.positions.d.x,
    sim.positions.d.y - initial.positions.d.y,
  );
  const movedE = Math.hypot(
    sim.positions.e.x - initial.positions.e.x,
    sim.positions.e.y - initial.positions.e.y,
  );
  const movedF = Math.hypot(
    sim.positions.f.x - initial.positions.f.x,
    sim.positions.f.y - initial.positions.f.y,
  );
  const movedG = Math.hypot(
    sim.positions.g.x - initial.positions.g.x,
    sim.positions.g.y - initial.positions.g.y,
  );
  const deLenAfter = Math.hypot(
    sim.positions.e.x - sim.positions.d.x,
    sim.positions.e.y - sim.positions.d.y,
  );
  const fgLenAfter = Math.hypot(
    sim.positions.g.x - sim.positions.f.x,
    sim.positions.g.y - sim.positions.f.y,
  );

  assert.equal(isGraphSimulationActive(sim), false, 'simulation must come to rest');
  assert.ok(movedB > 80, `connected neighbor B must follow A (movedB=${movedB})`);
  assert.ok(movedD < 0.01 && movedE < 0.01, `distant D-E endpoints must stay put (movedD=${movedD}, movedE=${movedE})`);
  assert.ok(Math.abs(deLenAfter - deLenBefore) < 0.01, `distant D-E edge length must not change (${deLenBefore} -> ${deLenAfter})`);
  assert.ok(movedF < 0.01 && movedG < 0.01, `distant F-G endpoints must not re-relax (movedF=${movedF}, movedG=${movedG})`);
  assert.ok(Math.abs(fgLenAfter - fgLenBefore) < 0.01, `distant F-G edge length must not change (${fgLenBefore} -> ${fgLenAfter})`);
});

test('releasing a dragged node unpins it, damps kinetic energy to rest, and stabilizes positions', () => {
  const initial = createGraphCanvasState(TWO_NODES, ONE_REL, {
    initialPositions: {
      n1: { x: 200, y: 240 },
      n2: { x: 380, y: 240 },
    },
  });

  // Drag A far away and take a few steps so spring tension and velocity are active on release
  let sim = moveNodeDrag(beginNodeDrag(initial, 'n1', 200, 240), -180, 240);
  for (let i = 0; i < 4; i++) {
    sim = stepGraphSimulation(sim, 16);
  }
  const posAAtRelease = { ...sim.positions.n1 };
  sim = endNodeDrag(sim);
  assert.equal(sim.drag, null);
  assert.equal(isGraphSimulationActive(sim), true, 'simulation must stay active after release');

  // Take a few post-release steps to capture peak release motion, then verify damping reduces energy/speed
  sim = stepGraphSimulation(sim, 32);
  const energyEarly = getGraphKineticEnergy(sim);
  const speedEarly = getGraphMaxSpeed(sim);
  assert.ok(energyEarly > 10, `expected non-trivial kinetic energy right after release (got ${energyEarly})`);
  assert.ok(speedEarly > 10, `expected non-trivial speed right after release (got ${speedEarly})`);

  // Unpinned A should recoil toward B during settle
  const movedAAfterRelease = Math.hypot(
    sim.positions.n1.x - posAAtRelease.x,
    sim.positions.n1.y - posAAtRelease.y,
  );
  assert.ok(movedAAfterRelease > 1, `unpinned A should move during settle (moved=${movedAAfterRelease})`);

  // Step through settle until at rest
  for (let i = 0; i < 180; i++) {
    sim = stepGraphSimulation(sim, 16);
    if (i === 25) {
      assert.ok(
        getGraphKineticEnergy(sim) < energyEarly,
        'kinetic energy must decay as post-release settle damps',
      );
      assert.ok(
        getGraphMaxSpeed(sim) < speedEarly,
        'max speed must decay as post-release settle damps',
      );
    }
  }

  assert.equal(isGraphSimulationActive(sim), false, 'simulation must reach rest after sufficient steps');
  assert.equal(getGraphMaxSpeed(sim), 0);
  assert.equal(getGraphKineticEnergy(sim), 0);

  // Additional steps after rest must leave positions stable within a tiny epsilon
  const settledPositions = structuredClone(sim.positions);
  let afterRest = sim;
  for (let i = 0; i < 10; i++) {
    afterRest = stepGraphSimulation(afterRest, 16);
  }
  for (const node of afterRest.nodes) {
    const drift = Math.hypot(
      afterRest.positions[node.id].x - settledPositions[node.id].x,
      afterRest.positions[node.id].y - settledPositions[node.id].y,
    );
    assert.ok(drift <= 0.01, `node ${node.id} drifted after settle (drift=${drift})`);
  }
});

test('relayoutGraphCanvas resets velocities and stops active simulation motion', () => {
  const initial = createGraphCanvasState(TWO_NODES, ONE_REL, {
    initialPositions: {
      n1: { x: 200, y: 240 },
      n2: { x: 380, y: 240 },
    },
  });
  let moving = moveNodeDrag(beginNodeDrag(initial, 'n1', 200, 240), -180, 240);
  moving = stepGraphSimulation(moving, 48);
  moving = endNodeDrag(moving);
  assert.equal(isGraphSimulationActive(moving), true);
  assert.ok(getGraphMaxSpeed(moving) > 0);

  const relaid = relayoutGraphCanvas(moving, { seed: 9 });
  assert.equal(relaid.drag, null);
  assert.equal(relaid.simulationAlpha, 0);
  assert.equal(isGraphSimulationActive(relaid), false);
  assert.equal(getGraphMaxSpeed(relaid), 0);
  assert.equal(getGraphKineticEnergy(relaid), 0);
});

test('a quick flick gives the released node bounded momentum, then sleeps', () => {
  const initial = createGraphCanvasState([TWO_NODES[0]], []);
  const dragged = moveNodeDrag(beginNodeDrag(initial, 'n1', 0, 0), 100, 20);
  let released = endNodeDrag(dragged, { vx: 9000, vy: 1800 });
  assert.equal(released.drag, null);
  assert.ok(Math.hypot(released.velocities.n1.vx, released.velocities.n1.vy) <= 640.0001);
  const moved = stepGraphSimulation(released, 16);
  assert.ok(moved.positions.n1.x > released.positions.n1.x);
  assert.ok(moved.positions.n1.y > released.positions.n1.y);
  for (let i = 0; i < 150 && isGraphSimulationActive(released); i++) {
    released = stepGraphSimulation(released, 16);
  }
  assert.equal(isGraphSimulationActive(released), false);
  assert.ok(released.positions.n1.x > dragged.positions.n1.x);
});

test('slow release and pointer cancellation do not launch an isolated node', () => {
  const initial = createGraphCanvasState([TWO_NODES[0]], []);
  const dragged = moveNodeDrag(beginNodeDrag(initial, 'n1', 0, 0), 100, 20);
  for (const velocity of [undefined, { vx: 30, vy: 25 }, { vx: Infinity, vy: 0 }]) {
    const released = endNodeDrag(dragged, velocity);
    assert.deepEqual(released.positions, dragged.positions);
    assert.equal(isGraphSimulationActive(released), false);
  }
});

test('large sparse graph keeps disconnected nodes still and connected springs responsive', () => {
  const nodes = Array.from({length:160}, (_, i): GraphNode => ({
    id: 'node-' + i,
    labels: ['GraphNode'],
    properties: {},
  }));
  const initialPositions = Object.fromEntries(nodes.map(({id}, i) => [
    id, { x: 230 * (i % 16), y: 230 * Math.floor(i / 16) },
  ]));
  const edges = [{id: 'near', type: 'MATCH', startNodeId: 'node-0', endNodeId: 'node-1', properties: {}}];
  const initial = createGraphCanvasState(nodes, edges, { initialPositions });
  let state = moveNodeDrag(beginNodeDrag(initial, 'node-0', 0, 0), -135, 0);
  for (let i = 0; i < 12; i++) state = stepGraphSimulation(state, 16);
  assert.ok(state.positions['node-1'].x < initial.positions['node-1'].x);
  assert.equal(state.positions['node-159'], initial.positions['node-159']);
});

test('large connected graphs animate only a local connected neighborhood during a drag', () => {
  const nodes = Array.from({ length: 120 }, (_, i): GraphNode => ({
    id: 'n' + i, labels: ['GraphNode'], properties: {},
  }));
  const initialPositions = Object.fromEntries(nodes.map(({ id }, i) => [
    id, { x: 230 * i, y: 100 },
  ]));
  const edges = nodes.slice(1).map((node, i) => ({
    id: 'e' + i, type: 'MATCH', startNodeId: nodes[i].id, endNodeId: node.id, properties: {},
  }));
  const initial = createGraphCanvasState(nodes, edges, { initialPositions });
  let state = moveNodeDrag(beginNodeDrag(initial, 'n0', 0, 0), -135, 0);
  assert.equal(state.simulationComponentIds.length, 32);
  assert.ok(state.simulationComponentIds.includes('n1'));
  for (let i = 0; i < 12; i++) state = stepGraphSimulation(state, 16);
  assert.ok(state.positions.n1.x < initial.positions.n1.x);
  assert.deepEqual(state.positions.n60, initial.positions.n60);
});
