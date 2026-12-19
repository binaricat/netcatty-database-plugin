/**
 * Shared Semantic v2 test renderer for Node unit tests (zero react-dom / DOM shim).
 * Renders any React tree through `@netcatty/plugin-sdk/semantic` `registerHostReactView`
 * and returns both the structured `SemanticNode[]` tree and searchable text/markup representations.
 */

import React from 'react';
import { registerHostReactView } from '@netcatty/plugin-sdk/semantic';
import type { PluginViews } from '@netcatty/plugin-sdk';
import type { HostUiUpdateV2, JsonValue, SemanticNode } from '@netcatty/plugin-contract';

export type SemanticElementNode = Exclude<SemanticNode, { kind: 'text' }>;

export interface RenderedSemanticTree {
  nodes: SemanticNode[];
  /** Human-readable plain text concatenated from all text nodes and common label props. */
  text: string;
  /** Compact structured representation `[Kind {props}]children` for regex assertions. */
  markup: string;
  /** Raw wire packets emitted during mount. */
  updates: HostUiUpdateV2[];
  /** Find all element nodes matching a kind or predicate. */
  findAll: (predicate: string | ((node: SemanticElementNode) => boolean)) => SemanticElementNode[];
  /** Find the first element node matching a kind or predicate. */
  findFirst: (predicate: string | ((node: SemanticElementNode) => boolean)) => SemanticElementNode | undefined;
}

function collectText(node: SemanticNode, out: string[]): void {
  if (node.kind === 'text') {
    out.push(node.text);
    return;
  }
  const p = node.props;
  for (const key of ['title', 'label', 'placeholder', 'description', 'action', 'emptyMessage', 'emptyText', 'summary', 'alt', 'value']) {
    const v = p[key];
    if (typeof v === 'string' && v.length > 0) out.push(v);
  }
  if (node.kind === 'Tabs' && Array.isArray(p.items)) {
    for (const item of p.items) {
      if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.label === 'string') {
        out.push(item.label);
      }
    }
  }
  if (node.kind === 'Select' && Array.isArray(p.options)) {
    for (const opt of p.options) {
      if (opt && typeof opt === 'object' && !Array.isArray(opt) && typeof opt.label === 'string') {
        out.push(opt.label);
      }
    }
  }
  if (node.kind === 'Table') {
    if (Array.isArray(p.columns)) {
      for (const col of p.columns) {
        if (col && typeof col === 'object' && !Array.isArray(col) && typeof col.label === 'string') {
          out.push(col.label);
        }
      }
    }
    if (Array.isArray(p.rows)) {
      for (const row of p.rows) {
        if (row && typeof row === 'object' && !Array.isArray(row)) {
          for (const val of Object.values(row)) {
            if (val !== null && val !== undefined) out.push(String(val));
          }
        }
      }
    }
  }
  for (const child of node.children ?? []) {
    collectText(child, out);
  }
}

function describeNode(node: SemanticNode): string {
  if (node.kind === 'text') return node.text;
  const propsStr = JSON.stringify(node.props);
  const childrenStr = (node.children ?? []).map(describeNode).join('');
  return `[${node.kind} ${propsStr}]${childrenStr}[/${node.kind}]`;
}

function walkElements(nodes: SemanticNode[], out: SemanticElementNode[]): void {
  for (const node of nodes) {
    if (node.kind === 'text') continue;
    out.push(node);
    if (node.children) walkElements(node.children, out);
  }
}

export function renderSemantic(element: React.ReactNode): RenderedSemanticTree {
  const updates: HostUiUpdateV2[] = [];
  let receive!: (value: JsonValue) => void;
  const reg = registerHostReactView(
    {
      onDidReceiveMessage(_viewId, cb) {
        receive = cb;
        return { dispose() {} };
      },
      postMessage(_viewId, packet) {
        updates.push(structuredClone(packet as HostUiUpdateV2));
      },
    } as PluginViews,
    'test-view',
    () => element,
  );
  try {
    receive({ kind: 'host-ui.open', instanceId: 'test-instance' });
    const nodes: SemanticNode[] = [];
    for (const update of updates) {
      for (const op of update.ops) {
        if (op.op === 'insert' && op.parentId === '~') {
          nodes.splice(op.index, 0, op.node);
        }
      }
    }
    const textParts: string[] = [];
    for (const n of nodes) collectText(n, textParts);
    const allElements: SemanticElementNode[] = [];
    walkElements(nodes, allElements);
    const findAll = (predicate: string | ((node: SemanticElementNode) => boolean)) =>
      typeof predicate === 'string'
        ? allElements.filter((n) => n.kind === predicate)
        : allElements.filter(predicate);
    return {
      nodes,
      text: textParts.join(' '),
      markup: nodes.map(describeNode).join(''),
      updates,
      findAll,
      findFirst: (predicate) => findAll(predicate)[0],
    };
  } finally {
    reg.dispose();
  }
}
