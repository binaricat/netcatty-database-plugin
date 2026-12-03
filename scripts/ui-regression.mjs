// Real Netcatty main host remote-DOM validator + real plugin-owned SQLite (sql.js) regression test.
// Exercises the v0.3.0 DatabaseWorkbench through the host's actual `validatePluginRemoteTree` and
// `validatePluginMutationBatch` policies (plus 128 KiB JSON frame cap) using injected storage/view transports.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = process.cwd();
const hostRoot = process.env.NETCATTY_HOST_ROOT;
if (!hostRoot || !path.isAbsolute(hostRoot)) {
  throw new Error('Set NETCATTY_HOST_ROOT to the current Netcatty main checkout.');
}

const host = createRequire(path.join(hostRoot, 'package.json'));
const plugin = createRequire(path.join(root, 'package.json'));
const { JSDOM } = host('jsdom');
const { build } = host('esbuild');
const { validatePluginRemoteTree, validatePluginMutationBatch } = host('./domain/pluginRemoteTreePolicy.cjs');

const evidence = path.resolve(process.env.NETCATTY_REACT_EVIDENCE || 'dist/react-main');
await mkdir(evidence, { recursive: true });

const dom = new JSDOM('<!doctype html><body></body>', {
  url: 'https://synthetic.invalid',
  pretendToBeVisual: true,
});
for (const key of [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'Element',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLFormElement',
  'Node',
  'MutationObserver',
  'Event',
  'MouseEvent',
  'WheelEvent',
  'KeyboardEvent',
  'CustomEvent',
  'FocusEvent',
  'CompositionEvent',
]) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: key === 'window' ? dom.window : dom.window[key],
  });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { act } = plugin('react');
const bundle = path.join(evidence, 'plugin.cjs');
await build({
  entryPoints: ['src/index.tsx'],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  loader: { '.css': 'text' },
  plugins: [
    {
      name: 'shared-react',
      setup(b) {
        b.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
          path: plugin.resolve(args.path),
          external: true,
        }));
      },
    },
  ],
});

const VIEW = 'com.binaricat.netcatty-database.workbench';
const instanceId = 'main-regression';
const receivers = new Map();
const storage = new Map();
const secrets = new Map();
const disposables = [];
const environmentListeners = new Set();
const registeredTools = [];

let tree = { children: [] };
let maxNodes = 0;
let maxBatchBytes = 0;
let batches = 0;
const errors = [];

const nodes = (rootNode = tree) => {
  const all = [];
  function visit(node) {
    all.push(node);
    node.children?.forEach(visit);
  }
  rootNode.children.forEach(visit);
  return all;
};
const text = (node) => (node.type === 3 ? node.data : (node.children ?? []).map(text).join(''));
const find = (fn) => nodes().find(fn);
const findAll = (fn) => nodes().filter(fn);
const buttonContaining = (substr) => find((n) => n.element === 'button' && text(n).includes(substr));
const buttonExact = (label) => find((n) => n.element === 'button' && text(n).trim() === label);
const receive = (message) => {
  const payload = { instanceId, ...message };
  for (const listener of [...(receivers.get(VIEW) ?? [])]) {
    listener(payload);
  }
};

