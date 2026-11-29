/**
 * Pure HTML/CSS interactive property-graph result canvas shared by true node/edge
 * graph engines. Drivers adapt protocol-specific results into GraphCanvasInputNode
 * and GraphCanvasInputEdge; this view has no engine-specific query protocol.
 *
 * Designed for Netcatty's host-drawn Remote DOM policy:
 * - Uses only standard HTML primitives (`div`, `span`, `button`) — zero `<svg>`, zero `<canvas>`, zero custom elements.
 * - Uses only policy-compliant inline styles (`transform`, `width`, `height`) and `--plugin-*` / host CSS tokens.
 * - Implements node pointer-dragging, live edge endpoint tracking, background panning, wheel zoom,
 *   and keyboard accessibility without the `draggable` HTML attribute.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GraphCanvasInputEdge, GraphCanvasInputNode } from '../graphCanvasModel';
import {
  GRAPH_DEFAULT_BOUNDS,
  beginCanvasPan,
  beginNodeDrag,
  computeEdgeGeometries,
  createGraphCanvasState,
  endNodeDrag,
  fitGraphToViewport,
  moveCanvasPan,
  moveNodeDrag,
  nudgeNode,
  relayoutGraphCanvas,
  selectNode,
  syncGraphCanvasResult,
  zoomAt,
  type GraphCanvasState,
  type GraphPoint,
} from '../graphCanvasModel';

export interface GraphResultCanvasProps {
  nodes: readonly GraphCanvasInputNode[];
  relationships: readonly GraphCanvasInputEdge[];
  selectedNodeId?: string | null;
  t?: (key: string, vars?: Record<string, string | number>) => string;
  onSelectNode?: (nodeId: string | null) => void;
  onExpandNode?: (node: GraphCanvasInputNode) => void;
  onNodePositionChange?: (nodeId: string, position: GraphPoint) => void;
}

const IDENTITY_T = (key: string): string => key;

export function GraphResultCanvas({
  nodes,
  relationships,
  selectedNodeId = null,
  t = IDENTITY_T,
  onSelectNode,
  onExpandNode,
  onNodePositionChange,
}: GraphResultCanvasProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const knownPositionsRef = useRef<Record<string, GraphPoint>>({});
  const lastDragMovedRef = useRef(false);
  const initialFitDoneRef = useRef(false);
  const prevNodeIdsRef = useRef<Set<string>>(new Set(nodes.map((n) => n.id)));
  const selectedNodeIdRef = useRef<string | null>(selectedNodeId);
  selectedNodeIdRef.current = selectedNodeId;

  const [state, setState] = useState<GraphCanvasState>(() => {
    const initial = createGraphCanvasState(nodes, relationships, {
      selectedNodeId,
      bounds: GRAPH_DEFAULT_BOUNDS,
    });
    knownPositionsRef.current = { ...initial.positions };
    return initial;
  });

  const stateRef = useRef(state);
  stateRef.current = state;

  const measureStage = useCallback(() => {
    const el = stageRef.current;
    if (!el) return null;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      // In host-drawn Remote DOM, the plugin stylesheet lives in the host shadow root
      // rather than the isolated plugin window, so unstyled layout boxes (position: static)
      // must not overwrite GRAPH_DEFAULT_BOUNDS.
      if (window.getComputedStyle(el).position === 'static') {
        return null;
      }
    }
    const rect = el.getBoundingClientRect();
    if (rect.width > 80 && rect.height > 80) {
      return { width: rect.width, height: rect.height, left: rect.left, top: rect.top };
    }
    return null;
  }, []);

  // Center and fit graph once actual stage dimensions are available in browser DOM
  useEffect(() => {
    if (initialFitDoneRef.current) return;
    const measured = measureStage();
    if (!measured) return;
    initialFitDoneRef.current = true;
    setState((prev) => fitGraphToViewport(prev, measured.width, measured.height, 68));
  }, [measureStage]);

  // Sync external node/relationship updates while preserving coordinates of still-present IDs
  useEffect(() => {
    const incomingIds = new Set(nodes.map((n) => n.id));
    let hasOverlap = false;
    for (const id of incomingIds) {
      if (prevNodeIdsRef.current.has(id) || knownPositionsRef.current[id]) {
        hasOverlap = true;
        break;
      }
    }
    prevNodeIdsRef.current = incomingIds;

    setState((prev) => {
      const measured = measureStage();
      const bounds = measured ? { width: measured.width, height: measured.height } : prev.bounds;

      if (!hasOverlap && nodes.length > 0) {
        const fresh = createGraphCanvasState(nodes, relationships, {
          bounds,
          selectedNodeId: selectedNodeIdRef.current,
          seed: prev.layoutSeed,
        });
        knownPositionsRef.current = { ...knownPositionsRef.current, ...fresh.positions };
        return measured ? fitGraphToViewport(fresh, measured.width, measured.height, 68) : fresh;
      }

      const synced = syncGraphCanvasResult(prev, nodes, relationships, {
        bounds,
        preservedPositions: knownPositionsRef.current,
      });
      knownPositionsRef.current = { ...knownPositionsRef.current, ...synced.positions };
      return synced;
    });
  }, [nodes, relationships, measureStage]);

  // Keep local selection synced when parent updates selectedNodeId
  useEffect(() => {
    setState((prev) => {
      if (prev.selectedNodeId === selectedNodeId) return prev;
      return selectNode(prev, selectedNodeId);
    });
  }, [selectedNodeId]);

  // Native non-passive wheel listener for smooth zoom at cursor without scrolling page
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const measured = measureStage();
      const zoomFactor = Math.min(1.25, Math.max(0.8, Math.exp(-event.deltaY * 0.0016)));
      setState((prev) => {
        let anchorX = prev.bounds.width / 2;
        let anchorY = prev.bounds.height / 2;
        if (measured) {
          const localX = event.clientX - measured.left;
          const localY = event.clientY - measured.top;
          if (localX >= 0 && localX <= measured.width && localY >= 0 && localY <= measured.height) {
            anchorX = localX;
            anchorY = localY;
          }
        }
        return zoomAt(prev, prev.viewport.zoom * zoomFactor, anchorX, anchorY);
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
    };
  }, [measureStage]);

  const applyPointerMove = useCallback(
    (clientX: number, clientY: number, pointerId?: number) => {
      const prev = stateRef.current;
      if (!prev.drag) return;
      if (pointerId !== undefined && prev.drag.pointerId !== pointerId) return;
      if (prev.drag.lastScreenX === clientX && prev.drag.lastScreenY === clientY) return;

      if (prev.drag.kind === 'node') {
        const next = moveNodeDrag(prev, clientX, clientY);
        stateRef.current = next;
        const nodeId = next.drag?.nodeId;
        if (nodeId && next.positions[nodeId]) {
          knownPositionsRef.current[nodeId] = next.positions[nodeId];
          if (next.drag?.moved) {
            lastDragMovedRef.current = true;
          }
          setState(next);
          onNodePositionChange?.(nodeId, next.positions[nodeId]);
        }
        return;
      }

      const next = moveCanvasPan(prev, clientX, clientY);
      stateRef.current = next;
      if (next.drag?.moved) {
        lastDragMovedRef.current = true;
      }
      setState(next);
    },
    [onNodePositionChange],
  );

  const applyPointerEnd = useCallback(
    (pointerId?: number) => {
      const current = stateRef.current;
      if (!current.drag) return;
      if (pointerId !== undefined && current.drag.pointerId !== pointerId) return;

      const wasUnmovedBackgroundClick = current.drag.kind === 'pan' && !current.drag.moved;
      const ended = endNodeDrag(current);
      const next = wasUnmovedBackgroundClick ? selectNode(ended, null) : ended;
      stateRef.current = next;
      setState(next);
      if (wasUnmovedBackgroundClick) {
        onSelectNode?.(null);
      }
    },
    [onSelectNode],
  );

  // Track pointer move/up on window while dragging so fast pointer motions never drop
  const isDragging = state.drag !== null;
  useEffect(() => {
    if (!isDragging || typeof window === 'undefined') return;
    const handleWindowPointerMove = (event: PointerEvent) => {
      applyPointerMove(event.clientX, event.clientY, event.pointerId);
    };
    const handleWindowPointerUp = (event: PointerEvent) => {
      applyPointerEnd(event.pointerId);
    };
    window.addEventListener('pointermove', handleWindowPointerMove);
    window.addEventListener('pointerup', handleWindowPointerUp);
    window.addEventListener('pointercancel', handleWindowPointerUp);
    return () => {
      window.removeEventListener('pointermove', handleWindowPointerMove);
      window.removeEventListener('pointerup', handleWindowPointerUp);
      window.removeEventListener('pointercancel', handleWindowPointerUp);
    };
  }, [isDragging, applyPointerMove, applyPointerEnd]);

  const handleStagePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    lastDragMovedRef.current = false;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic or unsupported pointer capture environments fall back to window/stage handlers
    }
    const next = beginCanvasPan(stateRef.current, event.clientX, event.clientY, event.pointerId);
    stateRef.current = next;
    setState(next);
  };

  const handleNodePointerDown = (
    event: React.PointerEvent<HTMLButtonElement>,
    nodeId: string,
  ) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    lastDragMovedRef.current = false;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic or unsupported pointer capture environments fall back to window/stage handlers
    }
    const next = beginNodeDrag(stateRef.current, nodeId, event.clientX, event.clientY, event.pointerId);
    stateRef.current = next;
    setState(next);
    onSelectNode?.(nodeId);
  };

  const handleNodeClick = (event: React.MouseEvent<HTMLButtonElement>, nodeId: string) => {
    event.stopPropagation();
    setState((prev) => selectNode(prev, nodeId));
    onSelectNode?.(nodeId);
  };

  const handleNodeDoubleClick = (
    event: React.MouseEvent<HTMLButtonElement>,
    node: GraphCanvasInputNode,
  ) => {
    event.stopPropagation();
    if (lastDragMovedRef.current) return;
    onExpandNode?.(node);
  };

  const handleNodeKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    node: GraphCanvasInputNode,
  ) => {
    const step = event.shiftKey ? 60 : 24;
    let dx = 0;
    let dy = 0;
    if (event.key === 'ArrowLeft') dx = -step;
    else if (event.key === 'ArrowRight') dx = step;
    else if (event.key === 'ArrowUp') dy = -step;
    else if (event.key === 'ArrowDown') dy = step;
    else if (event.key === 'Enter' && event.shiftKey) {
      event.preventDefault();
      onExpandNode?.(node);
      return;
    } else {
      return;
    }

    event.preventDefault();
    const next = nudgeNode(stateRef.current, node.id, dx, dy);
    stateRef.current = next;
    setState(next);
    if (next.positions[node.id]) {
      knownPositionsRef.current[node.id] = next.positions[node.id];
      onNodePositionChange?.(node.id, next.positions[node.id]);
    }
    onSelectNode?.(node.id);
  };

  const handleZoomStep = (factor: number) => {
    const measured = measureStage();
    const anchorX = measured ? measured.width / 2 : state.bounds.width / 2;
    const anchorY = measured ? measured.height / 2 : state.bounds.height / 2;
    setState((prev) => zoomAt(prev, prev.viewport.zoom * factor, anchorX, anchorY));
  };

  const handleFitView = () => {
    const measured = measureStage();
    const width = measured ? measured.width : state.bounds.width;
    const height = measured ? measured.height : state.bounds.height;
    setState((prev) => fitGraphToViewport(prev, width, height, 68));
  };

  const handleRelayout = () => {
    const measured = measureStage();
    const width = measured ? measured.width : state.bounds.width;
    const height = measured ? measured.height : state.bounds.height;
    setState((prev) => {
      const laidOut = relayoutGraphCanvas(prev, {
        bounds: { width, height },
        seed: prev.layoutSeed + 1,
      });
      knownPositionsRef.current = { ...knownPositionsRef.current, ...laidOut.positions };
      return fitGraphToViewport(laidOut, width, height, 68);
    });
  };

  const edgeGeometries = useMemo(() => computeEdgeGeometries(state), [state]);

  const distinctLabels = useMemo(() => {
    const seen = new Map<string, number>();
    for (const node of state.nodes) {
      if (!seen.has(node.primaryLabel)) {
        seen.set(node.primaryLabel, node.toneIndex);
      }
    }
    return Array.from(seen.entries()).slice(0, 6);
  }, [state.nodes]);

  const activeNodeId = state.drag?.kind === 'node' ? state.drag.nodeId ?? null : state.selectedNodeId;
  const zoomPercent = Math.round(state.viewport.zoom * 100);
  const stageClass = [
    'ndb-graph-canvas-stage',
    state.drag?.kind === 'pan' ? 'is-panning' : '',
    state.drag?.kind === 'node' ? 'is-dragging-node' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={stageRef}
      className={stageClass}
      role="application"
      aria-label={t('Graph result canvas')}
      onPointerDown={handleStagePointerDown}
      onPointerMove={(e) => applyPointerMove(e.clientX, e.clientY, e.pointerId)}
      onPointerUp={(e) => applyPointerEnd(e.pointerId)}
      onPointerCancel={(e) => applyPointerEnd(e.pointerId)}
    >
      {state.truncation && (
        <div className="ndb-graph-truncation ndb-muted" role="status">
          {t('Showing {shown} of {total} nodes', {
            shown: state.nodes.length,
            total: state.truncation.nodeTotal,
          })}
        </div>
      )}
      <div
        className="ndb-graph-world"
        style={{
          transform: `translate(${state.viewport.x}px, ${state.viewport.y}px) scale(${state.viewport.zoom})`,
        }}
      >
        <div className="ndb-graph-edges-layer" aria-hidden="true">
          {edgeGeometries.map((edge) => {
            const isHighlighted =
              activeNodeId !== null &&
              (edge.sourceId === activeNodeId || edge.targetId === activeNodeId);

            if (edge.isSelfLoop) {
              const loopSize = 36 + edge.loopOffset;
              return (
                <React.Fragment key={edge.id}>
                  <div
                    className={`ndb-graph-edge-loop${isHighlighted ? ' is-highlighted' : ''}`}
                    style={{
                      width: `${loopSize}px`,
                      height: `${loopSize}px`,
                      transform: `translate(${edge.startX}px, ${edge.startY}px) translate(-22%, -78%)`,
                    }}
                  />
                  <span
                    className={`ndb-graph-edge-label ndb-mono${isHighlighted ? ' is-highlighted' : ''}`}
                    style={{
                      transform: `translate(${edge.midX}px, ${edge.midY}px) translate(-50%, -50%)`,
                    }}
                  >
                    {edge.type}
                  </span>
                </React.Fragment>
              );
            }

            if (edge.length <= 0) return null;

            return (
              <React.Fragment key={edge.id}>
                <div
                  className={`ndb-graph-edge-line${isHighlighted ? ' is-highlighted' : ''}`}
                  style={{
                    width: `${edge.length}px`,
                    transform: `translate(${edge.startX}px, ${edge.startY}px) rotate(${edge.angleDeg}deg)`,
                  }}
                >
                  <span className="ndb-graph-edge-arrow" />
                </div>
                {edge.showLabel && (
                  <span
                    className={`ndb-graph-edge-label ndb-mono${isHighlighted ? ' is-highlighted' : ''}`}
                    style={{
                      transform: `translate(${edge.midX}px, ${edge.midY}px) translate(-50%, -50%) rotate(${edge.labelAngleDeg}deg)`,
                    }}
                  >
                    {edge.type}
                  </span>
                )}
              </React.Fragment>
            );
          })}
        </div>

        <div className="ndb-graph-nodes-layer">
          {state.nodes.map((item) => {
            const isSelected = state.selectedNodeId === item.id;
            const isBeingDragged =
              state.drag?.kind === 'node' && state.drag.nodeId === item.id;
            const nodeClass = [
              'ndb-graph-node',
              `ndb-graph-node-tone-${item.toneIndex}`,
              isSelected ? 'is-selected' : '',
              isBeingDragged ? 'is-dragging' : '',
            ]
              .filter(Boolean)
              .join(' ');

            return (
              <button
                key={item.id}
                type="button"
                className={nodeClass}
                aria-label={item.accessibleName}
                aria-pressed={isSelected}
                title={item.accessibleName}
                style={{
                  transform: `translate(${item.x}px, ${item.y}px) translate(-50%, -50%)`,
                }}
                onPointerDown={(e) => handleNodePointerDown(e, item.id)}
                onClick={(e) => handleNodeClick(e, item.id)}
                onDoubleClick={(e) => handleNodeDoubleClick(e, item.node)}
                onKeyDown={(e) => handleNodeKeyDown(e, item.node)}
              >
                <span className="ndb-graph-node-label ndb-mono">
                  {`:${item.primaryLabel}`}
                </span>
                <span className="ndb-graph-node-title">{item.displayLabel}</span>
              </button>
            );
          })}
        </div>
      </div>

      {distinctLabels.length > 0 && (
        <div
          className="ndb-graph-legend"
          onPointerDown={(e) => e.stopPropagation()}
        >
          {distinctLabels.map(([label, tone]) => (
            <span key={label} className="ndb-graph-legend-item ndb-mono">
              <span className={`ndb-graph-legend-dot ndb-graph-node-tone-${tone}`} />
              <span>{`:${label}`}</span>
            </span>
          ))}
        </div>
      )}

      <div
        className="ndb-graph-controls"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="ndb-graph-ctrl-btn ndb-mono"
          aria-label={t('Zoom out')}
          title={t('Zoom out')}
          onClick={() => handleZoomStep(1 / 1.2)}
        >
          {'−'}
        </button>
        <span className="ndb-graph-zoom-readout ndb-mono">{`${zoomPercent}%`}</span>
        <button
          type="button"
          className="ndb-graph-ctrl-btn ndb-mono"
          aria-label={t('Zoom in')}
          title={t('Zoom in')}
          onClick={() => handleZoomStep(1.2)}
        >
          {'+'}
        </button>
        <button
          type="button"
          className="ndb-graph-ctrl-btn"
          aria-label={t('Fit graph')}
          title={t('Fit graph')}
          onClick={handleFitView}
        >
          {t('Fit')}
        </button>
        <button
          type="button"
          className="ndb-graph-ctrl-btn"
          aria-label={t('Reset layout')}
          title={t('Reset layout')}
          onClick={handleRelayout}
        >
          {t('Layout')}
        </button>
      </div>
    </div>
  );
}
