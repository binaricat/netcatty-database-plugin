/**
 * Pure, DOM-free state, layout, and pointer-interaction model for a shared
 * property-graph result canvas. Inputs are engine-agnostic nodes and edges;
 * drivers convert query results into this shape. The canvas does not depend
 * on a particular query language or live engine protocol.
 */

/** Minimal node record accepted by the shared canvas (labels are optional tags). */
export interface GraphCanvasInputNode {
  id: string;
  labels?: readonly string[];
  properties?: Record<string, unknown>;
}

/** Minimal directed edge record accepted by the shared canvas. */
export interface GraphCanvasInputEdge {
  id: string;
  type?: string;
  startNodeId: string;
  endNodeId: string;
  properties?: Record<string, unknown>;
}

export interface GraphPoint {
  x: number;
  y: number;
}

export interface GraphBounds {
  width: number;
  height: number;
}

export interface GraphViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface GraphCanvasNode {
  id: string;
  node: GraphCanvasInputNode;
  x: number;
  y: number;
  radius: number;
  displayLabel: string;
  primaryLabel: string;
  accessibleName: string;
  toneIndex: number;
}

export interface GraphCanvasEdge {
  id: string;
  relationship: GraphCanvasInputEdge;
  sourceId: string;
  targetId: string;
  type: string;
  isSelfLoop: boolean;
  parallelIndex: number;
  parallelCount: number;
}

export interface GraphEdgeGeometry {
  id: string;
  type: string;
  sourceId: string;
  targetId: string;
  centerStartX: number;
  centerStartY: number;
  centerEndX: number;
  centerEndY: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  midX: number;
  midY: number;
  length: number;
  angleDeg: number;
  labelAngleDeg: number;
  isSelfLoop: boolean;
  loopOffset: number;
  showLabel: boolean;
}

export interface GraphDragState {
  kind: 'node' | 'pan';
  pointerId: number;
  nodeId?: string;
  startScreenX: number;
  startScreenY: number;
  lastScreenX: number;
  lastScreenY: number;
  originX: number;
  originY: number;
  moved: boolean;
}

export interface GraphVelocity {
  vx: number;
  vy: number;
}

export interface GraphCanvasState {
  nodes: GraphCanvasNode[];
  edges: GraphCanvasEdge[];
  positions: Record<string, GraphPoint>;
  velocities: Record<string, GraphVelocity>;
  simulationAlpha: number;
  simulationComponentIds: string[];
  simulationAnchorPositions: Record<string, GraphPoint>;
  selectedNodeId: string | null;
  viewport: GraphViewport;
  drag: GraphDragState | null;
  layoutSeed: number;
  bounds: GraphBounds;
  truncation: GraphCanvasTruncation | null;
}

export interface GraphCanvasOptions {
  bounds?: GraphBounds;
  seed?: number;
  selectedNodeId?: string | null;
  initialPositions?: Record<string, GraphPoint>;
  viewport?: GraphViewport;
}

export const GRAPH_NODE_RADIUS = 40;
const GRAPH_NODE_RENDER_RADIUS = 16;
export const GRAPH_MIN_ZOOM = 0.25;
export const GRAPH_MAX_ZOOM = 2.5;
export const GRAPH_DEFAULT_BOUNDS: GraphBounds = { width: 820, height: 500 };
export const GRAPH_LABEL_TONE_COUNT = 6;

/** Soft caps so a large path result stays under the host Remote DOM node budget. */
export const GRAPH_MAX_VISIBLE_NODES = 180;
export const GRAPH_MAX_VISIBLE_EDGES = 280;

export interface GraphCanvasTruncation {
  nodeTotal: number;
  edgeTotal: number;
  hiddenNodes: number;
  hiddenEdges: number;
}

export function limitGraphCanvasInputs(
  nodes: readonly GraphCanvasInputNode[],
  edges: readonly GraphCanvasInputEdge[],
  maxNodes = GRAPH_MAX_VISIBLE_NODES,
  maxEdges = GRAPH_MAX_VISIBLE_EDGES,
): {
  nodes: GraphCanvasInputNode[];
  edges: GraphCanvasInputEdge[];
  truncation: GraphCanvasTruncation | null;
} {
  const visibleNodes = nodes.slice(0, Math.max(1, maxNodes));
  const visibleIds = new Set(visibleNodes.map((node) => node.id));
  const amongVisible = edges.filter(
    (edge) => visibleIds.has(edge.startNodeId) && visibleIds.has(edge.endNodeId),
  );
  const visibleEdges = amongVisible.slice(0, Math.max(0, maxEdges));
  const hiddenNodes = Math.max(0, nodes.length - visibleNodes.length);
  const hiddenEdges = Math.max(0, edges.length - visibleEdges.length);
  return {
    nodes: visibleNodes,
    edges: visibleEdges,
    truncation:
      hiddenNodes > 0 || hiddenEdges > 0
        ? {
            nodeTotal: nodes.length,
            edgeTotal: edges.length,
            hiddenNodes,
            hiddenEdges,
          }
        : null,
  };
}

function createPositionRecord(): Record<string, GraphPoint> {
  return Object.create(null) as Record<string, GraphPoint>;
}

function createVelocityRecord(): Record<string, GraphVelocity> {
  return Object.create(null) as Record<string, GraphVelocity>;
}

export function hasGraphPosition(positions: Record<string, GraphPoint>, nodeId: string): boolean {
  return Object.prototype.hasOwnProperty.call(positions, nodeId);
}

export function hasGraphVelocity(velocities: Record<string, GraphVelocity>, nodeId: string): boolean {
  return Object.prototype.hasOwnProperty.call(velocities, nodeId);
}

export function safeGraphText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const DRAG_MOVE_THRESHOLD_PX = 3;
const PARALLEL_EDGE_SPACING = 22;
const ARROW_TIP_TRIM = 7;
const SOURCE_RIM_GAP = 2;

// Elastic drag & settle simulation constants (world units & seconds)
const SIM_SPRING_STIFFNESS = 56;
const SIM_REPEL_STRENGTH = 160;
const SIM_REPEL_RANGE = 165;
const SIM_VELOCITY_DAMPING = 12;
const SIM_MAX_ACCEL = 18000;
const SIM_MAX_SPEED = 1400;
const SIM_PINNED_ALPHA_DECAY = 0.25;
const SIM_RELEASE_ALPHA_DECAY = 1.15;
const SIM_ALPHA_MIN = 0.03;
const SIM_SLEEP_SPEED = 1.5;
const SIM_SLEEP_ACCEL = 18;
const SIM_MAX_STEP_MS = 100;
const SIM_MAX_SUBSTEP_MS = 16;
// A single drag should not animate an entire large connected graph over the
// Remote DOM bridge. Breadth-first discovery gives priority to near neighbors.
const SIM_LOCAL_SCOPE_THRESHOLD = 96;
const SIM_LOCAL_SCOPE_MAX_NODES = 32;
const simulationScopeLimit = (nodeCount: number) =>
  nodeCount >= SIM_LOCAL_SCOPE_THRESHOLD ? SIM_LOCAL_SCOPE_MAX_NODES : Infinity;

// Bounded, heavily damped short-range contact between active component and unrelated nodes
const SIM_UNRELATED_CONTACT_RANGE = GRAPH_NODE_RADIUS * 2 + 16;
const SIM_UNRELATED_ACTIVE_PUSH = 95;
const SIM_UNRELATED_YIELD_PUSH = 22;
const SIM_UNRELATED_VELOCITY_DAMPING = 28;
const SIM_UNRELATED_MAX_ACCEL = 2400;
const SIM_UNRELATED_MAX_SPEED = 120;
const SIM_UNRELATED_MAX_SUBSTEP_DISP = 2.0;
const SIM_UNRELATED_MAX_GESTURE_DISP = 24;