const context = {
  ui: {
    quickPick: async () => undefined,
    openFile: async () => ({ cancelled: true }),
    saveFile: async () => ({ cancelled: true }),
  },
  clipboard: {
    writeText: async () => true,
  },
  secrets: {
    get: async (k) => secrets.get(k),
    set: async (k, v) => {
      secrets.set(k, v);
    },
    delete: async (k) => {
      secrets.delete(k);
    },
  },
  enabledFeatures: new Set([
    'views.host-drawn',
    'views.vault-pages',
    'metadata.brand-icon',
    'ai.model-invocation',
    'ai.agent-sessions',
    'ai.sidebar-tools',
    'vault.host-actions',
    'host.interactions',
    'network.byte-streams',
    'network.host-byte-streams',
  ]),
  environment: {
    locale: 'en',
    theme: 'dark',
    onDidChange(fn) {
      environmentListeners.add(fn);
      return {
        dispose() {
          environmentListeners.delete(fn);
        },
      };
    },
  },
  subscriptions: {
    add(d) {
      disposables.push(d);
    },
  },
  storage: {
    keys: async () => [...storage.keys()],
    get: async (key) => structuredClone(storage.get(key)),
    set: async (key, value) => {
      storage.set(key, structuredClone(value));
    },
    delete: async (key) => {
      storage.delete(key);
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
    openChat: async () => {
      throw new Error('No live model configured in this fixture');
    },
    registerTools: async (tools) => {
      registeredTools.push(...tools);
      return { dispose() {} };
    },
    setContext: async () => {},
    clearContext: async () => {},
    openSidebar: async () => {},
    closeSidebar: async () => {},
  },
  views: {
    onDidReceiveMessage(id, listener) {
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
    postMessage(id, message) {
      if (message.kind !== 'host-ui.update') return;
      try {
        assert.equal(id, VIEW);
        const batchBytes = Buffer.byteLength(JSON.stringify(message), 'utf8');
        maxBatchBytes = Math.max(maxBatchBytes, batchBytes);
        assert.ok(batchBytes <= 131072, `host-ui.update batch exceeded 128 KiB: ${batchBytes}`);
        validatePluginMutationBatch(message.mutations);
        batches++;
        for (const m of message.mutations) {
          const n = m[1] === '~' ? tree : nodes().find((node) => node.id === m[1]);
          assert.ok(n, 'mutation target exists: ' + JSON.stringify(m));
          if (m[0] === 0) n.children.splice(m[3], 0, structuredClone(m[2]));
          else if (m[0] === 1) n.children.splice(m[2], 1);
          else if (m[0] === 2) n.data = m[2];
          else if (m[3] === null) delete n.attributes[m[2]];
          else n.attributes[m[2]] = m[3];
        }
        validatePluginRemoteTree(tree);
        maxNodes = Math.max(maxNodes, nodes().length);
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    },
  },
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 35));
async function settle(predicate = () => true) {
  for (let i = 0; i < 120; i++) {
    await act(async () => {
      await tick();
    });
    if (predicate()) return;
  }
  throw new Error('UI did not settle: ' + text(tree).slice(0, 600));
}
async function fireEvent(node, props) {
  assert.ok(node, 'Missing target node for event ' + JSON.stringify(props));
  await act(async () => {
    receive({ kind: 'host-ui.event', event: { nodeId: node.id, ...props } });
    await tick();
  });
}
async function clickButton(label, exact = false) {
  const n = exact ? buttonExact(label) : buttonContaining(label);
  assert.ok(n, 'Missing button: ' + label);
  assert.ok(!Object.hasOwn(n.attributes ?? {}, 'disabled'), 'Disabled button: ' + label);
  await fireEvent(n, { type: 'click' });
}

const snapshotNames = new Set();
async function snapshot(name) {
  snapshotNames.add(name);
  await writeFile(path.join(evidence, name + '.json'), JSON.stringify(tree, null, 2));
}

try {
  // 1. Activate & mount Welcome View; confirm all images use asset: URLs and zero inline <svg>/<canvas>
  await act(async () => {
    await plugin(bundle).default.activate(context);
    receive({ kind: 'host-ui.open', stateScope: VIEW });
    await tick();
  });
  await settle(() => Boolean(buttonContaining('Launch Sample SQLite')));
  assert.ok(
    (receivers.get(VIEW)?.size ?? 0) >= 2,
    'Expected at least two onDidReceiveMessage listeners for the workbench view',
  );
  assert.ok(buttonContaining('New Connection'));
  assert.ok(buttonContaining('Open Local SQLite File'));
  assert.ok(buttonContaining('Open Synthetic Graph'));
  assert.equal(registeredTools.length, 7, 'All 7 Catty Database Agent tools must register');
  assert.ok(
    findAll((n) => n.element === 'img').every((n) => String(n.attributes?.src ?? '').startsWith('asset:')),
    'All images must use asset: URIs',
  );
  assert.equal(findAll((n) => n.element === 'svg' || n.element === 'canvas').length, 0);
  await snapshot('01-welcome');

  // 2. Open New Connection drawer -> verify bounded 24-tile pagination & <= 128 KiB mutation payload
  const isEngineTile = (n) =>
    n.element === 'button' && String(n.attributes?.class ?? '').split(/\s+/).includes('ndb-engine-tile');
  await clickButton('New Connection');
  await settle(() => findAll(isEngineTile).length === 24);
  assert.ok(text(tree).includes('PostgreSQL'));
  assert.ok(text(tree).includes('OceanBase'));
  assert.ok(text(tree).includes('1–24 / 76'));
  await snapshot('02-connection-picker');

  // Switch engines (SQLite -> Back -> PostgreSQL) -> verify no duplicate Color Tag or Read-Only Mode nodes (#10)
  const hasClass = (n, cls) => String(n.attributes?.class ?? '').split(/\s+/).includes(cls);
  const isColorSwatches = (n) => hasClass(n, 'ndb-color-swatches');
  const isReadOnlyBox = (n) => hasClass(n, 'ndb-section-box') && text(n).includes('Read-Only Mode');
  const sqliteTile = find((n) => isEngineTile(n) && text(n).includes('SQLite'));
  assert.ok(sqliteTile, 'Expected SQLite engine tile');
  await fireEvent(sqliteTile, { type: 'click' });
  await settle(
    () =>
      Boolean(find((n) => hasClass(n, 'ndb-form-body'))) &&
      text(tree).includes('Color Tag') &&
      findAll(isColorSwatches).length > 0 &&
      findAll(isReadOnlyBox).length > 0,
  );
  const backBtn = find((n) => n.element === 'button' && String(n.attributes?.['aria-label'] ?? '').includes('Back'));
  assert.ok(backBtn, 'Expected drawer back button');
  await fireEvent(backBtn, { type: 'click' });
  await settle(() => findAll(isEngineTile).length === 24);
  const pgTile = find((n) => isEngineTile(n) && text(n).includes('PostgreSQL'));
  assert.ok(pgTile, 'Expected PostgreSQL engine tile');
  await fireEvent(pgTile, { type: 'click' });
  await settle(
    () =>
      Boolean(find((n) => hasClass(n, 'ndb-form-body'))) &&
      Boolean(find((n) => hasClass(n, 'ndb-selected-engine-info') && text(n).includes('PostgreSQL'))),
  );
  assert.equal(findAll(isColorSwatches).length, 1, 'Expected exactly one .ndb-color-swatches after engine switch');
  assert.equal(findAll(isReadOnlyBox).length, 1, 'Expected exactly one Read-Only Mode section after engine switch');

  // Close drawer
  const closeDrawerBtn = find((n) => n.element === 'button' && String(n.attributes?.['aria-label'] ?? '').includes('Close'));
  assert.ok(closeDrawerBtn, 'Expected drawer close button');
  await fireEvent(closeDrawerBtn, { type: 'click' });
  await settle(() => findAll(isEngineTile).length === 0);

  // 2b. Open Synthetic Graph fixture -> verify GraphResultCanvas, real Remote DOM pointer drag + edge follow + wheel zoom
  const parseTranslate = (styleText) => {
    const m = String(styleText ?? '').match(/translate\(\s*([+-]?\d+(?:\.\d+)?)px\s*,\s*([+-]?\d+(?:\.\d+)?)px\s*\)/);
    return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
  };
  await clickButton('Open Synthetic Graph');
  await settle(
    () =>
      Boolean(find((n) => n.attributes?.['aria-label'] === 'Graph result canvas')) &&
      Boolean(find((n) => n.element === 'button' && String(n.attributes?.['aria-label'] ?? '').startsWith('Alice Chen'))),
  );
  assert.ok(text(tree).includes('Synthetic Fixture'), 'Synthetic fixture badge must be visible');
  assert.equal(findAll((n) => n.element === 'svg' || n.element === 'canvas').length, 0);
  assert.equal(findAll((n) => n.attributes?.['data-plugin-widget'] === 'er-canvas').length, 0);

  const sampleGraphNodes = () => {
    const map = new Map();
    for (const n of findAll((el) => el.element === 'button' && hasClass(el, 'ndb-graph-node'))) {
      const label = String(n.attributes?.['aria-label'] ?? '');
      const pos = parseTranslate(n.attributes?.style);
      if (label && pos) map.set(label, pos);
    }
    return map;
  };
  const maxGraphDelta = (beforeMap, afterMap) => {
    let maxDelta = 0;
    for (const [label, beforePos] of beforeMap.entries()) {
      const afterPos = afterMap.get(label);
      if (!afterPos) continue;
      const d = Math.hypot(afterPos.x - beforePos.x, afterPos.y - beforePos.y);
      if (d > maxDelta) maxDelta = d;
    }
    return maxDelta;
  };
  const waitSimMs = async (ms) => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
    assert.deepEqual(errors, []);
  };

  const stageNode = find((n) => n.attributes?.['aria-label'] === 'Graph result canvas');
  const aliceBeforeNode = find((n) => n.element === 'button' && String(n.attributes?.['aria-label'] ?? '').startsWith('Alice Chen'));
  const bobBeforeNode = find((n) => n.element === 'button' && String(n.attributes?.['aria-label'] ?? '').startsWith('Bob Patel'));
  const nodesBefore = sampleGraphNodes();
  const aliceBeforePos = parseTranslate(aliceBeforeNode?.attributes?.style);
  const bobBeforePos = parseTranslate(bobBeforeNode?.attributes?.style);
  const edgesBefore = findAll((n) => hasClass(n, 'ndb-graph-edge-line')).map((n) => String(n.attributes?.style ?? ''));
  assert.ok(aliceBeforePos && bobBeforePos, 'Expected valid initial node transform coordinates');
  assert.ok(nodesBefore.size >= 6, `Expected >=6 fixture graph nodes, got ${nodesBefore.size}`);
  assert.ok(edgesBefore.length >= 6, 'Expected fixture graph edge lines');

  await fireEvent(aliceBeforeNode, { type: 'pointerdown', pointerId: 7, pointerType: 'mouse', button: 0, buttons: 1, x: 400, y: 240 });
  await fireEvent(aliceBeforeNode, { type: 'pointermove', pointerId: 7, pointerType: 'mouse', button: -1, buttons: 1, x: 520, y: 310 });

  // Allow multiple animation frames; a synchronous pointer handler is no longer required.
  await waitSimMs(66);

  // While Alice is pinned to the pointer, Alice tracks (+120, +70) and connected neighbor Bob already begins elastic follow
  const aliceMidNode = find((n) => n.element === 'button' && String(n.attributes?.['aria-label'] ?? '').startsWith('Alice Chen'));
  const bobMidNode = find((n) => n.element === 'button' && String(n.attributes?.['aria-label'] ?? '').startsWith('Bob Patel'));
  const aliceMidPos = parseTranslate(aliceMidNode?.attributes?.style);
  const bobMidPos = parseTranslate(bobMidNode?.attributes?.style);
  assert.ok(aliceMidPos && bobMidPos, 'Expected valid mid-drag node transform coordinates');
  assert.ok(Math.abs((aliceMidPos.x - aliceBeforePos.x) - 120) < 2, `Expected pinned Alice X to shift +120, got ${aliceMidPos.x - aliceBeforePos.x}`);
  assert.ok(Math.abs((aliceMidPos.y - aliceBeforePos.y) - 70) < 2, `Expected pinned Alice Y to shift +70, got ${aliceMidPos.y - aliceBeforePos.y}`);
  const bobMidDelta = Math.hypot(bobMidPos.x - bobBeforePos.x, bobMidPos.y - bobBeforePos.y);
  assert.ok(bobMidDelta > 0.5, `Expected connected neighbor Bob to move on pointermove, got delta=${bobMidDelta}`);
  assert.ok(bobMidDelta < 100, `Expected connected neighbor Bob to follow elastically rather than teleport, got delta=${bobMidDelta}`);

  // Validate that pointerup flushes the final position even if the last move
  // has not reached an animation frame. The new coordinates must be visible
  // in the first host mutation; a settle frame may already move the node slightly.
  await act(() => {
    for (let i = 1; i <= 20; i++) {
      receive({ kind: 'host-ui.event', event: {
        nodeId: aliceBeforeNode.id, type: 'pointermove', pointerId: 7,
        pointerType: 'mouse', button: -1, buttons: 1, x: 520 + i, y: 310 + i,
      } });
    }
    receive({ kind: 'host-ui.event', event: {
      nodeId: aliceBeforeNode.id, type: 'pointerup', pointerId: 7,
      pointerType: 'mouse', button: 0, buttons: 0, x: 550, y: 335,
    } });
  });
  const aliceRelease = parseTranslate(find((n) => n.id === aliceBeforeNode.id)?.attributes?.style);
  assert.ok(aliceRelease, 'Expected valid coords immediately upon release');
  assert.ok(Math.abs(aliceRelease.x - aliceBeforePos.x - 150) < 8, `release X=${aliceRelease.x}, start=${aliceBeforePos.x}, drag mid=${aliceMidPos.x}`);
  assert.ok(Math.abs(aliceRelease.y - aliceBeforePos.y - 95) < 8, `release Y=${aliceRelease.y}, start=${aliceBeforePos.y}, drag mid=${aliceMidPos.y}`);

  // Sample across two consecutive post-release windows so freezing immediately or after a couple rAF callbacks fails
  const nodesPostRelease0 = sampleGraphNodes();
  await waitSimMs(200);
  const nodesPostRelease1 = sampleGraphNodes();
  const postReleaseDelta1 = maxGraphDelta(nodesPostRelease0, nodesPostRelease1);
  assert.ok(
    postReleaseDelta1 > 2,
    `Expected post-release settle motion in first window after pointerup, got maxDelta=${postReleaseDelta1}`,
  );
  await waitSimMs(200);
  const nodesPostRelease2 = sampleGraphNodes();
  const postReleaseDelta2 = maxGraphDelta(nodesPostRelease1, nodesPostRelease2);
  assert.ok(
    postReleaseDelta2 > 2,
    `Expected post-release settle motion to continue past initial frames, got maxDelta=${postReleaseDelta2}`,
  );

  // Wait for damped settle to reach stable rest and verify later samples do not run away
  let prevSample = nodesPostRelease2;
  let nodesSettled = null;
  for (let i = 0; i < 40; i++) {
    await waitSimMs(100);
    const nextSample = sampleGraphNodes();
    if (maxGraphDelta(prevSample, nextSample) < 0.25) {
      nodesSettled = nextSample;
      break;
    }
    prevSample = nextSample;
  }
  assert.ok(nodesSettled, 'Expected post-release graph simulation to damp and stabilize to rest');
  await waitSimMs(120);
  const nodesPostRestConfirm = sampleGraphNodes();
  const postRestDrift = maxGraphDelta(nodesSettled, nodesPostRestConfirm);
  assert.ok(postRestDrift < 0.25, `Expected settled graph positions to remain at rest, got drift=${postRestDrift}`);
  const totalMaxDisplacement = maxGraphDelta(nodesBefore, nodesPostRestConfirm);
  assert.ok(
    totalMaxDisplacement < 300,
    `Expected settled graph not to run away from initial layout, got maxDisplacement=${totalMaxDisplacement}`,
  );

  const aliceAfterNode = find((n) => n.element === 'button' && String(n.attributes?.['aria-label'] ?? '').startsWith('Alice Chen'));
  const bobAfterNode = find((n) => n.element === 'button' && String(n.attributes?.['aria-label'] ?? '').startsWith('Bob Patel'));
  const aliceAfterPos = parseTranslate(aliceAfterNode?.attributes?.style);
  const bobAfterPos = parseTranslate(bobAfterNode?.attributes?.style);
  const edgesAfter = findAll((n) => hasClass(n, 'ndb-graph-edge-line')).map((n) => String(n.attributes?.style ?? ''));
  assert.ok(aliceAfterPos && bobAfterPos);
  const aliceAfterDelta = Math.hypot(aliceAfterPos.x - aliceBeforePos.x, aliceAfterPos.y - aliceBeforePos.y);
  const bobAfterDelta = Math.hypot(bobAfterPos.x - bobBeforePos.x, bobAfterPos.y - bobBeforePos.y);
  assert.ok(aliceAfterDelta > 40, `Expected Alice to remain displaced after drag release, got delta=${aliceAfterDelta}`);
  assert.ok(bobAfterDelta > 1, `Expected connected neighbor Bob to follow after drag, got delta=${bobAfterDelta}`);
  const changedEdges = edgesAfter.filter((s, i) => s !== edgesBefore[i]).length;
  assert.ok(changedEdges >= 3, `Expected incident edges to follow dragged node, changed=${changedEdges}`);

  const zoomBeforeText = text(find((n) => hasClass(n, 'ndb-graph-zoom-readout')));
  await fireEvent(stageNode, { type: 'wheel', deltaX: 0, deltaY: -120, deltaMode: 0, x: 400, y: 250 });
  const zoomAfterText = text(find((n) => hasClass(n, 'ndb-graph-zoom-readout')));
  assert.notEqual(zoomAfterText, zoomBeforeText, `Expected wheel zoom to change zoom readout (${zoomBeforeText} -> ${zoomAfterText})`);
  await snapshot('02b-synthetic-graph');

  const closeGraphTabBtn = find((n) => n.element === 'button' && String(n.attributes?.['aria-label'] ?? '').includes('Close') && hasClass(n, 'ndb-tab-close'));
  assert.ok(closeGraphTabBtn, 'Expected synthetic graph tab close button');
  await fireEvent(closeGraphTabBtn, { type: 'click' });
  await settle(() => Boolean(buttonContaining('Launch Sample SQLite')));

  // 3. Launch live Sample SQLite (sql.js) -> verify schema explorer + SQL Query tab + live execution
  await clickButton('Launch Sample SQLite');
  await settle(() => text(tree).includes('customers') && text(tree).includes('orders') && text(tree).includes('products'));
  const editorNode = find((n) => n.attributes?.['data-plugin-widget'] === 'code-editor');
  assert.ok(editorNode, 'Monaco code-editor widget mounted');
  await snapshot('03-sqlite-connected');

  // Enter a real analytical SQL query via PluginCodeEditor widget event & execute on live SQLite
  await fireEvent(editorNode, {
    type: 'widget',
    widgetEvent: 'change',
    detail: {
      value: 'SELECT c.tier, COUNT(*) AS cnt, SUM(o.total_amount) AS revenue FROM orders o JOIN customers c ON o.customer_id = c.id GROUP BY c.tier ORDER BY revenue DESC',
    },
  });
  await clickButton('Run');
  await settle(() => Boolean(find((n) => n.attributes?.['data-plugin-widget'] === 'data-grid')));
  await snapshot('04-sql-result-grid');

  // 4. Switch to inline SQL Chart subtab -> verify host bi-chart widget + bar-chart-2 icon + Pin CTA
  await clickButton('Chart', true);
  await settle(() => Boolean(find((n) => n.attributes?.['data-plugin-widget'] === 'bi-chart')));
  assert.ok(buttonContaining('Pin to BI Dashboard'), 'SQL Chart subtab must expose Pin to BI Dashboard');
  assert.equal(findAll((n) => n.element === 'svg' || n.element === 'canvas').length, 0);
  await snapshot('05-sql-chart');

  // 5. Pin to BI Dashboard -> verify BI Dashboard opens with pinned live chart card and Ask Catty Agent
  await clickButton('Pin to BI Dashboard');
  await settle(() => text(tree).includes('BI Dashboard') && Boolean(buttonContaining('Ask Catty Agent')));
  assert.ok(find((n) => n.attributes?.['data-plugin-widget'] === 'bi-chart'));
  assert.ok(find((n) => n.attributes?.['data-plugin-widget'] === 'data-grid'));
  assert.equal(findAll((n) => String(n.attributes?.class ?? '').includes('ndb-bi-ask-bar')).length, 0);
  await snapshot('06-bi-dashboard');

  // 6. Switch live locale to zh-CN -> verify bilingual UI update
  await act(async () => {
    context.environment.locale = 'zh-CN';
    environmentListeners.forEach((fn) => fn(context.environment));
    await tick();
  });
  await settle(() => text(tree).includes('BI 看板') && text(tree).includes('工具'));
  await snapshot('07-zh-cn');

  // 7. Open Sample SQLite `customers` table -> sort email ASC then DESC (Issue #6 double-click header reorder repro)
  await clickButton('customers');
  await settle(() => Boolean(find((n) => n.attributes?.['data-plugin-widget'] === 'data-grid' && String(n.attributes?.['data-plugin-widget-props'] ?? '').includes('Ada Lovelace'))));
  const tableGridNode = find((n) => n.attributes?.['data-plugin-widget'] === 'data-grid');
  assert.ok(tableGridNode, 'customers table data-grid must mount');
  await fireEvent(tableGridNode, {
    type: 'widget',
    widgetEvent: 'sortChange',
    detail: { column: 'email', direction: 'asc' },
  });
  await settle(() => String(find((n) => n.attributes?.['data-plugin-widget'] === 'data-grid')?.attributes?.['data-plugin-widget-props'] ?? '').includes('"direction":"asc"'));
  await fireEvent(tableGridNode, {
    type: 'widget',
    widgetEvent: 'sortChange',
    detail: { column: 'email', direction: 'desc' },
  });
  await settle(() => String(find((n) => n.attributes?.['data-plugin-widget'] === 'data-grid')?.attributes?.['data-plugin-widget-props'] ?? '').includes('"direction":"desc"'));
  await snapshot('08-customers-sort-desc');

  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        scope: 'Real v0.3.0 DatabaseWorkbench + sql.js SQLite + Netcatty main remote-DOM & mutation validators',
        maxNodes,
        maxBatchBytes,
        batches,
        registeredTools: registeredTools.length,
        snapshots: snapshotNames.size,
      },
      null,
      2,
    ),
  );
} finally {
  await act(async () => {
    receive({ kind: 'host-ui.close' });
    disposables.forEach((d) => d.dispose());
    await tick();
  });
  dom.window.close();
}
