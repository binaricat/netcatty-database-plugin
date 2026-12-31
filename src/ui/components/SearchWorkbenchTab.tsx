/**
 * Search, Document & Vector HTTP Specialist Workbench Tab (SDK v2 Semantic):
 * Supports Elasticsearch, Easysearch, Meilisearch, CouchDB, Qdrant, ChromaDB, Weaviate,
 * Apache Solr, Milvus REST v2, Amazon DynamoDB (AWS SigV4), and Apache HBase REST.
 * - ES/OS depth: Settings, Stats, Aliases (view/add/remove), Cluster Health & Nodes,
 *   Truncate / _delete_by_query, _profile query breakdown
 * - Meilisearch depth: dedicated Tasks, API Keys, and Index Settings sub-tabs
 * - Pure `@netcatty/plugin-sdk/semantic` primitives, zero inline HTML/SVG, zero node:* imports
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type {
  PluginDataGridColumn,
  PluginWorkbenchShortcut,
} from '@netcatty/plugin-sdk/semantic';
import React, { useMemo, useState } from 'react';
import { Icon } from '../../Icon';
import type { SearchDriver, SearchQueryResult } from '../../drivers/types';
import {
  CodeBlock,
  EmptyBox,
  SectionHeader,
  Spacer,
  StatusBanner,
  Toolbar,
} from '../semanticKit';
import type { SearchWorkbenchTabState } from '../types';

export interface SearchWorkbenchTabProps {
  tab: SearchWorkbenchTabState;
  driver: SearchDriver;
  readOnly?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdateTab: (patch: Partial<SearchWorkbenchTabState>) => void;
  onRunSearch: (opts?: { from?: number }) => Promise<void>;
  onLoadMapping: () => Promise<void>;
  onNotify: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

type ExtendedSearchDriver = SearchDriver & {
  getClusterNodes?: () => Promise<Array<Record<string, unknown>>>;
  getIndexSettings?: (index: string) => Promise<Record<string, unknown>>;
  updateIndexSettings?: (index: string, settings: Record<string, unknown>) => Promise<Record<string, unknown>>;
  updateIndexAliases?: (actions: Array<Record<string, unknown>>) => Promise<Record<string, unknown>>;
  profileSearch?: (
    index: string,
    query: string | Record<string, unknown>,
    options?: { from?: number; size?: number },
  ) => Promise<SearchQueryResult & { profile?: unknown }>;
  listMeiliTasks?: (limit?: number) => Promise<Array<Record<string, unknown>>>;
  listMeiliKeys?: (limit?: number) => Promise<Array<Record<string, unknown>>>;
  renameIndex?: (index: string, newName: string) => Promise<void>;
};

type ExtraSearchSubTab = 'settings' | 'stats' | 'aliases' | 'cluster' | 'tasks' | 'keys';
type ActiveSearchSubTab = 'documents' | 'mapping' | 'raw' | ExtraSearchSubTab;

const HTTP_METHOD_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'GET', label: 'GET' },
  { value: 'POST', label: 'POST' },
  { value: 'PUT', label: 'PUT' },
  { value: 'DELETE', label: 'DELETE' },
];

function queryPlaceholderForEngine(engine: string): string {
  switch (engine) {
    case 'solr':
      return 'Solr query (e.g. *:* or title:search) or JSON request';
    case 'milvus':
      return 'Milvus filter (e.g. id > 0) or {"vector":[0.1,0.2,...]}';
    case 'dynamodb':
      return 'DynamoDB JSON: {} (Scan), {"Key":{"id":"1"}} (GetItem), or {"KeyConditionExpression":...}';
    case 'hbase':
      return 'HBase scan JSON (e.g. {}) or row:<rowKey>';
    case 'meilisearch':
      return 'Meilisearch search text or JSON options';
    default:
      return 'JSON query DSL (e.g. {"match_all":{}}) or search text';
  }
}

export function SearchWorkbenchTab({
  tab,
  driver,
  readOnly = false,
  t,
  onUpdateTab,
  onRunSearch,
  onLoadMapping,
  onNotify,
  onShortcut,
}: SearchWorkbenchTabProps) {
  const extDriver = driver as ExtendedSearchDriver;
  const isEsLike = driver.engine === 'elasticsearch' || driver.engine === 'easysearch';
  const isMeili = driver.engine === 'meilisearch';

  const [extraSubTab, setExtraSubTab] = useState<ExtraSearchSubTab | null>(null);
  const [showInsert, setShowInsert] = useState(false);
  const [insertId, setInsertId] = useState('');
  const [insertJson, setInsertJson] = useState('{\n  "title": "Sample document"\n}');
  const [busy, setBusy] = useState(false);

  // ES/OS _profile & _delete_by_query / Truncate
  const [profileOutput, setProfileOutput] = useState<unknown | null>(null);
  const [showDeleteByQuery, setShowDeleteByQuery] = useState(false);
  const [deleteQueryJson, setDeleteQueryJson] = useState('{\n  "match_all": {}\n}');
  const [confirmDeleteByQuery, setConfirmDeleteByQuery] = useState(false);

  // Settings / Stats / Aliases / Cluster
  const [settingsJson, setSettingsJson] = useState('');
  const [statsData, setStatsData] = useState<Record<string, unknown> | null>(null);
  const [aliasesData, setAliasesData] = useState<Record<string, unknown> | null>(null);
  const [newAliasName, setNewAliasName] = useState('');
  const [clusterHealth, setClusterHealth] = useState<Record<string, unknown> | null>(null);
  const [clusterNodes, setClusterNodes] = useState<Array<Record<string, unknown>>>([]);

  // Meilisearch Tasks & Keys
  const [meiliTasks, setMeiliTasks] = useState<Array<Record<string, unknown>>>([]);
  const [meiliKeys, setMeiliKeys] = useState<Array<Record<string, unknown>>>([]);

  // Milvus rename collection
  const [milvusRenameTo, setMilvusRenameTo] = useState('');

  // REST console
  const [rawMethod, setRawMethod] = useState<'GET' | 'POST' | 'PUT' | 'DELETE'>('GET');
  const [rawPath, setRawPath] = useState(isEsLike ? '/_cluster/health' : '/');
  const [rawBody, setRawBody] = useState('');
  const [rawResult, setRawResult] = useState<{ status: number; body: string } | null>(null);

  const activeSubTab: ActiveSearchSubTab = extraSubTab ?? tab.activeSubTab;

  const { columns, rows } = useMemo(() => {
    const keySet = new Set<string>(['_id']);
    if (tab.documents.some((d) => d.score !== undefined)) keySet.add('_score');
    for (const doc of tab.documents) {
      for (const k of Object.keys(doc.source)) {
        keySet.add(k);
        if (keySet.size >= 24) break;
      }
    }
    const cols: PluginDataGridColumn[] = Array.from(keySet).map((name) => ({
      name,
      type: name === '_id' ? 'id' : name === '_score' ? 'number' : 'json',
    }));
    const rowData = tab.documents.map((doc) =>
      cols.map((col) => {
        if (col.name === '_id') return doc.id;
        if (col.name === '_score') return doc.score ?? null;
        const v = doc.source[col.name];
        if (v === undefined) return null;
        if (v !== null && typeof v === 'object') return JSON.stringify(v);
        return v;
      }),
    );
    return { columns: cols, rows: rowData };
  }, [tab.documents]);

  const aliasNames = useMemo(() => {
    if (!aliasesData) return [] as string[];
    const entry = aliasesData[tab.index] as { aliases?: Record<string, unknown> } | undefined;
    if (entry?.aliases && typeof entry.aliases === 'object') {
      return Object.keys(entry.aliases);
    }
    const out: string[] = [];
    for (const val of Object.values(aliasesData)) {
      if (val && typeof val === 'object' && 'aliases' in val) {
        const a = (val as { aliases?: Record<string, unknown> }).aliases;
        if (a) out.push(...Object.keys(a));
      }
    }
    return Array.from(new Set(out));
  }, [aliasesData, tab.index]);

  const loadSettings = async () => {
    if (!extDriver.getIndexSettings) return;
    setBusy(true);
    try {
      const data = await extDriver.getIndexSettings(tab.index);
      setSettingsJson(JSON.stringify(data, null, 2));
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSettings = async () => {
    if (readOnly || !extDriver.updateIndexSettings) return;
    setBusy(true);
    try {
      const parsed = JSON.parse(settingsJson) as Record<string, unknown>;
      await extDriver.updateIndexSettings(tab.index, parsed);
      onNotify('success', 'Updated index settings');
      await loadSettings();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadStats = async () => {
    if (!driver.getIndexStats) return;
    setBusy(true);
    try {
      setStatsData(await driver.getIndexStats(tab.index));
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadAliases = async () => {
    if (!driver.getIndexAliases) return;
    setBusy(true);
    try {
      setAliasesData(await driver.getIndexAliases(tab.index));
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadCluster = async () => {
    setBusy(true);
    try {
      const [health, nodes] = await Promise.all([
        driver.getClusterHealth ? driver.getClusterHealth() : Promise.resolve(null),
        extDriver.getClusterNodes ? extDriver.getClusterNodes() : Promise.resolve([]),
      ]);
      setClusterHealth(health);
      setClusterNodes(nodes);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadMeiliTasks = async () => {
    if (!extDriver.listMeiliTasks) return;
    setBusy(true);
    try {
      setMeiliTasks(await extDriver.listMeiliTasks(50));
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadMeiliKeys = async () => {
    if (!extDriver.listMeiliKeys) return;
    setBusy(true);
    try {
      setMeiliKeys(await extDriver.listMeiliKeys(50));
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleProfileSearch = async () => {
    if (!extDriver.profileSearch) return;
    setBusy(true);
    try {
      const res = await extDriver.profileSearch(tab.index, tab.queryText, {
        from: tab.from,
        size: tab.size,
      });
      setProfileOutput(res.profile ?? res.raw ?? {});
      onNotify('info', `Profiled query in ${res.executionMs} ms`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteByQuery = async () => {
    if (readOnly || !driver.deleteByQuery) return;
    setBusy(true);
    try {
      const parsed = JSON.parse(deleteQueryJson) as Record<string, unknown>;
      const res = await driver.deleteByQuery(tab.index, parsed);
      onNotify('success', `Deleted ${res.deleted} document(s)`);
      setConfirmDeleteByQuery(false);
      setShowDeleteByQuery(false);
      await onRunSearch({ from: 0 });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAddAlias = async () => {
    if (readOnly || !extDriver.updateIndexAliases || !newAliasName.trim()) return;
    setBusy(true);
    try {
      await extDriver.updateIndexAliases([{ add: { index: tab.index, alias: newAliasName.trim() } }]);
      setNewAliasName('');
      onNotify('success', 'Added alias');
      await loadAliases();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveAlias = async (alias: string) => {
    if (readOnly || !extDriver.updateIndexAliases) return;
    setBusy(true);
    try {
      await extDriver.updateIndexAliases([{ remove: { index: tab.index, alias } }]);
      onNotify('success', `Removed alias ${alias}`);
      await loadAliases();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleInsert = async () => {
    if (readOnly) {
      onNotify('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    setBusy(true);
    try {
      const parsed = JSON.parse(insertJson) as Record<string, unknown>;
      const res = await driver.upsertDocument(tab.index, parsed, insertId.trim() || undefined);
      onNotify('success', `Saved document ${res.id}`);
      setShowInsert(false);
      setInsertId('');
      await onRunSearch();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteDoc = async (id: string) => {
    if (readOnly) {
      onNotify('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    setBusy(true);
    try {
      await driver.deleteDocument(tab.index, id);
      onNotify('success', `Deleted document ${id}`);
      await onRunSearch();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRawRequest = async () => {
    if (!driver.rawRequest) return;
    if (readOnly && rawMethod !== 'GET') {
      onNotify('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    setBusy(true);
    try {
      const res = await driver.rawRequest(rawMethod, rawPath, rawBody.trim() ? rawBody : undefined);
      setRawResult(res);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const subTabItems = useMemo(() => {
    const items: Array<{ id: ActiveSearchSubTab; label: string }> = [
      { id: 'documents', label: t('Documents') },
      { id: 'mapping', label: t('Mapping / Schema') },
    ];
    if ((isEsLike || isMeili) && extDriver.getIndexSettings) {
      items.push({ id: 'settings', label: 'Settings' });
    }
    if (isEsLike && driver.getIndexStats) {
      items.push({ id: 'stats', label: 'Stats' });
    }
    if (isEsLike && driver.getIndexAliases) {
      items.push({ id: 'aliases', label: 'Aliases' });
    }
    if (isEsLike && driver.getClusterHealth) {
      items.push({ id: 'cluster', label: 'Cluster' });
    }
    if (isMeili && extDriver.listMeiliTasks) {
      items.push({ id: 'tasks', label: 'Tasks' });
    }
    if (isMeili && extDriver.listMeiliKeys) {
      items.push({ id: 'keys', label: 'API Keys' });
    }
    if (driver.rawRequest) {
      items.push({ id: 'raw', label: t('REST Console') });
    }
    return items;
  }, [t, isEsLike, isMeili, driver, extDriver]);

  const handleSelectSubTab = (id: string) => {
    const next = id as ActiveSearchSubTab;
    if (next === 'documents') {
      setExtraSubTab(null);
      onUpdateTab({ activeSubTab: 'documents' });
    } else if (next === 'mapping') {
      setExtraSubTab(null);
      onUpdateTab({ activeSubTab: 'mapping' });
      if (!tab.mapping) void onLoadMapping();
    } else if (next === 'raw') {
      setExtraSubTab(null);
      onUpdateTab({ activeSubTab: 'raw' });
    } else {
      setExtraSubTab(next);
      if (next === 'settings') void loadSettings();
      else if (next === 'stats') void loadStats();
      else if (next === 'aliases') void loadAliases();
      else if (next === 'cluster') void loadCluster();
      else if (next === 'tasks') void loadMeiliTasks();
      else if (next === 'keys') void loadMeiliKeys();
    }
  };

  const clusterNodeRows = useMemo(
    () =>
      clusterNodes.map((n) => ({
        name: String(n.name ?? '—'),
        ip: String(n.ip ?? '—'),
        role: String(n['node.role'] ?? '—'),
        master: String(n.master ?? '—'),
        heap: String(n['heap.percent'] ?? '—'),
        ram: String(n['ram.percent'] ?? '—'),
        cpu: String(n.cpu ?? '—'),
        load1m: String(n.load_1m ?? '—'),
      })),
    [clusterNodes],
  );

  const meiliTaskRows = useMemo(
    () =>
      meiliTasks.map((task, idx) => ({
        uid: String(task.uid ?? idx),
        indexUid: String(task.indexUid ?? '—'),
        type: String(task.type ?? '—'),
        status: String(task.status ?? '—'),
        duration: String(task.duration ?? '—'),
        enqueuedAt: String(task.enqueuedAt ?? '—'),
      })),
    [meiliTasks],
  );

  const meiliKeyRows = useMemo(
    () =>
      meiliKeys.map((k) => ({
        name: String(k.name ?? '(unnamed)'),
        uid: String(k.uid ?? '—'),
        actions: Array.isArray(k.actions) ? k.actions.join(', ') : '—',
        indexes: Array.isArray(k.indexes) ? k.indexes.join(', ') : '—',
        expiresAt: String(k.expiresAt ?? 'never'),
      })),
    [meiliKeys],
  );

  return (
    <S.Stack
      direction="col"
      layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}
    >
      <Toolbar>
        <S.Badge tone="muted" variant="soft" size="sm">
          {`${driver.engine} / ${tab.index}`}
        </S.Badge>
        <S.Tabs
          variant="pill"
          value={activeSubTab}
          items={subTabItems}
          onChange={handleSelectSubTab}
        />

        <Spacer />

        {activeSubTab === 'documents' && (
          <S.Stack direction="row" align="center" gap={6} wrap>
            <S.Tabs
              variant="pill"
              value={tab.viewMode}
              items={[
                { id: 'table', label: t('Table') },
                { id: 'json', label: 'JSON' },
              ]}
              onChange={(id) => onUpdateTab({ viewMode: id as 'table' | 'json' })}
            />
            {isEsLike && extDriver.profileSearch && (
              <S.Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void handleProfileSearch()}
              >
                {'Profile'}
              </S.Button>
            )}
            {!readOnly && driver.deleteByQuery && (isEsLike || driver.engine === 'solr' || isMeili) && (
              <S.Button
                variant="destructive"
                size="sm"
                onClick={() => {
                  setShowDeleteByQuery((v) => !v);
                  setConfirmDeleteByQuery(false);
                }}
              >
                {'Truncate / Del Query'}
              </S.Button>
            )}
            {!readOnly && (
              <S.Button
                variant="secondary"
                size="sm"
                onClick={() => setShowInsert((v) => !v)}
              >
                <Icon name="plus" size={13} />
                {t('Insert')}
              </S.Button>
            )}
            <S.Button
              variant="primary"
              size="sm"
              icon="search"
              disabled={tab.loading}
              loading={tab.loading}
              onClick={() => void onRunSearch({ from: 0 })}
            >
              {t('Search')}
            </S.Button>
          </S.Stack>
        )}
      </Toolbar>

      {tab.error && (
        <S.Box layout={{ px: 10, pt: 8, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={tab.error} />
        </S.Box>
      )}

      {activeSubTab === 'documents' && (
        <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
          <Toolbar subtle={false} px={10} py={6} gap={8}>
            <S.Input
              type="search"
              size="sm"
              value={tab.queryText}
              placeholder={queryPlaceholderForEngine(driver.engine)}
              layout={{ flex: 1, minWidth: 160 }}
              onChange={(value) => onUpdateTab({ queryText: value })}
              onSubmit={() => void onRunSearch({ from: 0 })}
            />
            <S.Button
              variant="ghost"
              size="sm"
              disabled={tab.from <= 0 || tab.loading}
              onClick={() => void onRunSearch({ from: Math.max(0, tab.from - tab.size) })}
            >
              {t('Prev')}
            </S.Button>
            <S.Text variant="mono" size="xs" tone="muted">
              {`${tab.from + 1}–${Math.min(tab.totalCount, tab.from + tab.documents.length)} / ${tab.totalCount}`}
            </S.Text>
            <S.Button
              variant="ghost"
              size="sm"
              disabled={tab.from + tab.size >= tab.totalCount || tab.loading}
              onClick={() => void onRunSearch({ from: tab.from + tab.size })}
            >
              {t('Next')}
            </S.Button>
          </Toolbar>

          {showDeleteByQuery && !readOnly && (
            <S.Stack
              direction="col"
              gap={8}
              layout={{ px: 10, py: 8, flexShrink: 0, surface: 'danger-soft', border: 'bottom' }}
            >
              <S.Stack direction="row" align="center" gap={8}>
                <S.Text variant="body" size="sm" weight="semibold" tone="danger">
                  {isEsLike ? '_delete_by_query / Truncate' : 'Truncate / Delete by Query'}
                </S.Text>
                <Spacer />
                {!confirmDeleteByQuery ? (
                  <S.Button
                    variant="secondary"
                    size="xs"
                    onClick={() => setConfirmDeleteByQuery(true)}
                  >
                    {'Execute Delete'}
                  </S.Button>
                ) : (
                  <S.Button
                    variant="destructive"
                    size="xs"
                    disabled={busy}
                    onClick={() => void handleDeleteByQuery()}
                  >
                    {'Confirm Delete Matching Docs'}
                  </S.Button>
                )}
                <S.Button
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setShowDeleteByQuery(false);
                    setConfirmDeleteByQuery(false);
                  }}
                >
                  {t('Cancel')}
                </S.Button>
              </S.Stack>
              <S.CodeEditor
                value={deleteQueryJson}
                language="json"
                lineNumbers="on"
                minimap={false}
                height={100}
                onChange={(d) => setDeleteQueryJson(d.value)}
              />
            </S.Stack>
          )}

          {profileOutput !== null && (
            <S.Stack
              direction="col"
              gap={8}
              layout={{ px: 10, py: 8, flexShrink: 0, surface: 'subtle', border: 'bottom' }}
            >
              <S.Stack direction="row" align="center" gap={8}>
                <S.Text variant="body" size="sm" weight="semibold">
                  {'Query _profile Breakdown'}
                </S.Text>
                <Spacer />
                <S.Button
                  variant="ghost"
                  size="xs"
                  title={t('Close')}
                  onClick={() => setProfileOutput(null)}
                >
                  <Icon name="x" size={13} />
                </S.Button>
              </S.Stack>
              <CodeBlock code={JSON.stringify(profileOutput, null, 2)} maxHeight={220} />
            </S.Stack>
          )}

          {showInsert && (
            <S.Stack
              direction="col"
              gap={8}
              layout={{ px: 10, py: 8, flexShrink: 0, surface: 'subtle', border: 'bottom' }}
            >
              <S.Stack direction="row" align="center" gap={8}>
                <S.Input
                  size="sm"
                  placeholder="Optional Document / Point / Row Key ID"
                  value={insertId}
                  onChange={(value) => setInsertId(value)}
                  layout={{ flex: 1, minWidth: 160 }}
                />
                <S.Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void handleInsert()}
                >
                  {t('Save')}
                </S.Button>
                <S.Button variant="ghost" size="sm" onClick={() => setShowInsert(false)}>
                  {t('Cancel')}
                </S.Button>
              </S.Stack>
              <S.CodeEditor
                value={insertJson}
                language="json"
                lineNumbers="on"
                minimap={false}
                height={140}
                onChange={(d) => setInsertJson(d.value)}
                onShortcut={onShortcut}
              />
            </S.Stack>
          )}

          {tab.viewMode === 'table' ? (
            <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
              <S.DataGrid
                columns={columns}
                rows={rows}
                loading={tab.loading}
                emptyMessage={t('No documents found.')}
                layout={{ flex: 1, minHeight: 240 }}
                onShortcut={onShortcut}
              />
            </S.Stack>
          ) : (
            <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
              {tab.documents.length > 0 ? (
                <S.Stack direction="col" gap={8} layout={{ p: 12 }}>
                  {tab.documents.map((doc) => (
                    <S.Card key={doc.id} padding={10}>
                      <S.Stack direction="col" gap={6}>
                        <S.Stack direction="row" align="center" gap={8}>
                          <S.Text variant="mono" size="xs" weight="semibold" selectable>
                            {`id: ${doc.id}${doc.score !== undefined ? `  score: ${doc.score}` : ''}`}
                          </S.Text>
                          <Spacer />
                          {!readOnly && (
                            <S.Button
                              variant="destructive"
                              size="xs"
                              disabled={busy}
                              onClick={() => void handleDeleteDoc(doc.id)}
                            >
                              {t('Delete')}
                            </S.Button>
                          )}
                        </S.Stack>
                        <CodeBlock code={JSON.stringify(doc.source, null, 2)} maxHeight={260} />
                      </S.Stack>
                    </S.Card>
                  ))}
                </S.Stack>
              ) : (
                <EmptyBox icon="search" title={t('No documents found.')} />
              )}
            </S.ScrollArea>
          )}
        </S.Stack>
      )}

      {activeSubTab === 'mapping' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            {driver.engine === 'milvus' && !readOnly && extDriver.renameIndex && (
              <S.Stack direction="row" align="center" gap={6}>
                <S.Input
                  size="xs"
                  placeholder="Rename collection to..."
                  value={milvusRenameTo}
                  onChange={(value) => setMilvusRenameTo(value)}
                  layout={{ width: 220 }}
                />
                <S.Button
                  variant="secondary"
                  size="xs"
                  disabled={busy || !milvusRenameTo.trim()}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await extDriver.renameIndex!(tab.index, milvusRenameTo.trim());
                      onUpdateTab({ index: milvusRenameTo.trim() });
                      setMilvusRenameTo('');
                      onNotify('success', 'Renamed Milvus collection');
                    } catch (err) {
                      onNotify('error', err instanceof Error ? err.message : String(err));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {'Rename Collection'}
                </S.Button>
              </S.Stack>
            )}
            <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
              <S.Text variant="mono" size="xs" selectable>
                {JSON.stringify(tab.mapping ?? {}, null, 2)}
              </S.Text>
            </S.Box>
          </S.Stack>
        </S.ScrollArea>
      )}

      {activeSubTab === 'settings' && (
        <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
          <Toolbar px={10} py={6} gap={8}>
            <S.Text variant="h3" size="sm" weight="semibold">
              {`Index Settings (${tab.index})`}
            </S.Text>
            <Spacer />
            <S.Button
              variant="secondary"
              size="xs"
              disabled={busy}
              onClick={() => void loadSettings()}
            >
              {t('Refresh')}
            </S.Button>
            {!readOnly && extDriver.updateIndexSettings && (
              <S.Button
                variant="primary"
                size="xs"
                disabled={busy}
                onClick={() => void handleSaveSettings()}
              >
                {'Update Settings'}
              </S.Button>
            )}
          </Toolbar>
          <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
            <S.CodeEditor
              value={settingsJson || '{}'}
              language="json"
              readOnly={readOnly}
              lineNumbers="on"
              minimap={false}
              wordWrap="on"
              layout={{ flex: 1, minHeight: 260 }}
              onChange={(d) => setSettingsJson(d.value)}
              onShortcut={onShortcut}
            />
          </S.Stack>
        </S.Stack>
      )}

      {activeSubTab === 'stats' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <SectionHeader
              title={`Index Stats (${tab.index})`}
              actions={
                <S.Button
                  variant="secondary"
                  size="xs"
                  disabled={busy}
                  onClick={() => void loadStats()}
                >
                  {t('Refresh')}
                </S.Button>
              }
            />
            <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
              <S.Text variant="mono" size="xs" selectable>
                {JSON.stringify(statsData ?? {}, null, 2)}
              </S.Text>
            </S.Box>
          </S.Stack>
        </S.ScrollArea>
      )}

      {activeSubTab === 'aliases' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <SectionHeader
              title={`Aliases for ${tab.index}`}
              count={aliasNames.length}
              actions={
                <S.Button
                  variant="secondary"
                  size="xs"
                  disabled={busy}
                  onClick={() => void loadAliases()}
                >
                  {t('Refresh')}
                </S.Button>
              }
            />

            {aliasNames.length > 0 ? (
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Stack direction="col">
                  {aliasNames.map((alias, idx) => (
                    <S.Stack
                      key={alias}
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{
                        px: 12,
                        py: 8,
                        border: idx > 0 ? 'top' : 'none',
                      }}
                    >
                      <S.Text variant="mono" size="sm" weight="semibold" selectable>
                        {alias}
                      </S.Text>
                      <Spacer />
                      {!readOnly && (
                        <S.Button
                          variant="destructive"
                          size="xs"
                          disabled={busy}
                          onClick={() => void handleRemoveAlias(alias)}
                        >
                          {'Remove'}
                        </S.Button>
                      )}
                    </S.Stack>
                  ))}
                </S.Stack>
              </S.Box>
            ) : (
              <S.Box surface="subtle" border="all" radius="none" layout={{ p: 12 }}>
                <S.Text variant="caption" size="sm" tone="muted">
                  {'No aliases assigned to this index.'}
                </S.Text>
              </S.Box>
            )}

            {!readOnly && extDriver.updateIndexAliases && (
              <S.Stack direction="row" align="center" gap={6}>
                <S.Input
                  size="xs"
                  placeholder="new_alias_name"
                  value={newAliasName}
                  onChange={(value) => setNewAliasName(value)}
                  onSubmit={() => void handleAddAlias()}
                  layout={{ width: 220 }}
                />
                <S.Button
                  variant="primary"
                  size="xs"
                  disabled={busy || !newAliasName.trim()}
                  onClick={() => void handleAddAlias()}
                >
                  {'Add Alias'}
                </S.Button>
              </S.Stack>
            )}
          </S.Stack>
        </S.ScrollArea>
      )}

      {activeSubTab === 'cluster' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <S.Stack direction="row" align="center" gap={8} wrap>
              <S.Text variant="h3" size="sm" weight="semibold">
                {'Cluster Health & Nodes'}
              </S.Text>
              {clusterHealth && (
                <>
                  <S.Badge
                    tone={
                      clusterHealth.status === 'green'
                        ? 'success'
                        : clusterHealth.status === 'yellow'
                          ? 'warning'
                          : 'danger'
                    }
                    variant="soft"
                    size="xs"
                  >
                    {String(clusterHealth.status ?? 'unknown')}
                  </S.Badge>
                  <S.Badge tone="muted" variant="outline" size="xs">
                    {`nodes: ${String(clusterHealth.number_of_nodes ?? 0)}`}
                  </S.Badge>
                  <S.Badge tone="muted" variant="outline" size="xs">
                    {`active_shards: ${String(clusterHealth.active_shards ?? 0)}`}
                  </S.Badge>
                  <S.Badge tone="muted" variant="outline" size="xs">
                    {`unassigned: ${String(clusterHealth.unassigned_shards ?? 0)}`}
                  </S.Badge>
                </>
              )}
              <Spacer />
              <S.Button
                variant="secondary"
                size="xs"
                disabled={busy}
                onClick={() => void loadCluster()}
              >
                {t('Refresh')}
              </S.Button>
            </S.Stack>

            {clusterNodeRows.length > 0 && (
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Table
                  compact
                  striped
                  columns={[
                    { key: 'name', label: 'Name' },
                    { key: 'ip', label: 'IP' },
                    { key: 'role', label: 'Role' },
                    { key: 'master', label: 'Master' },
                    { key: 'heap', label: 'Heap %' },
                    { key: 'ram', label: 'RAM %' },
                    { key: 'cpu', label: 'CPU' },
                    { key: 'load1m', label: 'Load 1m' },
                  ]}
                  rows={clusterNodeRows}
                />
              </S.Box>
            )}

            <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
              <S.Text variant="mono" size="xs" selectable>
                {JSON.stringify(clusterHealth ?? {}, null, 2)}
              </S.Text>
            </S.Box>
          </S.Stack>
        </S.ScrollArea>
      )}

      {activeSubTab === 'tasks' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <SectionHeader
              title="Meilisearch Tasks"
              count={meiliTasks.length}
              actions={
                <S.Button
                  variant="secondary"
                  size="xs"
                  disabled={busy}
                  onClick={() => void loadMeiliTasks()}
                >
                  {t('Refresh')}
                </S.Button>
              }
            />
            <S.Box surface="card" border="all" radius="none" overflow="hidden">
              <S.Table
                compact
                striped
                columns={[
                  { key: 'uid', label: 'UID' },
                  { key: 'indexUid', label: 'Index' },
                  { key: 'type', label: 'Type' },
                  { key: 'status', label: 'Status' },
                  { key: 'duration', label: 'Duration' },
                  { key: 'enqueuedAt', label: 'Enqueued At' },
                ]}
                rows={meiliTaskRows}
              />
            </S.Box>
          </S.Stack>
        </S.ScrollArea>
      )}

      {activeSubTab === 'keys' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <SectionHeader
              title="Meilisearch API Keys"
              count={meiliKeys.length}
              actions={
                <S.Button
                  variant="secondary"
                  size="xs"
                  disabled={busy}
                  onClick={() => void loadMeiliKeys()}
                >
                  {t('Refresh')}
                </S.Button>
              }
            />
            <S.Box surface="card" border="all" radius="none" overflow="hidden">
              <S.Table
                compact
                striped
                columns={[
                  { key: 'name', label: 'Name' },
                  { key: 'uid', label: 'UID' },
                  { key: 'actions', label: 'Actions' },
                  { key: 'indexes', label: 'Indexes' },
                  { key: 'expiresAt', label: 'Expires' },
                ]}
                rows={meiliKeyRows}
              />
            </S.Box>
          </S.Stack>
        </S.ScrollArea>
      )}

      {activeSubTab === 'raw' && (
        <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
          <Toolbar subtle={false} px={10} py={6} gap={8}>
            <S.Select
              size="sm"
              value={rawMethod}
              options={HTTP_METHOD_OPTIONS}
              onChange={(value) => setRawMethod(value as 'GET' | 'POST' | 'PUT' | 'DELETE')}
              layout={{ width: 100 }}
            />
            <S.Input
              size="sm"
              value={rawPath}
              placeholder="/_cluster/health"
              layout={{ flex: 1, minWidth: 160 }}
              onChange={(value) => setRawPath(value)}
              onSubmit={() => void handleRawRequest()}
            />
            <S.Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => void handleRawRequest()}
            >
              {t('Send')}
            </S.Button>
          </Toolbar>
          <S.Box border="bottom" layout={{ flexShrink: 0 }}>
            <S.CodeEditor
              value={rawBody}
              language="json"
              lineNumbers="on"
              minimap={false}
              height={140}
              placeholder="Optional JSON request body"
              onChange={(d) => setRawBody(d.value)}
              onShortcut={onShortcut}
            />
          </S.Box>
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            {rawResult ? (
              <S.Box layout={{ p: 12 }}>
                <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
                  <S.Text variant="mono" size="xs" selectable>
                    {`HTTP ${rawResult.status}\n\n${rawResult.body}`}
                  </S.Text>
                </S.Box>
              </S.Box>
            ) : (
              <EmptyBox
                icon="file-code"
                title={t('REST Console')}
                description={t('Send a REST request to inspect the raw response.')}
              />
            )}
          </S.ScrollArea>
        </S.Stack>
      )}

      <S.Stack
        direction="row"
        align="center"
        gap={12}
        layout={{
          px: 12,
          py: 6,
          flexShrink: 0,
          surface: 'subtle',
          border: 'top',
        }}
      >
        <S.Text variant="mono" size="xs" tone="muted">
          {`${tab.documents.length} / ${tab.totalCount} docs`}
        </S.Text>
        <S.Text variant="mono" size="xs" tone="muted">
          {`${tab.executionMs} ms`}
        </S.Text>
        <Spacer />
        <S.Text variant="mono" size="xs" tone="muted">
          {driver.serverVersion}
        </S.Text>
      </S.Stack>
    </S.Stack>
  );
}