function collectConnectedComponent(
  rootNodeId: string,
  edges: readonly GraphCanvasEdge[],
  validNodeIds?: ReadonlySet<string>,
  maxNodes = Infinity,
): string[] {
  if (validNodeIds && !validNodeIds.has(rootNodeId)) {
    return [];
  }
  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.isSelfLoop) continue;
    if (validNodeIds && (!validNodeIds.has(edge.sourceId) || !validNodeIds.has(edge.targetId))) {
      continue;
    }
    let listA = adj.get(edge.sourceId);
    if (!listA) {
      listA = [];
      adj.set(edge.sourceId, listA);
    }
    listA.push(edge.targetId);

    let listB = adj.get(edge.targetId);
    if (!listB) {
      listB = [];
      adj.set(edge.targetId, listB);
    }
    listB.push(edge.sourceId);
  }

  const visited = new Set<string>([rootNodeId]);
  const queue: string[] = [rootNodeId];
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    const neighbors = adj.get(current);
    if (!neighbors) continue;
    for (const nextId of neighbors) {
      if (!visited.has(nextId)) {
        visited.add(nextId);
        queue.push(nextId);
        if (queue.length >= maxNodes) return queue;
      }
    }
  }
  return queue;
}

function buildUnrelatedAnchorRecord(
  positions: Record<string, GraphPoint>,
  activeSet: ReadonlySet<string>,
  existingAnchors?: Record<string, GraphPoint>,
): Record<string, GraphPoint> {
  const anchors = createPositionRecord();
  for (const nodeId of Object.keys(positions)) {
    if (activeSet.has(nodeId)) continue;
    const preserved =
      existingAnchors && hasGraphPosition(existingAnchors, nodeId)
        ? existingAnchors[nodeId]
        : undefined;
    if (preserved && Number.isFinite(preserved.x) && Number.isFinite(preserved.y)) {
      anchors[nodeId] = { x: preserved.x, y: preserved.y };
    } else {
      const pos = positions[nodeId];
      if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
        anchors[nodeId] = { x: pos.x, y: pos.y };
      }
    }
  }
  return anchors;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function sanitizeBounds(bounds?: GraphBounds): GraphBounds {
  const width = bounds && Number.isFinite(bounds.width) && bounds.width > 80
    ? bounds.width
    : GRAPH_DEFAULT_BOUNDS.width;
  const height = bounds && Number.isFinite(bounds.height) && bounds.height > 80
    ? bounds.height
    : GRAPH_DEFAULT_BOUNDS.height;
  return { width, height };
}

export function buildNodeCardName(node: GraphCanvasInputNode): string {
  const labels = node.labels ?? [];
  const properties = node.properties ?? {};
  const labelPrefix = labels.length > 0 ? `:${labels.join(':')}` : ':Node';
  const titleProp = safeGraphText(
    properties.name ?? properties.title ?? properties.username ?? properties.id ?? properties.key,
  );
  if (titleProp) {
    const display = titleProp.slice(0, 28);
    return `${display} (${labelPrefix} #${node.id})`;
  }
  return `${labelPrefix} #${node.id}`;
}

export function getNodeDisplayLabel(node: GraphCanvasInputNode): string {
  const properties = node.properties ?? {};
  const candidate = safeGraphText(
    properties.name ?? properties.title ?? properties.username ?? properties.label ?? properties.key ?? properties.id,
  );
  if (candidate) {
    const label = candidate.trim();
    if (label.length > 0) {
      return label.length > 18 ? `${label.slice(0, 17)}…` : label;
    }
  }
  return `#${node.id}`;
}

export function getLabelToneIndex(label: string): number {
  return hashString(label || 'Node') % GRAPH_LABEL_TONE_COUNT;
}

export function assignLabelTones(labels: readonly string[]): Map<string, number> {
  const uniqueSorted = Array.from(new Set(labels.map((l) => l || 'Node'))).sort();
  const used = new Set<number>();
  const mapping = new Map<string, number>();

  for (const label of uniqueSorted) {
    let tone = getLabelToneIndex(label);
    if (used.size < GRAPH_LABEL_TONE_COUNT) {
      let guard = 0;
      while (used.has(tone) && guard < GRAPH_LABEL_TONE_COUNT) {
        tone = (tone + 1) % GRAPH_LABEL_TONE_COUNT;
        guard++;
      }
      used.add(tone);
    }
    mapping.set(label, tone);
  }

  return mapping;
}

export function screenToWorld(viewport: GraphViewport, point: GraphPoint): GraphPoint {
  const zoom = viewport.zoom > 0 && Number.isFinite(viewport.zoom) ? viewport.zoom : 1;
  return {
    x: (point.x - viewport.x) / zoom,
    y: (point.y - viewport.y) / zoom,
  };
}

export function worldToScreen(viewport: GraphViewport, point: GraphPoint): GraphPoint {
  const zoom = viewport.zoom > 0 && Number.isFinite(viewport.zoom) ? viewport.zoom : 1;
  return {
    x: point.x * zoom + viewport.x,
    y: point.y * zoom + viewport.y,
  };
}

function buildCanvasEdges(
  relationships: readonly GraphCanvasInputEdge[],
  validNodeIds: ReadonlySet<string>,
): GraphCanvasEdge[] {
  const validRels = relationships.filter(
    (rel) => validNodeIds.has(rel.startNodeId) && validNodeIds.has(rel.endNodeId),
  );

  const pairCounts = new Map<string, number>();
  const pairCursors = new Map<string, number>();

  const pairKeyFor = (a: string, b: string): string => (a <= b ? `${a}\0${b}` : `${b}\0${a}`);

  for (const rel of validRels) {
    const key = pairKeyFor(rel.startNodeId, rel.endNodeId);
    pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
  }

  return validRels.map((rel) => {
    const key = pairKeyFor(rel.startNodeId, rel.endNodeId);
    const parallelIndex = pairCursors.get(key) ?? 0;
    pairCursors.set(key, parallelIndex + 1);
    const parallelCount = pairCounts.get(key) ?? 1;
    return {
      id: rel.id,
      relationship: rel,
      sourceId: rel.startNodeId,
      targetId: rel.endNodeId,
      type: rel.type ?? '',
      isSelfLoop: rel.startNodeId === rel.endNodeId,
      parallelIndex,
      parallelCount,
    };
  });
}

function buildCanvasNodes(
  nodes: readonly GraphCanvasInputNode[],
  positions: Record<string, GraphPoint>,
): GraphCanvasNode[] {
  const toneMap = assignLabelTones(nodes.map((node) => node.labels?.[0] ?? 'Node'));
  return nodes.map((node) => {
    const pos = positions[node.id] ?? { x: 0, y: 0 };
    const primaryLabel = node.labels?.[0] ?? 'Node';
    return {
      id: node.id,
      node,
      x: pos.x,
      y: pos.y,
      radius: GRAPH_NODE_RADIUS,
      displayLabel: getNodeDisplayLabel(node),
      primaryLabel,
      accessibleName: buildNodeCardName(node),
      toneIndex: toneMap.get(primaryLabel) ?? getLabelToneIndex(primaryLabel),
    };
  });
}

/**
 * Deterministic initial layout: circular seeding followed by bounded spring-repulsion
 * relaxation and overlap prevention.
 */
