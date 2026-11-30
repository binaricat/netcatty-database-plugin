/**
 * Reproduction & regression suite for Netcatty Database Issue #7:
 * Pending changes bar ("+ Add Row", inline cell edits, row deletes) and staged
 * rows must not vanish after waiting past the auto-refresh / toast windows,
 * across background auto-refresh ticks, in-flight query races, parent
 * environment re-renders, or switching between table tabs.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostDrawnViewMessage } from '@netcatty/plugin-contract';
import type { PluginContext } from '@netcatty/plugin-sdk';

interface RemoteNode {
  id: string;
  type: number;
  element?: string;
  data?: string;
  attributes?: Record<string, string>;
  children?: RemoteNode[];
}

interface WorkbenchHarness {
  context: PluginContext;
  tree: { children: RemoteNode[] };
  nodes: () => RemoteNode[];
  text: (node?: RemoteNode | { children: RemoteNode[] }) => string;
  find: (pred: (n: RemoteNode) => boolean) => RemoteNode | undefined;
  findAll: (pred: (n: RemoteNode) => boolean) => RemoteNode[];
  settle: (pred: () => boolean, label?: string, maxMs?: number) => Promise<void>;
  fireEvent: (node: RemoteNode, props: Record<string, unknown>) => Promise<void>;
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

async function ensurePolyfillWindow() {
  if ((globalThis as { __issue7PolyfillReady?: boolean }).__issue7PolyfillReady) return;
  const { Window } = await import('@remote-dom/polyfill');
  const win = new Window();
  const makeStyle = (el: { setAttribute?: (k: string, v: string) => void; getAttribute?: (k: string) => string | null }) =>
    new Proxy({} as Record<string, unknown>, {
      get(target, prop) {
        if (prop === 'setProperty') {
          return (k: string, v: string) => {
            target[k] = v;
          };
        }
        if (prop === 'removeProperty') {
          return (k: string) => {
            const prev = target[k];
            delete target[k];
            return prev ?? '';
          };
        }
        if (prop === 'getPropertyValue') {
          return (k: string) => String(target[k] ?? '');
        }
        if (prop === 'cssText') return String(el.getAttribute?.('style') ?? '');
        return target[prop as string] ?? '';
      },
      set(target, prop, value) {
        target[prop as string] = value;
        if (prop === 'cssText') {
          el.setAttribute?.('style', String(value ?? ''));
        }
        return true;
      },
      has(target, prop) {
        return prop in target || typeof prop === 'string';
      },
    });
  const controlValues = new WeakMap<object, string>();
  const controlChecked = new WeakMap<object, boolean>();
  const optionSelected = new WeakMap<object, boolean>();

  class PolyHTMLIFrameElement extends win.HTMLElement {}
  class PolyHTMLFormElement extends win.HTMLElement {}
  class PolyHTMLInputElement extends win.HTMLElement {
    get type() {
      return this.getAttribute('type') ?? 'text';
    }
    set type(v: string) {
      this.setAttribute('type', String(v ?? 'text'));
    }
    get defaultValue() {
      return this.getAttribute('value') ?? '';
    }
    set defaultValue(v: string) {
      this.setAttribute('value', String(v ?? ''));
    }
    get value() {
      return controlValues.get(this) ?? this.getAttribute('value') ?? '';
    }
    set value(v: string) {
      controlValues.set(this, String(v ?? ''));
    }
    get defaultChecked() {
      return this.hasAttribute('checked');
    }
    set defaultChecked(v: boolean) {
      if (v) this.setAttribute('checked', '');
      else this.removeAttribute('checked');
    }
    get checked() {
      return controlChecked.get(this) ?? this.hasAttribute('checked');
    }
    set checked(v: boolean) {
      controlChecked.set(this, Boolean(v));
    }
    setSelectionRange() {}
  }
  class PolyHTMLTextAreaElement extends win.HTMLElement {
    get defaultValue() {
      return this.getAttribute('value') ?? '';
    }
    set defaultValue(v: string) {
      this.setAttribute('value', String(v ?? ''));
    }
    get value() {
      return controlValues.get(this) ?? this.getAttribute('value') ?? '';
    }
    set value(v: string) {
      controlValues.set(this, String(v ?? ''));
    }
    setSelectionRange() {}
  }
  class PolyHTMLOptionElement extends win.HTMLElement {
    get value() {
      return controlValues.get(this) ?? this.getAttribute('value') ?? this.textContent ?? '';
    }
    set value(v: string) {
      controlValues.set(this, String(v ?? ''));
      this.setAttribute('value', String(v ?? ''));
    }
    get defaultSelected() {
      return this.hasAttribute('selected');
    }
    set defaultSelected(v: boolean) {
      if (v) this.setAttribute('selected', '');
      else this.removeAttribute('selected');
    }
    get selected() {
      return optionSelected.get(this) ?? this.hasAttribute('selected');
    }
    set selected(v: boolean) {
      const next = Boolean(v);
      optionSelected.set(this, next);
      if (next && this.parentNode) {
        controlValues.delete(this.parentNode);
      }
    }
  }
  class PolyHTMLSelectElement extends win.HTMLElement {
    get multiple() {
      return this.hasAttribute('multiple');
    }
    set multiple(v: boolean) {
      if (v) this.setAttribute('multiple', '');
      else this.removeAttribute('multiple');
    }
    get options() {
      return Array.from(this.querySelectorAll('option')) as PolyHTMLOptionElement[];
    }
    get selectedIndex() {
      const opts = this.options;
      const val = this.value;
      return opts.findIndex((o) => o.value === val || o.selected);
    }
    set selectedIndex(idx: number) {
      const opt = this.options[idx];
      if (opt) this.value = opt.value;
    }
    get value() {
      const explicit = controlValues.get(this);
      if (explicit !== undefined) return explicit;
      const selectedOpt = this.options.find((o) => o.selected);
      if (selectedOpt) return selectedOpt.value;
      return this.getAttribute('value') ?? this.options[0]?.value ?? '';
    }
    set value(v: string) {
      const str = String(v ?? '');
      controlValues.set(this, str);
      for (const opt of this.options) {
        optionSelected.set(opt, opt.value === str);
      }
    }
  }

  for (const proto of [win.HTMLElement.prototype, win.Element.prototype]) {
    if (!Object.getOwnPropertyDescriptor(proto, 'style')) {
      Object.defineProperty(proto, 'style', {
        configurable: true,
        get() {
          if (!this.__styleProxy) {
            this.__styleProxy = makeStyle(this);
          }
          return this.__styleProxy;
        },
      });
    }
    if (!('focus' in proto)) {
      Object.defineProperty(proto, 'focus', { configurable: true, writable: true, value: () => {} });
    }
    if (!('blur' in proto)) {
      Object.defineProperty(proto, 'blur', { configurable: true, writable: true, value: () => {} });
    }
  }

  const origCreateElement = win.document.createElement.bind(win.document);
  win.document.createElement = function (tagName: string) {
    const el = origCreateElement(tagName);
    const lower = String(tagName).toLowerCase();
    if (lower === 'input') Object.setPrototypeOf(el, PolyHTMLInputElement.prototype);
    else if (lower === 'textarea') Object.setPrototypeOf(el, PolyHTMLTextAreaElement.prototype);
    else if (lower === 'select') Object.setPrototypeOf(el, PolyHTMLSelectElement.prototype);
    else if (lower === 'option') Object.setPrototypeOf(el, PolyHTMLOptionElement.prototype);
    else if (lower === 'iframe') Object.setPrototypeOf(el, PolyHTMLIFrameElement.prototype);
    else if (lower === 'form') Object.setPrototypeOf(el, PolyHTMLFormElement.prototype);
    else if (!(el instanceof win.HTMLElement)) Object.setPrototypeOf(el, win.HTMLElement.prototype);
    return el;
  };

  class PolyMouseEvent extends win.Event {}
  class PolyKeyboardEvent extends win.Event {
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    constructor(type: string, init: Record<string, unknown> = {}) {
      super(type, init);
      this.key = String(init.key ?? '');
      this.ctrlKey = Boolean(init.ctrlKey);
      this.metaKey = Boolean(init.metaKey);
      this.altKey = Boolean(init.altKey);
      this.shiftKey = Boolean(init.shiftKey);
    }
  }
  class PolyFocusEvent extends win.Event {}
  class PolyCompositionEvent extends win.Event {
    data: string;
    constructor(type: string, init: Record<string, unknown> = {}) {
      super(type, init);
      this.data = String(init.data ?? '');
    }
  }

  Object.assign(win, {
    HTMLIFrameElement: PolyHTMLIFrameElement,
    HTMLFormElement: PolyHTMLFormElement,
    HTMLInputElement: PolyHTMLInputElement,
    HTMLTextAreaElement: PolyHTMLTextAreaElement,
    HTMLSelectElement: PolyHTMLSelectElement,
    HTMLOptionElement: PolyHTMLOptionElement,
    MouseEvent: PolyMouseEvent,
    KeyboardEvent: PolyKeyboardEvent,
    FocusEvent: PolyFocusEvent,
    CompositionEvent: PolyCompositionEvent,
  });

  const polyfillMap: Record<string, unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    HTMLIFrameElement: PolyHTMLIFrameElement,
    HTMLFormElement: PolyHTMLFormElement,
    HTMLInputElement: PolyHTMLInputElement,
    HTMLTextAreaElement: PolyHTMLTextAreaElement,
    HTMLSelectElement: PolyHTMLSelectElement,
    HTMLOptionElement: PolyHTMLOptionElement,
    Element: win.Element,
    Node: win.Node,
    DocumentFragment: win.DocumentFragment,
    Text: win.Text,
    Comment: win.Comment,
    Event: win.Event,
    MouseEvent: PolyMouseEvent,
    KeyboardEvent: PolyKeyboardEvent,
    FocusEvent: PolyFocusEvent,
    CompositionEvent: PolyCompositionEvent,
    CustomEvent: win.CustomEvent,
    MutationObserver: win.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, val] of Object.entries(polyfillMap)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: val });
  }
  (globalThis as { __issue7PolyfillReady?: boolean }).__issue7PolyfillReady = true;
}

async function mountWorkbenchHarness(): Promise<WorkbenchHarness> {
  await ensurePolyfillWindow();

  const [{ default: React, act }, { registerHostReactView }, { DatabaseWorkbench }, { createModalBridge }] =
    await Promise.all([
      import('react'),
      import('@netcatty/plugin-sdk/host-react'),
      import('../src/ui/DatabaseWorkbench'),
      import('../src/ui/sessionManager'),
    ]);

  const VIEW = 'com.binaricat.netcatty-database.workbench';
  const instanceId = 'issue-7-test';
  const receivers = new Map<string, Set<(msg: unknown) => void>>();
  const storageMap = new Map<string, unknown>();
  const secretsMap = new Map<string, string>();
  const envListeners = new Set<(env: { locale: string; theme: 'dark' | 'light' }) => void>();
  const tree: { children: RemoteNode[] } = { children: [] };

  const nodes = (rootNode: { children?: RemoteNode[] } = tree): RemoteNode[] => {
    const all: RemoteNode[] = [];
    const visit = (node: RemoteNode) => {
      all.push(node);
      node.children?.forEach(visit);
    };
    rootNode.children?.forEach(visit);
    return all;
  };

  const applyUpdate = (msg: HostDrawnViewMessage) => {
    if (msg.kind !== 'host-ui.update') return;
    for (const rawMutation of msg.mutations) {
      const m = rawMutation as unknown as [number, string, unknown, unknown];
      const op = m[0];
      const targetId = m[1];
      const target = targetId === '~' ? tree : nodes().find((n) => n.id === targetId);
      assert.ok(target, `mutation target missing: ${JSON.stringify(m)}`);
      if (op === 0) {
        target.children ??= [];
        target.children.splice(Number(m[3]), 0, structuredClone(m[2] as RemoteNode));
      } else if (op === 1) {
        target.children?.splice(Number(m[2]), 1);
      } else if (op === 2) {
        (target as RemoteNode).data = String(m[2] ?? '');
      } else if (m[3] === null) {
        if ((target as RemoteNode).attributes) delete (target as RemoteNode).attributes![String(m[2])];
      } else {
        (target as RemoteNode).attributes ??= {};
        (target as RemoteNode).attributes![String(m[2])] = String(m[3] ?? '');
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
        applyUpdate(message as HostDrawnViewMessage);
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

  const text = (node: RemoteNode | { children: RemoteNode[] } = tree): string => {
    if ('type' in node && node.type === 3) return node.data ?? '';
    return (node.children ?? []).map((child) => text(child)).join('');
  };
  const find = (pred: (n: RemoteNode) => boolean) => nodes().find(pred);
  const findAll = (pred: (n: RemoteNode) => boolean) => nodes().filter(pred);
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

  const fireEvent = async (node: RemoteNode, props: Record<string, unknown>) => {
    await act(async () => {
      receive({ kind: 'host-ui.event', event: { nodeId: node.id, ...props } });
      await tick();
    });
  };

  const clickButton = async (label: string, exact = false) => {
    const btn = find(
      (n) =>
        n.element === 'button' &&
        (exact ? text(n).trim() === label : text(n).includes(label)),
    );
    assert.ok(btn, `Expected button "${label}"`);
    assert.ok(!Object.hasOwn(btn.attributes ?? {}, 'disabled'), `Button "${label}" must not be disabled`);
    await fireEvent(btn, { type: 'click' });
  };

  await act(async () => {
    receive({ kind: 'host-ui.open', stateScope: VIEW });
    await tick();
  });
  await settle(() => Boolean(find((n) => n.element === 'button' && text(n).includes('Launch Sample SQLite'))), 'Welcome view');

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
      const grid = find((n) => n.attributes?.['data-plugin-widget'] === 'data-grid');
      assert.ok(grid, 'Expected mounted data-grid widget');
      return JSON.parse(grid.attributes!['data-plugin-widget-props']!);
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

function findTableBtn(h: WorkbenchHarness, tableName: string): RemoteNode | undefined {
  return h.find(
    (n) =>
      n.element === 'button' &&
      (n.attributes?.class ?? '').includes('ndb-tree-table-btn') &&
      (n.attributes?.title === tableName || h.text(n).includes(tableName)),
  );
}

async function openSampleTable(h: WorkbenchHarness, tableName: string) {
  await h.settle(() => Boolean(findTableBtn(h, tableName)), `sidebar table button for "${tableName}"`, 6000);
  const tblBtn = findTableBtn(h, tableName)!;
  await h.fireEvent(tblBtn, { type: 'click' });
  await h.settle(() => {
    const grid = h.find((n) => n.attributes?.['data-plugin-widget'] === 'data-grid');
    if (!grid) return false;
    const props = JSON.parse(grid.attributes!['data-plugin-widget-props'] ?? '{}');
    return Array.isArray(props.rows) && props.rows.length > 0 && !props.loading;
  }, `${tableName} table loaded`, 6000);
}

function getAutoRefreshSelect(h: WorkbenchHarness): RemoteNode {
  const select = h.find(
    (n) =>
      n.element === 'select' &&
      (n.attributes?.['aria-label'] === 'Auto Refresh' || n.attributes?.['aria-label'] === '自动刷新'),
  );
  assert.ok(select, 'Expected Auto Refresh <select>');
  return select;
}

function getPendingRegion(h: WorkbenchHarness): RemoteNode | undefined {
  return h.find((n) => (n.attributes?.class ?? '').split(/\s+/).includes('ndb-pending-bar'));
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
    assert.equal(selectInitial.attributes?.value ?? '0', '0');

    // Explicitly enable 2s auto-refresh (reproduces the Issue #7 screen recording state)
    await h.fireEvent(selectInitial, { type: 'change', value: '2' });
    assert.equal(getAutoRefreshSelect(h).attributes?.value, '2');

    // Stage Add Row (+1 insert), inline Cell Edit (~1 cell), and Row Delete (-1 delete)
    await h.clickButton('Add Row');
    await h.settle(() => Boolean(getPendingRegion(h)), 'Pending changes bar after Add Row');

    const gridNode = h.find((n) => n.attributes?.['data-plugin-widget'] === 'data-grid')!;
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
    assert.equal(getAutoRefreshSelect(h).attributes?.value, '2');

    await openSampleTable(h, 'customers');
    // customers must NOT inherit 2s auto-refresh from orders
    assert.equal(getAutoRefreshSelect(h).attributes?.value ?? '0', '0');

    // Stage Add Row on customers and wait >2.2s, plus switch tabs back & forth -> customers edits persist
    await h.clickButton('Add Row');
    await h.settle(() => Boolean(getPendingRegion(h)), 'customers Add Row staged');

    const findTabBtn = (tableName: string) =>
      h.find((n) => (n.attributes?.class ?? '').includes('ndb-tab-btn') && h.text(n).includes(tableName));

    const tabOrders = findTabBtn('orders');
    assert.ok(tabOrders, 'Expected orders tab button');
    await h.fireEvent(tabOrders, { type: 'click' });
    await h.settle(() => getAutoRefreshSelect(h).attributes?.value === '2', 'orders retains 2s Auto-Refresh');

    const tabCustomers = findTabBtn('customers');
    assert.ok(tabCustomers, 'Expected customers tab button');
    await h.fireEvent(tabCustomers, { type: 'click' });
    await h.settle(() => Boolean(getPendingRegion(h)), 'customers Pending changes restored on tab switch');
    assert.equal(getAutoRefreshSelect(h).attributes?.value ?? '0', '0');

    // In-flight race: on clean orders with 2s auto-refresh, pause browseTable mid-flight,
    // click + Add Row BEFORE browseTable resolves, then resolve browseTable!
    await h.fireEvent(findTabBtn('orders')!, { type: 'click' });
    await h.settle(() => getAutoRefreshSelect(h).attributes?.value === '2', 'switched back to orders');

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

    await h.fireEvent(findTabBtn('customers')!, { type: 'click' });
    await h.settle(() => Boolean(getPendingRegion(h)), 'back on customers');
    const beforeTotal = h.getGridProps().rows.length;
    const customersGrid = h.find((n) => n.attributes?.['data-plugin-widget'] === 'data-grid')!;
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

// Reuse the existing remote-DOM harness to exercise audit fixes through the registered UI.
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
    await h.settle(() => Boolean(h.find((n) => n.element === 'button' && h.text(n).includes('Choose File'))), 'Import drawer');
    await h.clickButton('Choose File');
    await h.settle(() => h.text(h.tree).includes('1 rows parsed'), 'CSV parsed');
    await h.clickButton('Choose File');
    await h.settle(() => Boolean(h.find((n) => n.attributes?.role === 'alert')), 'Invalid JSON error');
    assert.equal(h.text(h.tree).includes('rows parsed'), false);
    const importButton = h.find((n) => n.element === 'button' && h.text(n).trim() === 'Import SQL');
    assert.ok(importButton);
    assert.ok(Object.hasOwn(importButton.attributes ?? {}, 'disabled'));
  } finally { await h.dispose(); }
});

test('Stub audit: failed object compilation retains the editable source and error', async () => {
  const h = await mountWorkbenchHarness();
  try {
    await h.clickButton('Launch Sample SQLite');
    await h.settle(() => Boolean(h.find((n) => n.attributes?.['data-plugin-widget'] === 'code-editor')), 'SQL editor');
    const editor = () => h.find((n) => n.attributes?.['data-plugin-widget'] === 'code-editor')!;
    await h.fireEvent(editor(), { type: 'widget', widgetEvent: 'change', detail: { value: 'CREATE VIEW audit_view AS SELECT 1 AS id' } });
    await h.clickButton('Run', true);
    await h.settle(() => Boolean(h.find((n) => n.element === 'button' && h.text(n).startsWith('Views'))), 'Views metadata');
    await h.clickButton('Views');
    await h.settle(() => Boolean(h.find((n) => n.element === 'button' && h.text(n) === 'audit_view')), 'Created view');
    const view = h.find((n) => n.element === 'button' && h.text(n) === 'audit_view')!;
    await h.fireEvent(view, { type: 'contextmenu', clientX: 10, clientY: 10 });
    await h.clickButton('View DDL', true);
    await h.settle(() => Boolean(h.find((n) => n.element === 'button' && h.text(n) === 'Edit Source')), 'Definition tab');
    await h.clickButton('Edit Source', true);
    await h.fireEvent(editor(), { type: 'widget', widgetEvent: 'change', detail: { value: 'THIS IS INVALID SQL' } });
    await h.clickButton('Save & Compile', true);
    await h.settle(() => h.text(h.tree).includes('syntax error'), 'Compile error');
    assert.ok(h.find((n) => n.element === 'button' && h.text(n) === 'Save & Compile'), 'Editor remains open after failure');
    const props = JSON.parse(editor().attributes!['data-plugin-widget-props']!);
    assert.equal(props.value, 'THIS IS INVALID SQL');
    assert.equal(props.readOnly, false);
  } finally { await h.dispose(); }
});
