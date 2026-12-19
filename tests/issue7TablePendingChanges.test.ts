/**
 * Reproduction & regression suite for Netcatty Database Issue #7:
 * Pending changes bar ("+ Add Row", inline cell edits, row deletes) and staged
 * rows must not vanish after waiting past the auto-refresh / toast windows,
 * across background auto-refresh ticks, in-flight query races, parent
 * environment re-renders, or switching between table tabs.
 *
 * Uses the SDK v2 semantic reconciler directly in Node (zero react-dom / DOM polyfill).
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { registerHostReactView } from '@netcatty/plugin-sdk/semantic';
import type { HostUiUpdateV2, SemanticNode } from '@netcatty/plugin-contract';
import type { PluginContext } from '@netcatty/plugin-sdk';
import { DatabaseWorkbench } from '../src/ui/DatabaseWorkbench';
import { createModalBridge } from '../src/ui/sessionManager';

type ElementNode = Exclude<SemanticNode, { kind: 'text' }>;
type TreeRoot = { id: '~'; kind: '__root__'; children: SemanticNode[] };

interface WorkbenchHarness {
  context: PluginContext;
  tree: TreeRoot;
  nodes: () => ElementNode[];
  text: (node?: SemanticNode | TreeRoot) => string;
  find: (pred: (n: ElementNode) => boolean) => ElementNode | undefined;
  findAll: (pred: (n: ElementNode) => boolean) => ElementNode[];
  settle: (pred: () => boolean, label?: string, maxMs?: number) => Promise<void>;
  fireEvent: (node: ElementNode, props: Record<string, unknown>) => Promise<void>;
  clickButton: (label: string, exact?: boolean) => Promise<void>;
  waitMs: (ms: number) => Promise<void>;
  setLocale: (locale: 'en' | 'zh-CN') => Promise<void>;
  setTheme: (theme: 'dark' | 'light') => Promise<void>;
  getGridProps: () => {
    columns: Array<{ name: string }>;
    rows: unknown[][];
    dirtyCells: Record<string, unknown>;
    insertedRows: Array<Record<string, unknown>>;
    deletedRowIndices: number[];
    selectedRowIndices: number[];
    loading?: boolean;
  };
  dispose: () => Promise<void>;
}

async function mountWorkbenchHarness(): Promise<WorkbenchHarness> {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  const VIEW = 'com.binaricat.netcatty-database.workbench';
  const instanceId = 'issue-7-test';
  const receivers = new Map<string, Set<(msg: unknown) => void>>();
  const storageMap = new Map<string, unknown>();
  const secretsMap = new Map<string, string>();
  const envListeners = new Set<(env: { locale: string; theme: 'dark' | 'light' }) => void>();
  const tree: TreeRoot = { id: '~', kind: '__root__', children: [] };

  const allNodes = (root: SemanticNode | TreeRoot = tree): SemanticNode[] => {
    const out: SemanticNode[] = [];
    const visit = (node: SemanticNode) => {
      out.push(node);
      if (node.kind !== 'text' && node.children) {
        node.children.forEach(visit);
      }
    };
    if (root.kind === '__root__') {
      root.children.forEach(visit);
    } else if (root.kind !== 'text') {
      root.children?.forEach(visit);
    }
    return out;
  };

  const nodes = (root: SemanticNode | TreeRoot = tree): ElementNode[] =>
    allNodes(root).filter((n): n is ElementNode => n.kind !== 'text');

  const findById = (id: string): SemanticNode | TreeRoot | undefined => {
    if (id === '~') return tree;
    return allNodes(tree).find((n) => n.id === id);
  };

  const applyUpdate = (msg: HostUiUpdateV2) => {
    if (msg.kind !== 'host-ui.v2.update') return;
    for (const op of msg.ops) {
      if (op.op === 'insert') {
        const parent = findById(op.parentId);
        assert.ok(parent && parent.kind !== 'text', `insert target missing: ${op.parentId}`);
        parent.children ??= [];
        parent.children.splice(op.index, 0, structuredClone(op.node));
      } else if (op.op === 'remove') {
        const parent = findById(op.parentId);
        assert.ok(parent && parent.kind !== 'text', `remove target missing: ${op.parentId}`);
        parent.children?.splice(op.index, 1);
      } else if (op.op === 'replaceProps') {
        const target = findById(op.nodeId);
        assert.ok(target && target.kind !== 'text' && target.kind !== '__root__', `replaceProps target missing: ${op.nodeId}`);
        target.props = structuredClone(op.props);
        target.events = [...(op.events ?? [])];
      } else if (op.op === 'setText') {
        const target = findById(op.nodeId);
        assert.ok(target && target.kind === 'text', `setText target missing: ${op.nodeId}`);
        target.text = op.text;
      }
    }
  };

  const mutableEnvironment = {
    locale: 'en',
    theme: 'dark' as 'dark' | 'light',
    reducedMotion: false,
    highContrast: false,
    themeTokens: {},
    onDidChange(fn: (ev: { locale: string; theme: 'dark' | 'light' }) => void) {
      envListeners.add(fn);
      return {
        dispose() {
          envListeners.delete(fn);
        },
      };
    },
  };

  const context = {
    pluginId: 'com.binaricat.netcatty-database',
    ui: {
      quickPick: async () => undefined,
      openFile: async () => ({ cancelled: true }),
      saveFile: async () => ({ cancelled: true }),
      showMessage: async () => undefined,
      showConfirm: async () => true,
      showInputBox: async () => undefined,
    },
    clipboard: {
      writeText: async () => true,
      readText: async () => '',
    },
    secrets: {
      get: async (k: string) => secretsMap.get(k),
      set: async (k: string, v: string) => {
        secretsMap.set(k, v);
      },
      delete: async (k: string) => {
        secretsMap.delete(k);
      },
    },
    enabledFeatures: new Set([
      'views.host-drawn',
      'views.host-drawn.v2',
      'ai.sidebar-tools',
      'host.interactions',
    ]),
    environment: mutableEnvironment,
    subscriptions: { add() {} },
    storage: {
      keys: async () => [...storageMap.keys()],
      get: async (key: string) => structuredClone(storageMap.get(key)),
      set: async (key: string, val: unknown) => {
        storageMap.set(key, structuredClone(val));
      },
      delete: async (key: string) => {
        storageMap.delete(key);
      },
    },
    agent: {
      listBackends: async () => ({ items: [] }),
      closeChat: async () => {},
    },
    vault: {
      selectHosts: async () => ({ cancelled: true }),
      requestConnect: async () => ({ cancelled: false, status: 'requested' }),
    },
    ai: {
      registerTools: async () => ({ dispose() {} }),
      setContext: async () => {},
      clearContext: async () => {},
      openChat: async () => {
        throw new Error('No live AI in test');
      },
      openSidebar: async () => {},
      closeSidebar: async () => {},
    },
    views: {
      onDidReceiveMessage(id: string, listener: (msg: unknown) => void) {
        let set = receivers.get(id);
        if (!set) {
          set = new Set();
          receivers.set(id, set);
        }
        set.add(listener);
        return {
          dispose() {
            const current = receivers.get(id);
            current?.delete(listener);
            if (current && current.size === 0) receivers.delete(id);
          },
        };
      },
      getState: async () => null,
      setState: async () => {},
      postMessage(id: string, message: unknown) {
        assert.equal(id, VIEW);
        applyUpdate(message as HostUiUpdateV2);
      },
    },
  } as unknown as PluginContext;

  const modalBridge = createModalBridge();
  const registration = registerHostReactView(
    context.views,
    VIEW,
    () => React.createElement(DatabaseWorkbench, { context, modalBridge }),
  );

  const receive = (msg: Record<string, unknown>) => {
    const payload = { instanceId, ...msg };
    for (const listener of [...(receivers.get(VIEW) ?? [])]) {
      listener(payload);
    }
  };

  const text = (node: SemanticNode | TreeRoot = tree): string => {
    if (node.kind === 'text') return node.text;
    if (node.kind === '__root__') return node.children.map((child) => text(child)).join('');
    const parts: string[] = [];
    if (node.kind === 'Select' && Array.isArray(node.props.options)) {
      for (const opt of node.props.options) {
        if (opt && typeof opt === 'object' && !Array.isArray(opt) && typeof opt.label === 'string') {
          parts.push(opt.label);
        }
      }
    }
    for (const child of node.children ?? []) {
      parts.push(text(child));
    }
    return parts.join('');
  };

  const find = (pred: (n: ElementNode) => boolean) => nodes().find(pred);
  const findAll = (pred: (n: ElementNode) => boolean) => nodes().filter(pred);
  const tick = () => new Promise<void>((r) => setTimeout(r, 25));

  const settle = async (pred: () => boolean, label = 'condition', maxMs = 4000) => {
    const steps = Math.ceil(maxMs / 25);
    for (let i = 0; i < steps; i++) {
      await act(async () => {
        await tick();
      });
      if (pred()) return;
    }
    throw new Error(`Timed out waiting for ${label}: ${text().slice(0, 400)}`);
  };

  const fireEvent = async (node: ElementNode, props: Record<string, unknown>) => {
    await act(async () => {
      receive({ kind: 'host-ui.event', event: { nodeId: node.id, ...props } });
      await tick();
    });
  };

  const isClickable = (n: ElementNode) =>
    n.kind === 'Button' || (n.kind === 'Card' && (n.events ?? []).includes('click'));

  const clickButton = async (label: string, exact = false) => {
    const btn = find(
      (n) =>
        isClickable(n) &&
        (exact ? text(n).trim() === label : text(n).includes(label)),
    );
    assert.ok(btn, `Expected clickable "${label}"`);
    assert.ok(!btn.props.disabled, `Button "${label}" must not be disabled`);
    await fireEvent(btn, { type: 'click' });
  };

  await act(async () => {
    receive({ kind: 'host-ui.open', stateScope: VIEW });
    await tick();
  });
  await settle(
    () => Boolean(find((n) => isClickable(n) && text(n).includes('Launch Sample SQLite'))),
    'Welcome view',
  );

  return {
    context,
    tree,
    nodes,
    text,
    find,
    findAll,
    settle,
    fireEvent,
    clickButton,
    waitMs: async (ms: number) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const chunk = Math.min(250, Math.max(10, deadline - Date.now()));
        await act(async () => {
          await new Promise<void>((r) => setTimeout(r, chunk));
        });
      }
    },
    setLocale: async (locale) => {
      await act(async () => {
        mutableEnvironment.locale = locale;
        envListeners.forEach((fn) => fn(mutableEnvironment));
        await tick();
      });
    },
    setTheme: async (theme) => {
      await act(async () => {
        mutableEnvironment.theme = theme;
        envListeners.forEach((fn) => fn(mutableEnvironment));
        await tick();
      });
    },
    getGridProps: () => {
      const grid = find((n) => n.kind === 'DataGrid');
      assert.ok(grid, 'Expected mounted DataGrid widget');
      return grid.props as unknown as ReturnType<WorkbenchHarness['getGridProps']>;
    },
    dispose: async () => {
      await act(async () => {
        receive({ kind: 'host-ui.close' });
        await tick();
      });
      registration.dispose();
    },
  };
}

function findTableBtn(h: WorkbenchHarness, tableName: string): ElementNode | undefined {
  return h.find(
    (n) =>
      n.kind === 'Button' &&
      n.props.title === tableName &&
      h.text(n).includes(tableName),
  );
}

async function openSampleTable(h: WorkbenchHarness, tableName: string) {
  await h.settle(() => Boolean(findTableBtn(h, tableName)), `sidebar table button for "${tableName}"`, 6000);
  const tblBtn = findTableBtn(h, tableName)!;
  await h.fireEvent(tblBtn, { type: 'click' });
  await h.settle(() => {
    const grid = h.find((n) => n.kind === 'DataGrid');
    if (!grid) return false;
    const props = grid.props as { rows?: unknown[]; loading?: boolean };
    return Array.isArray(props.rows) && props.rows.length > 0 && !props.loading;
  }, `${tableName} table loaded`, 6000);
}

function getAutoRefreshSelect(h: WorkbenchHarness): ElementNode {
  const select = h.find(
    (n) =>
      n.kind === 'Select' &&
      Array.isArray(n.props.options) &&
      n.props.options.some(
        (o) =>
          o &&
          typeof o === 'object' &&
          !Array.isArray(o) &&
          typeof o.label === 'string' &&
          (o.label.includes('Auto:') || o.label.includes('自动刷新')),
      ),
  );
  assert.ok(select, 'Expected Auto Refresh Select');
  return select;
}

function getPendingRegion(h: WorkbenchHarness): ElementNode | undefined {
  return h.find(
    (n) =>
      n.kind === 'Stack' &&
      (n.props.layout as { surface?: string } | undefined)?.surface === 'warning-soft' &&
      (h.text(n).includes('Pending changes') || h.text(n).includes('待提交变更')),
  );
}

function findTabBtn(h: WorkbenchHarness, tableName: string): ElementNode | undefined {
  return h.find(
    (n) =>
      n.kind === 'Button' &&
      typeof n.props.title === 'string' &&
      n.props.title.includes(' — ') &&
      h.text(n).includes(tableName),
  );
}

test('Issue #7: SQLite Add Row, Cell Edit, and Row Delete stay staged past >4.3s even with 2s Auto-Refresh and re-renders', async () => {
  const h = await mountWorkbenchHarness();
  try {
    await h.clickButton('Launch Sample SQLite');
    await h.settle(
      () => Boolean(findTableBtn(h, 'customers') && findTableBtn(h, 'orders')),
      'Sample SQLite explorer loaded',
      6000,
    );
    await openSampleTable(h, 'customers');

    // Auto Refresh defaults to Off ('0')
    const selectInitial = getAutoRefreshSelect(h);
    assert.equal(selectInitial.props.value ?? '0', '0');

    // Explicitly enable 2s auto-refresh (reproduces the Issue #7 screen recording state)
    await h.fireEvent(selectInitial, { type: 'change', value: '2' });
    assert.equal(getAutoRefreshSelect(h).props.value, '2');

    // Stage Add Row (+1 insert), inline Cell Edit (~1 cell), and Row Delete (-1 delete)
    await h.clickButton('Add Row');
    await h.settle(() => Boolean(getPendingRegion(h)), 'Pending changes bar after Add Row');

    const gridNode = h.find((n) => n.kind === 'DataGrid')!;
    const initialProps = h.getGridProps();
    assert.equal(initialProps.insertedRows.length, 1);

    // Edit the newly inserted row AND an existing cell, and delete row 0
    await h.fireEvent(gridNode, {
      type: 'widget',
      widgetEvent: 'cellEdit',
      detail: { rowIndex: initialProps.rows.length, colName: 'name', value: 'Issue7 Customer', isNull: false },
    });
    await h.fireEvent(gridNode, {
      type: 'widget',
      widgetEvent: 'cellEdit',
      detail: { rowIndex: 1, colName: 'tier', value: 'enterprise', isNull: false },
    });
    await h.fireEvent(gridNode, {
      type: 'widget',
      widgetEvent: 'rowSelect',
      detail: { selectedRowIndices: [0] },
    });
    await h.clickButton('Delete Selected');

    await h.settle(() => {
      const p = h.getGridProps();
      return p.insertedRows.length === 1 && Object.keys(p.dirtyCells).length === 1 && p.deletedRowIndices.length === 1;
    }, 'all staged mutations reflected');

    // Verify Auto Refresh selector explicitly indicates it is paused while pending edits exist
    assert.match(h.text(getAutoRefreshSelect(h)), /Auto: 2s \(Paused\)/);

    // Wait > 4.3s (crossing two 2s auto-refresh windows AND the 4s toast window) while triggering parent re-renders
    await h.setTheme('light');
    await h.setLocale('zh-CN');
    await h.settle(
      () => Boolean(getPendingRegion(h)) && h.text(getPendingRegion(h)).includes('待提交变更'),
      'zh-CN Pending changes bar',
    );
    assert.match(h.text(getAutoRefreshSelect(h)), /自动刷新: 2s \(已暂停\)/);

    await h.waitMs(4300);
    await h.setLocale('en');
    await h.setTheme('dark');

    // Pending bar and all 3 mutation types must STILL be intact
    const pendingBar = getPendingRegion(h);
    assert.ok(pendingBar, 'Pending changes bar must survive >4.3s with 2s Auto-Refresh enabled');
    const pendingText = h.text(pendingBar);
    assert.ok(pendingText.includes('+1 insert'), `Expected +1 insert, got: ${pendingText}`);
    assert.ok(pendingText.includes('~1 cell'), `Expected ~1 cell, got: ${pendingText}`);
    assert.ok(pendingText.includes('-1 delete'), `Expected -1 delete, got: ${pendingText}`);

    const afterWaitProps = h.getGridProps();
    assert.equal(afterWaitProps.insertedRows.length, 1);
    assert.equal(afterWaitProps.insertedRows[0]?.name, 'Issue7 Customer');
    assert.equal(afterWaitProps.dirtyCells['1:tier'], 'enterprise');
    assert.deepEqual(afterWaitProps.deletedRowIndices, [0]);

    // Explicitly Discard -> pending changes clear and Auto Refresh resumes working on clean state
    await h.clickButton('Discard', true);
    await h.settle(() => !getPendingRegion(h) && h.getGridProps().insertedRows.length === 0, 'Discard clears pending changes');
    assert.equal(h.text(getAutoRefreshSelect(h)), 'Auto: OffAuto: 2sAuto: 5sAuto: 10sAuto: 30s');
  } finally {
    await h.dispose();
  }
});

test('Issue #7: Auto-Refresh setting is isolated per table tab and in-flight browseTable race preserves pending edits', async () => {
  const { SqliteDriver } = await import('../src/drivers/sqliteDriver');
  const h = await mountWorkbenchHarness();

  const origBrowse = SqliteDriver.prototype.browseTable;
  let holdBrowse = false;
  let resolveHeldBrowse: (() => void) | null = null;
  let browseCalls = 0;

  SqliteDriver.prototype.browseTable = async function (database, schema, table, opts) {
    browseCalls++;
    const result = await origBrowse.call(this, database, schema, table, opts);
    if (holdBrowse) {
      holdBrowse = false;
      await new Promise<void>((resolve) => {
        resolveHeldBrowse = resolve;
      });
    }
    return result;
  };

  try {
    await h.clickButton('Launch Sample SQLite');
    await h.settle(
      () => Boolean(findTableBtn(h, 'customers') && findTableBtn(h, 'orders')),
      'Sample SQLite explorer loaded',
      6000,
    );

    // Open two table tabs: orders and customers
    await openSampleTable(h, 'orders');
    await h.fireEvent(getAutoRefreshSelect(h), { type: 'change', value: '2' });
    assert.equal(getAutoRefreshSelect(h).props.value, '2');

    await openSampleTable(h, 'customers');
    // customers must NOT inherit 2s auto-refresh from orders
    assert.equal(getAutoRefreshSelect(h).props.value ?? '0', '0');

    // Stage Add Row on customers and wait >2.2s, plus switch tabs back & forth -> customers edits persist
    await h.clickButton('Add Row');
    await h.settle(() => Boolean(getPendingRegion(h)), 'customers Add Row staged');

    const tabOrders = findTabBtn(h, 'orders');
    assert.ok(tabOrders, 'Expected orders tab button');
    await h.fireEvent(tabOrders, { type: 'click' });
    await h.settle(() => getAutoRefreshSelect(h).props.value === '2', 'orders retains 2s Auto-Refresh');

    const tabCustomers = findTabBtn(h, 'customers');
    assert.ok(tabCustomers, 'Expected customers tab button');
    await h.fireEvent(tabCustomers, { type: 'click' });
    await h.settle(() => Boolean(getPendingRegion(h)), 'customers Pending changes restored on tab switch');
    assert.equal(getAutoRefreshSelect(h).props.value ?? '0', '0');

    // In-flight race: on clean orders with 2s auto-refresh, pause browseTable mid-flight,
    // click + Add Row BEFORE browseTable resolves, then resolve browseTable!
    await h.fireEvent(findTabBtn(h, 'orders')!, { type: 'click' });
    await h.settle(() => getAutoRefreshSelect(h).props.value === '2', 'switched back to orders');

    const baseBrowseCount = browseCalls;
    holdBrowse = true;
    // Wait for the 2s interval to kick off the held browseTable call
    await h.settle(() => browseCalls > baseBrowseCount && resolveHeldBrowse !== null, 'in-flight auto-refresh started', 5000);

    // While background browseTable is still in-flight, user stages + Add Row
    await h.clickButton('Add Row');
    await h.settle(() => h.getGridProps().insertedRows.length === 1 && Boolean(getPendingRegion(h)), 'Add Row staged mid-flight');

    // Now let the in-flight background browseTable resolve
    resolveHeldBrowse!();
    await h.settle(() => !h.getGridProps().loading, 'in-flight reload settled');

    // Must NOT discard the staged insert!
    assert.ok(getPendingRegion(h), 'Pending changes bar must survive in-flight background refresh resolution');
    assert.equal(h.getGridProps().insertedRows.length, 1);

    // Discard on orders restores clean background auto-refresh; Commit on customers persists row cleanly
    await h.clickButton('Discard', true);
    await h.settle(() => !getPendingRegion(h), 'orders Discard clears pending changes');
    const afterDiscardBrowseCount = browseCalls;
    await h.settle(() => browseCalls > afterDiscardBrowseCount, 'clean orders resumes background auto-refresh after Discard', 5000);

    await h.fireEvent(findTabBtn(h, 'customers')!, { type: 'click' });
    await h.settle(() => Boolean(getPendingRegion(h)), 'back on customers');
    const beforeTotal = h.getGridProps().rows.length;
    const customersGrid = h.find((n) => n.kind === 'DataGrid')!;
    await h.fireEvent(customersGrid, {
      type: 'widget',
      widgetEvent: 'cellEdit',
      detail: { rowIndex: beforeTotal, colName: 'name', value: 'Committed User', isNull: false },
    });
    await h.fireEvent(customersGrid, {
      type: 'widget',
      widgetEvent: 'cellEdit',
      detail: { rowIndex: beforeTotal, colName: 'email', value: 'committed@example.com', isNull: false },
    });
    await h.fireEvent(customersGrid, {
      type: 'widget',
      widgetEvent: 'cellEdit',
      detail: { rowIndex: beforeTotal, colName: 'tier', value: 'pro', isNull: false },
    });
    await h.fireEvent(customersGrid, {
      type: 'widget',
      widgetEvent: 'cellEdit',
      detail: { rowIndex: beforeTotal, colName: 'created_at', value: '2026-11-29 12:00:00', isNull: false },
    });
    await h.clickButton('Commit', true);
    await h.settle(
      () => !getPendingRegion(h) && h.getGridProps().rows.length === beforeTotal + 1,
      'Commit inserts row into SQLite and clears pending bar',
    );
  } finally {
    SqliteDriver.prototype.browseTable = origBrowse;
    await h.dispose();
  }
});

// Reuse the semantic v2 harness to exercise audit fixes through the registered UI.
test('Stub audit: invalid replacement import clears previously parsed data and cannot report success', async () => {
  const h = await mountWorkbenchHarness();
  try {
    await h.clickButton('Launch Sample SQLite');
    await openSampleTable(h, 'customers');
    const files = [
      { name: 'valid.csv', data: new TextEncoder().encode('name,email,tier\nImport User,import@example.com,pro') },
      { name: 'invalid.json', data: new TextEncoder().encode('{broken') },
    ];
    h.context.ui.openFile = async () => ({ cancelled: false, ...files.shift()! }) as never;
    await h.clickButton('Import', true);
    await h.settle(() => Boolean(h.find((n) => n.kind === 'Button' && h.text(n).includes('Choose File'))), 'Import drawer');
    await h.clickButton('Choose File');
    await h.settle(() => h.text(h.tree).includes('1 rows parsed'), 'CSV parsed');
    await h.clickButton('Choose File');
    await h.settle(
      () =>
        Boolean(
          h.find(
            (n) =>
              n.kind === 'Stack' &&
              ['danger', 'danger-soft'].includes(String((n.props.layout as { surface?: string } | undefined)?.surface ?? '')),
          ),
        ),
      'Invalid JSON error',
    );
    assert.equal(h.text(h.tree).includes('rows parsed'), false);
    const importButton = h.find((n) => n.kind === 'Button' && h.text(n).trim() === 'Import SQL');
    assert.ok(importButton);
    assert.equal(importButton.props.disabled, true);
  } finally {
    await h.dispose();
  }
});

test('Stub audit: failed object compilation retains the editable source and error', async () => {
  const h = await mountWorkbenchHarness();
  try {
    await h.clickButton('Launch Sample SQLite');
    await h.settle(() => Boolean(h.find((n) => n.kind === 'CodeEditor')), 'SQL editor');
    const editor = () => h.find((n) => n.kind === 'CodeEditor')!;
    await h.fireEvent(editor(), { type: 'widget', widgetEvent: 'change', detail: { value: 'CREATE VIEW audit_view AS SELECT 1 AS id' } });
    await h.clickButton('Run', true);
    await h.settle(() => Boolean(h.find((n) => n.kind === 'Button' && h.text(n).includes('Views'))), 'Views metadata');
    await h.clickButton('Views');
    await h.settle(() => Boolean(h.find((n) => n.kind === 'Button' && h.text(n).trim() === 'audit_view')), 'Created view');
    // Open anchored actions menu next to audit_view
    const viewRow = h.find(
      (n) =>
        n.kind === 'Stack' &&
        (n.children ?? []).some((c) => c.kind === 'Button' && h.text(c).trim() === 'audit_view'),
    );
    assert.ok(viewRow, 'Expected audit_view row');
    const actionsBtn = (viewRow.children ?? []).find(
      (c): c is ElementNode => c.kind === 'Button' && c.props.title === 'Actions',
    );
    assert.ok(actionsBtn, 'Expected Actions button on audit_view row');
    await h.fireEvent(actionsBtn, { type: 'click' });
    await h.settle(() => Boolean(h.find((n) => n.kind === 'Button' && h.text(n).trim() === 'View DDL')), 'View DDL menu item');
    await h.clickButton('View DDL', true);
    await h.settle(() => Boolean(h.find((n) => n.kind === 'Button' && h.text(n).trim() === 'Edit Source')), 'Definition tab');
    await h.clickButton('Edit Source', true);
    await h.fireEvent(editor(), { type: 'widget', widgetEvent: 'change', detail: { value: 'THIS IS INVALID SQL' } });
    await h.clickButton('Save & Compile', true);
    await h.settle(() => h.text(h.tree).includes('syntax error'), 'Compile error');
    assert.ok(h.find((n) => n.kind === 'Button' && h.text(n).trim() === 'Save & Compile'), 'Editor remains open after failure');
    const props = editor().props as { value?: string; readOnly?: boolean };
    assert.equal(props.value, 'THIS IS INVALID SQL');
    assert.equal(props.readOnly, false);
  } finally {
    await h.dispose();
  }
});