export function computeDeterministicLayout(
  nodes: readonly GraphCanvasInputNode[],
  edges: readonly GraphCanvasEdge[],
  bounds: GraphBounds,
  seed = 1,
): Record<string, GraphPoint> {
  const count = nodes.length;
  const cx = bounds.width / 2;
  const cy = bounds.height / 2;
  if (count === 0) return createPositionRecord();
  if (count === 1) {
    const single = createPositionRecord();
    single[nodes[0].id] = { x: roundCoord(cx), y: roundCoord(cy) };
    return single;
  }

  const indexById = new Map<string, number>();
  const coords: GraphPoint[] = new Array(count);
  const aspect = clamp(bounds.width / Math.max(1, bounds.height), 0.75, 1.8);
  const baseRadiusY = Math.max(
    105,
    Math.min(bounds.height * 0.34, 85 + count * 18),
  );
  const baseRadiusX = Math.max(baseRadiusY, Math.min(bounds.width * 0.36, baseRadiusY * Math.min(aspect, 1.45)));
  const phaseOffset = (((hashString(String(seed)) % 360) - 180) * Math.PI) / 1800;

  for (let i = 0; i < count; i++) {
    const node = nodes[i];
    indexById.set(node.id, i);
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / count + phaseOffset;
    const radialJitter = count > 3 ? ((hashString(`${seed}:${node.id}`) % 21) - 10) * 1.4 : 0;
    coords[i] = {
      x: cx + Math.cos(angle) * (baseRadiusX + radialJitter),
      y: cy + Math.sin(angle) * (baseRadiusY + radialJitter * 0.7),
    };
  }

  const idealDist = clamp(152 + Math.sqrt(count) * 8, 160, 205);
  const repelRange = idealDist * 1.38;
  const minClearance = GRAPH_NODE_RADIUS * 2 + 56;
  const iterations = count <= 40 ? 60 : 32;
  const forcesX = new Float64Array(count);
  const forcesY = new Float64Array(count);

  const uniqueEdges: Array<[number, number]> = [];
  const seenUndirected = new Set<string>();
  for (const edge of edges) {
    if (edge.isSelfLoop) continue;
    const a = indexById.get(edge.sourceId);
    const b = indexById.get(edge.targetId);
    if (a === undefined || b === undefined || a === b) continue;
    const pairKey = a < b ? `${a}:${b}` : `${b}:${a}`;
    if (seenUndirected.has(pairKey)) continue;
    seenUndirected.add(pairKey);
    uniqueEdges.push([a, b]);
  }

  for (let iter = 0; iter < iterations; iter++) {
    forcesX.fill(0);
    forcesY.fill(0);

    // Bounded short-range pairwise repulsion prevents overlap without exploding layout bounds
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) {
        let dx = coords[i].x - coords[j].x;
        let dy = coords[i].y - coords[j].y;
        let dist = Math.hypot(dx, dy);
        if (dist >= repelRange) continue;
        if (dist < 0.5) {
          const fallbackAngle = ((i * 7 + j * 13 + seed) % 360) * (Math.PI / 180);
          dx = Math.cos(fallbackAngle);
          dy = Math.sin(fallbackAngle);
          dist = 1;
        }
        const repel = (repelRange - dist) * 0.28;
        const fx = (dx / dist) * repel;
        const fy = (dy / dist) * repel;
        forcesX[i] += fx;
        forcesY[i] += fy;
        forcesX[j] -= fx;
        forcesY[j] -= fy;
      }
    }

    // Spring attraction along edges keeps connected clusters compact and readable
    for (const [a, b] of uniqueEdges) {
      const dx = coords[b].x - coords[a].x;
      const dy = coords[b].y - coords[a].y;
      const dist = Math.hypot(dx, dy) || 1;
      const spring = (dist - idealDist) * 0.2;
      const fx = (dx / dist) * spring;
      const fy = (dy / dist) * spring;
      forcesX[a] += fx;
      forcesY[a] += fy;
      forcesX[b] -= fx;
      forcesY[b] -= fy;
    }

    // Gentle centering gravity
    for (let i = 0; i < count; i++) {
      forcesX[i] += (cx - coords[i].x) * 0.045;
      forcesY[i] += (cy - coords[i].y) * 0.045;
    }

    const maxStep = 28 * (1 - iter / iterations) + 1.5;
    for (let i = 0; i < count; i++) {
      const mag = Math.hypot(forcesX[i], forcesY[i]);
      if (mag > 0.001) {
        const step = Math.min(mag, maxStep);
        coords[i].x += (forcesX[i] / mag) * step;
        coords[i].y += (forcesY[i] / mag) * step;
      }
    }
  }

  // Enforce minimum node separation so circles never overlap
  for (let sweep = 0; sweep < 4; sweep++) {
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) {
        let dx = coords[i].x - coords[j].x;
        let dy = coords[i].y - coords[j].y;
        let dist = Math.hypot(dx, dy);
        if (dist < minClearance) {
          if (dist < 0.5) {
            dx = 1;
            dy = 0;
            dist = 1;
          }
          const push = (minClearance - dist) / 2;
          const ox = (dx / dist) * push;
          const oy = (dy / dist) * push;
          coords[i].x += ox;
          coords[i].y += oy;
          coords[j].x -= ox;
          coords[j].y -= oy;
        }
      }
    }
  }

  // Recenter around viewport midpoint
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of coords) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  const shiftX = cx - (minX + maxX) / 2;
  const shiftY = cy - (minY + maxY) / 2;

  const result = createPositionRecord();
  for (let i = 0; i < count; i++) {
    const x = coords[i].x + shiftX;
    const y = coords[i].y + shiftY;
    result[nodes[i].id] = {
      x: Number.isFinite(x) ? roundCoord(x) : roundCoord(cx),
      y: Number.isFinite(y) ? roundCoord(y) : roundCoord(cy),
    };
  }
  return result;
}

function placeNewcomerNode(
  node: GraphCanvasInputNode,
  edges: readonly GraphCanvasEdge[],
  placed: Record<string, GraphPoint>,
  bounds: GraphBounds,
  seed: number,
): GraphPoint {
  const existingPoints = Object.values(placed);
  const cx = bounds.width / 2;
  const cy = bounds.height / 2;

  // Prefer placing near already-positioned neighbors
  const neighborPoints: GraphPoint[] = [];
  for (const edge of edges) {
    if (edge.sourceId === node.id && placed[edge.targetId]) {
      neighborPoints.push(placed[edge.targetId]);
    } else if (edge.targetId === node.id && placed[edge.sourceId]) {
      neighborPoints.push(placed[edge.sourceId]);
    }
  }

  let anchorX = cx;
  let anchorY = cy;
  let distance = 185;
  if (neighborPoints.length > 0) {
    anchorX = neighborPoints.reduce((acc, p) => acc + p.x, 0) / neighborPoints.length;
    anchorY = neighborPoints.reduce((acc, p) => acc + p.y, 0) / neighborPoints.length;
  } else if (existingPoints.length > 0) {
    anchorX = existingPoints.reduce((acc, p) => acc + p.x, 0) / existingPoints.length;
    anchorY = existingPoints.reduce((acc, p) => acc + p.y, 0) / existingPoints.length;
    const maxExistingRadius = existingPoints.reduce(
      (maxR, p) => Math.max(maxR, Math.hypot(p.x - anchorX, p.y - anchorY)),
      110,
    );
    distance = maxExistingRadius + 150;
  } else {
    return { x: roundCoord(cx), y: roundCoord(cy) };
  }

  const baseAngle = ((hashString(`${seed}:${node.id}`) % 360) * Math.PI) / 180;
  const candidateCount = 16;
  let bestPoint: GraphPoint = {
    x: roundCoord(anchorX + Math.cos(baseAngle) * distance),
    y: roundCoord(anchorY + Math.sin(baseAngle) * distance),
  };
  let bestMinClearance = -1;

  for (let i = 0; i < candidateCount; i++) {
    const angle = baseAngle + (2 * Math.PI * i) / candidateCount;
    const candX = anchorX + Math.cos(angle) * distance;
    const candY = anchorY + Math.sin(angle) * distance;
    let nearest = Infinity;
    for (const pt of existingPoints) {
      const d = Math.hypot(candX - pt.x, candY - pt.y);
      if (d < nearest) nearest = d;
    }
    if (nearest > bestMinClearance) {
      bestMinClearance = nearest;
      bestPoint = { x: roundCoord(candX), y: roundCoord(candY) };
    }
  }

  return bestPoint;
}

export function createGraphCanvasState(
  nodes: readonly GraphCanvasInputNode[],
  relationships: readonly GraphCanvasInputEdge[],
  options: GraphCanvasOptions = {},
): GraphCanvasState {
  const limited = limitGraphCanvasInputs(nodes, relationships);
  nodes = limited.nodes;
  relationships = limited.edges;
  const bounds = sanitizeBounds(options.bounds);
  const seed = options.seed ?? 1;
  const validNodeIds = new Set(nodes.map((n) => n.id));
  const edges = buildCanvasEdges(relationships, validNodeIds);

  let positions: Record<string, GraphPoint>;
  if (options.initialPositions && Object.keys(options.initialPositions).length > 0) {
    positions = createPositionRecord();
    const newcomers: GraphCanvasInputNode[] = [];
    for (const node of nodes) {
      const existing = options.initialPositions[node.id];
      if (existing && Number.isFinite(existing.x) && Number.isFinite(existing.y)) {
        positions[node.id] = { x: existing.x, y: existing.y };
      } else {
        newcomers.push(node);
      }
    }
    if (Object.keys(positions).length === 0) {
      positions = computeDeterministicLayout(nodes, edges, bounds, seed);
    } else {
      for (const newcomer of newcomers) {
        positions[newcomer.id] = placeNewcomerNode(newcomer, edges, positions, bounds, seed);
      }
    }
  } else {
    positions = computeDeterministicLayout(nodes, edges, bounds, seed);
  }

  const selectedNodeId =
    options.selectedNodeId && validNodeIds.has(options.selectedNodeId)
      ? options.selectedNodeId
      : null;

  const viewport: GraphViewport = options.viewport
    ? {
        x: Number.isFinite(options.viewport.x) ? options.viewport.x : 0,
        y: Number.isFinite(options.viewport.y) ? options.viewport.y : 0,
        zoom: clamp(
          Number.isFinite(options.viewport.zoom) ? options.viewport.zoom : 1,
          GRAPH_MIN_ZOOM,
          GRAPH_MAX_ZOOM,
        ),
      }
    : { x: 0, y: 0, zoom: 1 };

  return {
    nodes: buildCanvasNodes(nodes, positions),
    edges,
    positions,
    velocities: createVelocityRecord(),
    simulationAlpha: 0,
    simulationComponentIds: [],
    simulationAnchorPositions: createPositionRecord(),
    selectedNodeId,
    viewport,
    drag: null,
    layoutSeed: seed,
    bounds,
    truncation: limited.truncation,
  };
}

/**
 * Updates the canvas with a new query result while preserving the coordinates of every
 * node ID that remains present and deterministically placing only newcomers.
 */
export function syncGraphCanvasResult(
  state: GraphCanvasState,
  nodes: readonly GraphCanvasInputNode[],
  relationships: readonly GraphCanvasInputEdge[],
  options?: {
    bounds?: GraphBounds;
    preservedPositions?: Record<string, GraphPoint>;
  },
): GraphCanvasState {
  const limited = limitGraphCanvasInputs(nodes, relationships);
  nodes = limited.nodes;
  relationships = limited.edges;
  const bounds = options?.bounds ? sanitizeBounds(options.bounds) : state.bounds;
  const validNodeIds = new Set(nodes.map((n) => n.id));
  const edges = buildCanvasEdges(relationships, validNodeIds);
  const lookupPositions = Object.assign(createPositionRecord(), options?.preservedPositions ?? {}, state.positions);

  const nextPositions = createPositionRecord();
  const nextVelocities = createVelocityRecord();
  const newcomers: GraphCanvasInputNode[] = [];
  for (const node of nodes) {
    const existing = hasGraphPosition(lookupPositions, node.id) ? lookupPositions[node.id] : undefined;
    if (existing && Number.isFinite(existing.x) && Number.isFinite(existing.y)) {
      nextPositions[node.id] = { x: existing.x, y: existing.y };
    } else {
      newcomers.push(node);
    }
    if (hasGraphVelocity(state.velocities, node.id)) {
      const vel = state.velocities[node.id];
      if (vel && Number.isFinite(vel.vx) && Number.isFinite(vel.vy)) {
        nextVelocities[node.id] = { vx: vel.vx, vy: vel.vy };
      }
    }
  }

  if (Object.keys(nextPositions).length === 0 && newcomers.length > 0) {
    Object.assign(nextPositions, computeDeterministicLayout(nodes, edges, bounds, state.layoutSeed));
  } else {
    for (const newcomer of newcomers) {
      nextPositions[newcomer.id] = placeNewcomerNode(
        newcomer,
        edges,
        nextPositions,
        bounds,
        state.layoutSeed,
      );
    }
  }

  const nextSelectedId =
    state.selectedNodeId && validNodeIds.has(state.selectedNodeId)
      ? state.selectedNodeId
      : null;

  const nextDrag =
    state.drag && state.drag.kind === 'node' && (!state.drag.nodeId || !validNodeIds.has(state.drag.nodeId))
      ? null
      : state.drag;

  let nextAlpha = nodes.length > 1 ? state.simulationAlpha : 0;
  let nextComponentIds: string[] = [];
  let nextAnchors = createPositionRecord();
  let finalVelocities = nodes.length > 1 ? nextVelocities : createVelocityRecord();

  if (nodes.length > 1) {
    if (nextDrag?.kind === 'node' && nextDrag.nodeId && nextDrag.moved) {
      nextComponentIds = collectConnectedComponent(nextDrag.nodeId, edges, validNodeIds, simulationScopeLimit(nodes.length));
      const activeSet = new Set(nextComponentIds);
      nextAnchors = buildUnrelatedAnchorRecord(nextPositions, activeSet, state.simulationAnchorPositions);
      delete finalVelocities[nextDrag.nodeId];
    } else if (state.simulationComponentIds.length > 0 && (nextAlpha > 0 || Object.keys(finalVelocities).length > 0)) {
      nextComponentIds = state.simulationComponentIds.filter((id) => validNodeIds.has(id));
      if (nextComponentIds.length > 0) {
        const activeSet = new Set(nextComponentIds);
        nextAnchors = buildUnrelatedAnchorRecord(nextPositions, activeSet, state.simulationAnchorPositions);
      } else {
        nextAlpha = 0;
        finalVelocities = createVelocityRecord();
      }
    } else if (nextAlpha > 0 || Object.keys(finalVelocities).length > 0) {
      nextAlpha = 0;
      finalVelocities = createVelocityRecord();
    }
  }

  return {
    ...state,
    bounds,
    positions: nextPositions,
    velocities: finalVelocities,
    simulationAlpha: nextAlpha,
    simulationComponentIds: nextComponentIds,
    simulationAnchorPositions: nextAnchors,
    nodes: buildCanvasNodes(nodes, nextPositions),
    edges,
    selectedNodeId: nextSelectedId,
    drag: nextDrag,
    truncation: limited.truncation,
  };
}

export function relayoutGraphCanvas(
  state: GraphCanvasState,
  options?: { bounds?: GraphBounds; seed?: number },
): GraphCanvasState {
  const bounds = options?.bounds ? sanitizeBounds(options.bounds) : state.bounds;
  const seed = options?.seed ?? state.layoutSeed;
  const rawNodes = state.nodes.map((n) => n.node);
  const positions = computeDeterministicLayout(rawNodes, state.edges, bounds, seed);
  return {
    ...state,
    bounds,
    layoutSeed: seed,
    positions,
    velocities: createVelocityRecord(),
    simulationAlpha: 0,
    simulationComponentIds: [],
    simulationAnchorPositions: createPositionRecord(),
    nodes: buildCanvasNodes(rawNodes, positions),
    drag: null,
  };
}

export function selectNode(state: GraphCanvasState, nodeId: string | null): GraphCanvasState {
  if (nodeId === null) {
    return state.selectedNodeId === null ? state : { ...state, selectedNodeId: null };
  }
  if (!hasGraphPosition(state.positions, nodeId)) {
    return state;
  }
  if (state.selectedNodeId === nodeId) {
    return state;
  }
  return { ...state, selectedNodeId: nodeId };
}

export function beginNodeDrag(
  state: GraphCanvasState,
  nodeId: string,
  screenX: number,
  screenY: number,
  pointerId = 1,
): GraphCanvasState {
  if (!hasGraphPosition(state.positions, nodeId) || !Number.isFinite(screenX) || !Number.isFinite(screenY)) {
    return state;
  }
  const pos = state.positions[nodeId];
  const nextVelocities = Object.assign(createVelocityRecord(), state.velocities);
  delete nextVelocities[nodeId];
  return {
    ...state,
    selectedNodeId: nodeId,
    velocities: nextVelocities,
    drag: {
      kind: 'node',
      pointerId,
      nodeId,
      startScreenX: screenX,
      startScreenY: screenY,
      lastScreenX: screenX,
      lastScreenY: screenY,
      originX: pos.x,
      originY: pos.y,
      moved: false,
    },
  };
}

export function moveNodeDrag(
  state: GraphCanvasState,
  screenX: number,
  screenY: number,
): GraphCanvasState {
  const drag = state.drag;
  if (!drag || drag.kind !== 'node' || !drag.nodeId) {
    return state;
  }
  if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) {
    return state;
  }
  const nodeId = drag.nodeId;
  if (!hasGraphPosition(state.positions, nodeId)) {
    return state;
  }

  const dxScreen = screenX - drag.startScreenX;
  const dyScreen = screenY - drag.startScreenY;
  const zoom = state.viewport.zoom > 0 ? state.viewport.zoom : 1;
  const nextX = roundCoord(drag.originX + dxScreen / zoom);
  const nextY = roundCoord(drag.originY + dyScreen / zoom);
  const moved = drag.moved || Math.hypot(dxScreen, dyScreen) >= DRAG_MOVE_THRESHOLD_PX;

  const nextPositions = Object.assign(createPositionRecord(), state.positions);
  nextPositions[nodeId] = { x: nextX, y: nextY };

  const nextVelocities = Object.assign(createVelocityRecord(), state.velocities);
  delete nextVelocities[nodeId];

  const nextNodes = state.nodes.map((item) =>
    item.id === nodeId ? { ...item, x: nextX, y: nextY } : item,
  );

  let nextAlpha = state.simulationAlpha;
  let nextComponentIds = state.simulationComponentIds;
  let nextAnchors = state.simulationAnchorPositions;

  if (moved && state.nodes.length > 1) {
    nextAlpha = 1;
    const alreadyInActiveComponent = state.simulationComponentIds.includes(nodeId);
    if (!drag.moved || !alreadyInActiveComponent) {
      nextComponentIds = collectConnectedComponent(nodeId, state.edges, undefined, simulationScopeLimit(state.nodes.length));
      const activeSet = new Set(nextComponentIds);
      if (!alreadyInActiveComponent) {
        // Switching to a different component clears residual velocity outside the new component
        for (const velId of Object.keys(nextVelocities)) {
          if (!activeSet.has(velId)) {
            delete nextVelocities[velId];
          }
        }
        nextAnchors = buildUnrelatedAnchorRecord(nextPositions, activeSet);
      } else {
        nextAnchors = buildUnrelatedAnchorRecord(
          nextPositions,
          activeSet,
          state.simulationAnchorPositions,
        );
      }
    }
  }

  return {
    ...state,
    positions: nextPositions,
    velocities: nextVelocities,
    simulationAlpha: nextAlpha,
    simulationComponentIds: nextComponentIds,
    simulationAnchorPositions: nextAnchors,
    nodes: nextNodes,
    drag: {
      ...drag,
      lastScreenX: screenX,
      lastScreenY: screenY,
      moved,
    },
  };
}

export function endNodeDrag(state: GraphCanvasState, pointerVelocity?: GraphVelocity): GraphCanvasState {
  if (!state.drag) return state;
  const drag = state.drag;
  if (drag.kind === 'node' && drag.nodeId && drag.moved && pointerVelocity) {
    const speed = Math.hypot(pointerVelocity.vx, pointerVelocity.vy);
    if (Number.isFinite(speed) && speed >= 100) {
      const scale = Math.min(0.4, 640 / speed);
      const velocities = Object.assign(createVelocityRecord(), state.velocities);
      velocities[drag.nodeId] = { vx: pointerVelocity.vx * scale, vy: pointerVelocity.vy * scale };
      return {
        ...state,
        drag: null,
        velocities,
        simulationComponentIds: state.simulationComponentIds.length > 0
          ? state.simulationComponentIds
          : [drag.nodeId],
      };
    }
  }
  const isSettled = state.simulationAlpha <= 0 && getGraphMaxSpeed(state) < SIM_SLEEP_SPEED;
  return {
    ...state,
    drag: null,
    simulationComponentIds: isSettled ? [] : state.simulationComponentIds,
    simulationAnchorPositions: isSettled ? createPositionRecord() : state.simulationAnchorPositions,
  };
}

export function getGraphMaxSpeed(state: GraphCanvasState): number {
  let maxSpeed = 0;
  for (const node of state.nodes) {
    if (!hasGraphVelocity(state.velocities, node.id)) continue;
    const vel = state.velocities[node.id];
    if (!vel || !Number.isFinite(vel.vx) || !Number.isFinite(vel.vy)) continue;
    const speed = Math.hypot(vel.vx, vel.vy);
    if (speed > maxSpeed) maxSpeed = speed;
  }
  return maxSpeed;
}

export function getGraphKineticEnergy(state: GraphCanvasState): number {
  let energy = 0;
  for (const node of state.nodes) {
    if (!hasGraphVelocity(state.velocities, node.id)) continue;
    const vel = state.velocities[node.id];
    if (!vel || !Number.isFinite(vel.vx) || !Number.isFinite(vel.vy)) continue;
    energy += 0.5 * (vel.vx * vel.vx + vel.vy * vel.vy);
  }
  return energy;
}

export function isGraphSimulationActive(state: GraphCanvasState): boolean {
  if (state.nodes.length === 0) return false;
  return state.simulationAlpha > 0 || getGraphMaxSpeed(state) >= SIM_SLEEP_SPEED;
}

/**
 * Pure, deterministic elastic simulation stepper.
 *
 * Scopes edge springs and full repulsion to the dragged node's connected
 * component (nearest connected neighborhood for large graphs) (while pinned and through post-release settle). Unrelated
 * components are never re-relaxed, and short-range contact with unrelated nodes
 * is heavily damped and displacement-capped per substep and per gesture.
 */
export function stepGraphSimulation(
  state: GraphCanvasState,
  dtMs = 16,
): GraphCanvasState {
  if (!Number.isFinite(dtMs) || dtMs <= 0) {
    return state;
  }

  const isPinned = state.drag?.kind === 'node' && Boolean(state.drag.nodeId);
  const count = state.nodes.length;
  if (count === 0) {
    if (
      state.simulationAlpha === 0 &&
      Object.keys(state.velocities).length === 0 &&
      state.simulationComponentIds.length === 0 &&
      Object.keys(state.simulationAnchorPositions).length === 0
    ) {
      return state;
    }
    return {
      ...state,
      velocities: createVelocityRecord(),
      simulationAlpha: 0,
      simulationComponentIds: [],
      simulationAnchorPositions: createPositionRecord(),
    };
  }

  const currentMaxSpeed = getGraphMaxSpeed(state);
  if (state.simulationAlpha <= 0 && currentMaxSpeed < SIM_SLEEP_SPEED) {
    const shouldClearScope =
      !isPinned &&
      (state.simulationComponentIds.length > 0 ||
        Object.keys(state.simulationAnchorPositions).length > 0);
    if (Object.keys(state.velocities).length === 0 && !shouldClearScope) {
      return state;
    }
    return {
      ...state,
      velocities: createVelocityRecord(),
      simulationAlpha: 0,
      simulationComponentIds: isPinned ? state.simulationComponentIds : [],
      simulationAnchorPositions: isPinned ? state.simulationAnchorPositions : createPositionRecord(),
    };
  }

  const indexById = new Map<string, number>();
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  const vxs = new Float64Array(count);
  const vys = new Float64Array(count);

  for (let i = 0; i < count; i++) {
    const node = state.nodes[i];
    indexById.set(node.id, i);
    const pos = hasGraphPosition(state.positions, node.id) ? state.positions[node.id] : { x: node.x, y: node.y };
    xs[i] = Number.isFinite(pos.x) ? pos.x : 0;
    ys[i] = Number.isFinite(pos.y) ? pos.y : 0;
    const vel = hasGraphVelocity(state.velocities, node.id) ? state.velocities[node.id] : undefined;
    vxs[i] = vel && Number.isFinite(vel.vx) ? vel.vx : 0;
    vys[i] = vel && Number.isFinite(vel.vy) ? vel.vy : 0;
  }

  const pinnedIdx = isPinned && state.drag?.nodeId ? (indexById.get(state.drag.nodeId) ?? -1) : -1;

  const activeIds =
    state.simulationComponentIds.length > 0
      ? state.simulationComponentIds
      : isPinned && state.drag?.nodeId
        ? collectConnectedComponent(state.drag.nodeId, state.edges, undefined, simulationScopeLimit(count))
        : [];
  const activeSet = new Set(activeIds);
  const activeMask = new Uint8Array(count);
  let activeCount = 0;
  for (let i = 0; i < count; i++) {
    if (activeSet.has(state.nodes[i].id)) {
      activeMask[i] = 1;
      activeCount++;
    }
  }

  const anchorRecord =
    Object.keys(state.simulationAnchorPositions).length > 0
      ? state.simulationAnchorPositions
      : buildUnrelatedAnchorRecord(state.positions, activeSet);

  const anchorX = new Float64Array(count);
  const anchorY = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const id = state.nodes[i].id;
    const anchor = hasGraphPosition(anchorRecord, id) ? anchorRecord[id] : undefined;
    anchorX[i] = anchor && Number.isFinite(anchor.x) ? anchor.x : xs[i];
    anchorY[i] = anchor && Number.isFinite(anchor.y) ? anchor.y : ys[i];
  }

  const activeEdges: Array<[number, number]> = [];
  const seenUndirected = new Set<string>();
  const degrees = new Int32Array(count);
  for (const edge of state.edges) {
    if (edge.isSelfLoop) continue;
    const a = indexById.get(edge.sourceId);
    const b = indexById.get(edge.targetId);
    if (a === undefined || b === undefined || a === b) continue;
    if (activeMask[a] !== 1 || activeMask[b] !== 1) continue;
    const pairKey = a < b ? `${a}:${b}` : `${b}:${a}`;
    if (seenUndirected.has(pairKey)) continue;
    seenUndirected.add(pairKey);
    activeEdges.push([a, b]);
    degrees[a]++;
    degrees[b]++;
  }

  const restLength = clamp(168 + Math.sqrt(Math.max(1, activeCount)) * 8, 178, 215);
  const totalDtMs = Math.min(dtMs, SIM_MAX_STEP_MS);
  const substeps = Math.max(1, Math.ceil(totalDtMs / SIM_MAX_SUBSTEP_MS));
  const dt = totalDtMs / substeps / 1000;
  const dampActive = Math.exp(-SIM_VELOCITY_DAMPING * dt);
  const dampUnrelated = Math.exp(-SIM_UNRELATED_VELOCITY_DAMPING * dt);
  const alphaDecay = Math.exp(-(isPinned ? SIM_PINNED_ALPHA_DECAY : SIM_RELEASE_ALPHA_DECAY) * dt);
  const maxGestureDisp = SIM_UNRELATED_MAX_GESTURE_DISP - 0.01;

  const forcesX = new Float64Array(count);
  const forcesY = new Float64Array(count);
  const touched = new Uint8Array(count);
  // With a finite repulsion radius, an exact sweep eliminates distant pairs
  // without changing the force law (or approximating adjacent nodes).
  const repulsionOrder = Array.from({ length: count }, (_, i) => i);
  const useRepulsionSweep = count >= 96;
  let alpha = clamp(Number.isFinite(state.simulationAlpha) ? state.simulationAlpha : 0, 0, 1);

  for (let step = 0; step < substeps; step++) {
    if (alpha > 0) {
      alpha *= alphaDecay;
    }
    const forceScale = isPinned
      ? alpha
      : Math.max(0, (alpha - SIM_ALPHA_MIN) / (1 - SIM_ALPHA_MIN));

    forcesX.fill(0);
    forcesY.fill(0);

    if (forceScale > 0 && activeCount > 0) {
      if (useRepulsionSweep) repulsionOrder.sort((a, b) => xs[a] - xs[b] || a - b);
      for (let left = 0; left < count; left++) {
        const i = repulsionOrder[left];
        const iActive = activeMask[i] === 1;
        for (let right = left + 1; right < count; right++) {
          const j = repulsionOrder[right];
          if (useRepulsionSweep && xs[j] - xs[i] >= SIM_REPEL_RANGE) break;
          const jActive = activeMask[j] === 1;
          if (!iActive && !jActive) continue;

          let dx = xs[i] - xs[j];
          let dy = ys[i] - ys[j];
          const range = iActive && jActive ? SIM_REPEL_RANGE : SIM_UNRELATED_CONTACT_RANGE;
          if (Math.abs(dx) >= range || Math.abs(dy) >= range) continue;
          let dist = Math.hypot(dx, dy);
          if (dist >= range) continue;
          if (dist < 0.5) {
            const reverse = i > j;
            const a = Math.min(i, j);
            const b = Math.max(i, j);
            const fallbackAngle = ((a * 7 + b * 13 + state.layoutSeed + (reverse ? 180 : 0)) % 360) * (Math.PI / 180);
            dx = Math.cos(fallbackAngle);
            dy = Math.sin(fallbackAngle);
            dist = 1;
          }
          const ux = dx / dist;
          const uy = dy / dist;
          const overlap = range - dist;

          if (iActive && jActive) {
            // Active-component repulsion cushions siblings within the dragged cluster
            const mag = forceScale * SIM_REPEL_STRENGTH * ((overlap * overlap) / SIM_REPEL_RANGE);
            const fx = ux * mag;
            const fy = uy * mag;
            forcesX[i] += fx;
            forcesY[i] += fy;
            forcesX[j] -= fx;
            forcesY[j] -= fy;
          } else {
            // Asymmetric short-range contact: firmly deflect active nodes, gently yield unrelated ones
            const activeMag = forceScale * SIM_UNRELATED_ACTIVE_PUSH * overlap;
            const unrelatedMag = forceScale * SIM_UNRELATED_YIELD_PUSH * overlap;
            if (iActive) {
              forcesX[i] += ux * activeMag;
              forcesY[i] += uy * activeMag;
              forcesX[j] -= ux * unrelatedMag;
              forcesY[j] -= uy * unrelatedMag;
            } else {
              forcesX[i] += ux * unrelatedMag;
              forcesY[i] += uy * unrelatedMag;
              forcesX[j] -= ux * activeMag;
              forcesY[j] -= uy * activeMag;
            }
          }
        }
      }

      // Edge springs apply strictly inside the dragged node's connected component
      for (const [a, b] of activeEdges) {
        const dx = xs[b] - xs[a];
        const dy = ys[b] - ys[a];
        const dist = Math.hypot(dx, dy);
        if (dist < 0.001) continue;
        const spring = forceScale * SIM_SPRING_STIFFNESS * (dist - restLength);
        const fx = (dx / dist) * spring;
        const fy = (dy / dist) * spring;
        forcesX[a] += fx;
        forcesY[a] += fy;
        forcesX[b] -= fx;
        forcesY[b] -= fy;
      }
    }

    let maxSpeed = 0;
    let maxAccel = 0;

    for (let i = 0; i < count; i++) {
      if (i === pinnedIdx) {
        vxs[i] = 0;
        vys[i] = 0;
        continue;
      }

      if (activeMask[i] === 1) {
        const mass = 1 + 0.15 * Math.max(0, degrees[i] - 1);
        let ax = forcesX[i] / mass;
        let ay = forcesY[i] / mass;
        let accelMag = Math.hypot(ax, ay);
        if (accelMag > SIM_MAX_ACCEL) {
          const scale = SIM_MAX_ACCEL / accelMag;
          ax *= scale;
          ay *= scale;
          accelMag = SIM_MAX_ACCEL;
        }
        if (accelMag > maxAccel) maxAccel = accelMag;

        let vx = (vxs[i] + ax * dt) * dampActive;
        let vy = (vys[i] + ay * dt) * dampActive;
        let speedMag = Math.hypot(vx, vy);
        if (speedMag > SIM_MAX_SPEED) {
          const scale = SIM_MAX_SPEED / speedMag;
          vx *= scale;
          vy *= scale;
          speedMag = SIM_MAX_SPEED;
        }
        if (speedMag > maxSpeed) maxSpeed = speedMag;

        const nextX = xs[i] + vx * dt;
        const nextY = ys[i] + vy * dt;
        if (Number.isFinite(nextX) && Number.isFinite(nextY)) {
          if (nextX !== xs[i] || nextY !== ys[i]) touched[i] = 1;
          xs[i] = nextX;
          ys[i] = nextY;
          vxs[i] = vx;
          vys[i] = vy;
        } else {
          vxs[i] = 0;
          vys[i] = 0;
        }
        continue;
      }

      // Unrelated node: skip completely when untouched so distant components stay bit-exact
      if (forcesX[i] === 0 && forcesY[i] === 0 && vxs[i] === 0 && vys[i] === 0) {
        continue;
      }

      let ax = forcesX[i];
      let ay = forcesY[i];
      const ox = xs[i] - anchorX[i];
      const oy = ys[i] - anchorY[i];
      const offsetDist = Math.hypot(ox, oy);
      if (offsetDist >= maxGestureDisp - 1e-6 && offsetDist > 0) {
        const nx = ox / offsetDist;
        const ny = oy / offsetDist;
        const aOut = ax * nx + ay * ny;
        if (aOut > 0) {
          ax -= aOut * nx;
          ay -= aOut * ny;
        }
        const vOut = vxs[i] * nx + vys[i] * ny;
        if (vOut > 0) {
          vxs[i] -= vOut * nx;
          vys[i] -= vOut * ny;
        }
      }

      let accelMag = Math.hypot(ax, ay);
      if (accelMag > SIM_UNRELATED_MAX_ACCEL) {
        const scale = SIM_UNRELATED_MAX_ACCEL / accelMag;
        ax *= scale;
        ay *= scale;
        accelMag = SIM_UNRELATED_MAX_ACCEL;
      }
      if (accelMag > maxAccel) maxAccel = accelMag;

      let vx = (vxs[i] + ax * dt) * dampUnrelated;
      let vy = (vys[i] + ay * dt) * dampUnrelated;
      let speedMag = Math.hypot(vx, vy);
      if (speedMag > SIM_UNRELATED_MAX_SPEED) {
        const scale = SIM_UNRELATED_MAX_SPEED / speedMag;
        vx *= scale;
        vy *= scale;
        speedMag = SIM_UNRELATED_MAX_SPEED;
      }

      let stepDx = vx * dt;
      let stepDy = vy * dt;
      const stepDist = Math.hypot(stepDx, stepDy);
      if (stepDist > SIM_UNRELATED_MAX_SUBSTEP_DISP && stepDist > 0) {
        const scale = SIM_UNRELATED_MAX_SUBSTEP_DISP / stepDist;
        stepDx *= scale;
        stepDy *= scale;
        vx = stepDx / dt;
        vy = stepDy / dt;
      }

      let nextX = xs[i] + stepDx;
      let nextY = ys[i] + stepDy;
      const gx = nextX - anchorX[i];
      const gy = nextY - anchorY[i];
      const gDist = Math.hypot(gx, gy);
      if (gDist > maxGestureDisp && gDist > 0) {
        const scale = maxGestureDisp / gDist;
        nextX = anchorX[i] + gx * scale;
        nextY = anchorY[i] + gy * scale;
        const nx = gx / gDist;
        const ny = gy / gDist;
        const vOut = vx * nx + vy * ny;
        if (vOut > 0) {
          vx -= vOut * nx;
          vy -= vOut * ny;
        }
      }

      speedMag = Math.hypot(vx, vy);
      if (speedMag > maxSpeed) maxSpeed = speedMag;

      if (Number.isFinite(nextX) && Number.isFinite(nextY)) {
        if (nextX !== xs[i] || nextY !== ys[i]) touched[i] = 1;
        xs[i] = nextX;
        ys[i] = nextY;
        vxs[i] = vx;
        vys[i] = vy;
      } else {
        vxs[i] = 0;
        vys[i] = 0;
      }
    }

    const settled = isPinned
      ? maxSpeed < SIM_SLEEP_SPEED && (maxAccel < SIM_SLEEP_ACCEL || alpha < SIM_ALPHA_MIN)
      : maxSpeed < SIM_SLEEP_SPEED && (forceScale === 0 || maxAccel < SIM_SLEEP_ACCEL);

    if (settled) {
      vxs.fill(0);
      vys.fill(0);
      alpha = 0;
      break;
    }
  }

  const nextPositions = createPositionRecord();
  const nextVelocities = createVelocityRecord();
  const nextNodes: GraphCanvasNode[] = new Array(count);

  for (let i = 0; i < count; i++) {
    const item = state.nodes[i];
    if (i === pinnedIdx && hasGraphPosition(state.positions, item.id)) {
      const pinnedPos = state.positions[item.id];
      nextPositions[item.id] = pinnedPos;
      nextNodes[i] =
        item.x === pinnedPos.x && item.y === pinnedPos.y
          ? item
          : { ...item, x: pinnedPos.x, y: pinnedPos.y };
      continue;
    }

    if (activeMask[i] === 0 && touched[i] === 0 && hasGraphPosition(state.positions, item.id)) {
      const origPos = state.positions[item.id];
      nextPositions[item.id] = origPos;
      nextNodes[i] = item.x === origPos.x && item.y === origPos.y ? item : { ...item, x: origPos.x, y: origPos.y };
      continue;
    }

    const nextX = roundCoord(xs[i]);
    const nextY = roundCoord(ys[i]);
    const prior = state.positions[item.id];
    nextPositions[item.id] = prior?.x === nextX && prior.y === nextY ? prior : { x: nextX, y: nextY };
    nextNodes[i] = item.x === nextX && item.y === nextY ? item : { ...item, x: nextX, y: nextY };

    if (alpha > 0 || Math.hypot(vxs[i], vys[i]) >= SIM_SLEEP_SPEED) {
      const rvx = roundCoord(vxs[i]);
      const rvy = roundCoord(vys[i]);
      if (rvx !== 0 || rvy !== 0) {
        nextVelocities[item.id] = { vx: rvx, vy: rvy };
      }
    }
  }

  const isFullyResting = !isPinned && alpha === 0 && Object.keys(nextVelocities).length === 0;

  return {
    ...state,
    positions: nextPositions,
    velocities: nextVelocities,
    simulationAlpha: alpha,
    simulationComponentIds: isFullyResting ? [] : activeIds,
    simulationAnchorPositions: isFullyResting ? createPositionRecord() : anchorRecord,
    nodes: nextNodes,
  };
}

export function nudgeNode(
  state: GraphCanvasState,
  nodeId: string,
  worldDx: number,
  worldDy: number,
): GraphCanvasState {
  if (!hasGraphPosition(state.positions, nodeId) || !Number.isFinite(worldDx) || !Number.isFinite(worldDy)) {
    return state;
  }
  const current = state.positions[nodeId];
  const nextX = roundCoord(current.x + worldDx);
  const nextY = roundCoord(current.y + worldDy);
  const nextPositions = Object.assign(createPositionRecord(), state.positions);
  nextPositions[nodeId] = { x: nextX, y: nextY };
  const nextVelocities = Object.assign(createVelocityRecord(), state.velocities);
  delete nextVelocities[nodeId];
  let nextAnchors = state.simulationAnchorPositions;
  if (hasGraphPosition(state.simulationAnchorPositions, nodeId)) {
    nextAnchors = Object.assign(createPositionRecord(), state.simulationAnchorPositions);
    nextAnchors[nodeId] = { x: nextX, y: nextY };
  }
  return {
    ...state,
    selectedNodeId: nodeId,
    positions: nextPositions,
    velocities: nextVelocities,
    simulationAnchorPositions: nextAnchors,
    nodes: state.nodes.map((item) =>
      item.id === nodeId ? { ...item, x: nextX, y: nextY } : item,
    ),
  };
}

export function panBy(
  state: GraphCanvasState,
  screenDx: number,
  screenDy: number,
): GraphCanvasState {
  if (!Number.isFinite(screenDx) || !Number.isFinite(screenDy)) {
    return state;
  }
  return {
    ...state,
    viewport: {
      ...state.viewport,
      x: roundCoord(state.viewport.x + screenDx),
      y: roundCoord(state.viewport.y + screenDy),
    },
  };
}

export function beginCanvasPan(
  state: GraphCanvasState,
  screenX: number,
  screenY: number,
  pointerId = 1,
): GraphCanvasState {
  if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) {
    return state;
  }
  return {
    ...state,
    drag: {
      kind: 'pan',
      pointerId,
      startScreenX: screenX,
      startScreenY: screenY,
      lastScreenX: screenX,
      lastScreenY: screenY,
      originX: state.viewport.x,
      originY: state.viewport.y,
      moved: false,
    },
  };
}

export function moveCanvasPan(
  state: GraphCanvasState,
  screenX: number,
  screenY: number,
): GraphCanvasState {
  const drag = state.drag;
  if (!drag || drag.kind !== 'pan') {
    return state;
  }
  if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) {
    return state;
  }
  const dxScreen = screenX - drag.startScreenX;
  const dyScreen = screenY - drag.startScreenY;
  const moved = drag.moved || Math.hypot(dxScreen, dyScreen) >= DRAG_MOVE_THRESHOLD_PX;
  return {
    ...state,
    viewport: {
      ...state.viewport,
      x: roundCoord(drag.originX + dxScreen),
      y: roundCoord(drag.originY + dyScreen),
    },
    drag: {
      ...drag,
      lastScreenX: screenX,
      lastScreenY: screenY,
      moved,
    },
  };
}

export function zoomAt(
  state: GraphCanvasState,
  nextZoom: number,
  anchorScreenX: number,
  anchorScreenY: number,
): GraphCanvasState {
  if (!Number.isFinite(nextZoom) || !Number.isFinite(anchorScreenX) || !Number.isFinite(anchorScreenY)) {
    return state;
  }
  const clampedZoom = roundCoord(clamp(nextZoom, GRAPH_MIN_ZOOM, GRAPH_MAX_ZOOM));
  if (clampedZoom === state.viewport.zoom) {
    return state;
  }
  const worldAnchor = screenToWorld(state.viewport, { x: anchorScreenX, y: anchorScreenY });
  return {
    ...state,
    viewport: {
      x: roundCoord(anchorScreenX - worldAnchor.x * clampedZoom),
      y: roundCoord(anchorScreenY - worldAnchor.y * clampedZoom),
      zoom: clampedZoom,
    },
  };
}

export function fitGraphToViewport(
  state: GraphCanvasState,
  viewportWidth: number,
  viewportHeight: number,
  padding = 64,
): GraphCanvasState {
  if (
    state.nodes.length === 0 ||
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth <= 0 ||
    viewportHeight <= 0
  ) {
    return {
      ...state,
      viewport: { x: 0, y: 0, zoom: 1 },
    };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const node of state.nodes) {
    minX = Math.min(minX, node.x - node.radius);
    maxX = Math.max(maxX, node.x + node.radius);
    minY = Math.min(minY, node.y - node.radius);
    maxY = Math.max(maxY, node.y + node.radius);
  }

  const contentWidth = Math.max(1, maxX - minX);
  const contentHeight = Math.max(1, maxY - minY);
  const availWidth = Math.max(80, viewportWidth - padding * 2);
  const availHeight = Math.max(80, viewportHeight - padding * 2);
  const rawZoom = Math.min(availWidth / contentWidth, availHeight / contentHeight, 1.15);
  const zoom = roundCoord(clamp(rawZoom, GRAPH_MIN_ZOOM, GRAPH_MAX_ZOOM));
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;

  return {
    ...state,
    bounds: sanitizeBounds({ width: viewportWidth, height: viewportHeight }),
    viewport: {
      x: roundCoord(viewportWidth / 2 - centerX * zoom),
      y: roundCoord(viewportHeight / 2 - centerY * zoom),
      zoom,
    },
  };
}

/**
 * Derives live geometric endpoints, rotation, length, and upright label angles
 * for every edge directly from the current node positions.
 */
export function computeEdgeGeometries(
  state: Pick<GraphCanvasState, 'edges' | 'positions'>,
): GraphEdgeGeometry[] {
  const geometries: GraphEdgeGeometry[] = [];

  for (const edge of state.edges) {
    const src = state.positions[edge.sourceId];
    const tgt = state.positions[edge.targetId];
    if (!src || !tgt) continue;

    if (edge.isSelfLoop) {
      const loopOffset = edge.parallelIndex * 14;
      const anchorX = roundCoord(src.x + GRAPH_NODE_RENDER_RADIUS * 0.65);
      const anchorY = roundCoord(src.y - GRAPH_NODE_RENDER_RADIUS * 0.65);
      geometries.push({
        id: edge.id,
        type: edge.type,
        sourceId: edge.sourceId,
        targetId: edge.targetId,
        centerStartX: src.x,
        centerStartY: src.y,
        centerEndX: src.x,
        centerEndY: src.y,
        startX: anchorX,
        startY: anchorY,
        endX: anchorX,
        endY: anchorY,
        midX: roundCoord(src.x + GRAPH_NODE_RENDER_RADIUS + 20 + loopOffset),
        midY: roundCoord(src.y - GRAPH_NODE_RENDER_RADIUS - 14 - loopOffset),
        length: 0,
        angleDeg: 0,
        labelAngleDeg: 0,
        isSelfLoop: true,
        loopOffset,
        showLabel: true,
      });
      continue;
    }

    const dx = tgt.x - src.x;
    const dy = tgt.y - src.y;
    const centerDist = Math.hypot(dx, dy);
    const ux = centerDist > 0.001 ? dx / centerDist : 1;
    const uy = centerDist > 0.001 ? dy / centerDist : 0;

    // Canonical perpendicular normal shared by both A->B and B->A so parallel edges separate cleanly
    const canonicalSign = edge.sourceId <= edge.targetId ? 1 : -1;
    const nx = -uy * canonicalSign;
    const ny = ux * canonicalSign;
    const offset =
      edge.parallelCount > 1
        ? (edge.parallelIndex - (edge.parallelCount - 1) / 2) * PARALLEL_EDGE_SPACING
        : 0;

    const clampedOffset = clamp(offset, -(GRAPH_NODE_RENDER_RADIUS - 4), GRAPH_NODE_RENDER_RADIUS - 4);
    const chordRadius = Math.sqrt(
      Math.max(16, GRAPH_NODE_RENDER_RADIUS * GRAPH_NODE_RENDER_RADIUS - clampedOffset * clampedOffset),
    );
    const trimStart = chordRadius + SOURCE_RIM_GAP;
    const trimEnd = chordRadius + ARROW_TIP_TRIM;
    const rawLength = centerDist - trimStart - trimEnd;
    const angleDeg = roundCoord((Math.atan2(dy, dx) * 180) / Math.PI);

    let labelAngleDeg = angleDeg;
    if (labelAngleDeg > 90) labelAngleDeg = roundCoord(labelAngleDeg - 180);
    else if (labelAngleDeg <= -90) labelAngleDeg = roundCoord(labelAngleDeg + 180);

    if (rawLength <= 2) {
      const midX = roundCoord((src.x + tgt.x) / 2 + nx * clampedOffset);
      const midY = roundCoord((src.y + tgt.y) / 2 + ny * clampedOffset);
      geometries.push({
        id: edge.id,
        type: edge.type,
        sourceId: edge.sourceId,
        targetId: edge.targetId,
        centerStartX: src.x,
        centerStartY: src.y,
        centerEndX: tgt.x,
        centerEndY: tgt.y,
        startX: midX,
        startY: midY,
        endX: midX,
        endY: midY,
        midX,
        midY,
        length: 0,
        angleDeg,
        labelAngleDeg,
        isSelfLoop: false,
        loopOffset: 0,
        showLabel: false,
      });
      continue;
    }

    const startX = roundCoord(src.x + ux * trimStart + nx * clampedOffset);
    const startY = roundCoord(src.y + uy * trimStart + ny * clampedOffset);
    const endX = roundCoord(tgt.x - ux * trimEnd + nx * clampedOffset);
    const endY = roundCoord(tgt.y - uy * trimEnd + ny * clampedOffset);
    const midX = roundCoord((startX + endX) / 2);
    const midY = roundCoord((startY + endY) / 2);
    const length = roundCoord(rawLength);

    geometries.push({
      id: edge.id,
      type: edge.type,
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      centerStartX: src.x,
      centerStartY: src.y,
      centerEndX: tgt.x,
      centerEndY: tgt.y,
      startX,
      startY,
      endX,
      endY,
      midX,
      midY,
      length,
      angleDeg,
      labelAngleDeg,
      isSelfLoop: false,
      loopOffset: 0,
      showLabel: length >= 48,
    });
  }

  return geometries;
}
