/**
 * Registry & Config KV Specialist Workbench Tab:
 * Supports etcd v3, etcd v2, Consul, and Nacos.
 * - Keys CRUD & value editor (S.CodeEditor)
 * - etcd v3/v2: Cluster Members, Leases (list/revoke), Watch/Poll feed, RBAC users/roles
 * - Consul: Services, Health Checks, Sessions (list/destroy), ACL / Overview
 * - Nacos: Config History & Diff, Services, Content Search & Replace, Namespaces CRUD
 * - Pure `@netcatty/plugin-sdk/semantic` v2 primitives, zero HTML tags, zero inline CSS
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { PluginWorkbenchShortcut } from '@netcatty/plugin-sdk/semantic';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../Icon';
import {
  computeSimpleLineDiff,
  type ConsulHealthCheckInfo,
  type ConsulSessionInfo,
} from '../../drivers/kvHttpDriver';
import type {
  KvConfigHistoryEntry,
  KvDriver,
  KvEntry,
  KvLeaseInfo,
  KvMemberInfo,
  KvNamespaceInfo,
  KvServiceInfo,
} from '../../drivers/types';
import {
  CodeBlock,
  EmptyBox,
  SectionHeader,
  Spacer,
  StatusBanner,
  StatusDot,
  Toolbar,
} from '../semanticKit';
import type { KvWorkbenchTabState } from '../types';

export interface KvWorkbenchTabProps {
  tab: KvWorkbenchTabState;
  driver: KvDriver;
  readOnly?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdateTab: (patch: Partial<KvWorkbenchTabState>) => void;
  onReload: (prefixOverride?: string) => Promise<void>;
  onSelectKey: (entry: KvEntry) => Promise<void>;
  onNotify: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

type ExtendedKvDriver = KvDriver & {
  revokeLease?: (id: string) => Promise<void>;
  listEtcdRbac?: () => Promise<{ users: string[]; roles: string[] }>;
  manageEtcdRbac?: (
    action: 'user_add' | 'user_delete' | 'role_add' | 'role_delete',
    name: string,
    password?: string,
  ) => Promise<void>;
  listConsulHealthChecks?: () => Promise<ConsulHealthCheckInfo[]>;
  listConsulSessions?: () => Promise<ConsulSessionInfo[]>;
  destroyConsulSession?: (sessionId: string) => Promise<void>;
  getConsulAclOverview?: () => Promise<{
    enabled: boolean;
    tokens: Array<Record<string, unknown>>;
    policies: Array<Record<string, unknown>>;
    note?: string;
  }>;
  createNamespace?: (namespaceId: string, namespaceName: string, description?: string) => Promise<void>;
  deleteNamespace?: (namespaceId: string) => Promise<void>;
};

type KvSubTab =
  | 'keys'
  | 'members'
  | 'leases'
  | 'watch'
  | 'rbac'
  | 'services'
  | 'health'
  | 'sessions'
  | 'acl'
  | 'history'
  | 'search_replace'
  | 'namespaces';

interface WatchEvent {
  ts: number;
  kind: 'PUT' | 'MODIFY' | 'DELETE';
  key: string;
  value?: string;
}

export function KvWorkbenchTab({
  tab,
  driver,
  readOnly = false,
  t,
  onUpdateTab,
  onReload,
  onSelectKey,
  onNotify,
  onShortcut,
}: KvWorkbenchTabProps) {
  const extDriver = driver as ExtendedKvDriver;
  const isEtcdV3 = driver.engine === 'etcd';
  const isEtcdAny = driver.engine === 'etcd' || driver.engine === 'etcd-v2';
  const isConsul = driver.engine === 'consul';
  const isNacos = driver.engine === 'nacos';

  const [subTab, setSubTab] = useState<KvSubTab>('keys');
  const [editValue, setEditValue] = useState(tab.selectedEntry?.value ?? '');
  const [showNew, setShowNew] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');
  const [busy, setBusy] = useState(false);

  // etcd / cluster state
  const [members, setMembers] = useState<KvMemberInfo[]>([]);
  const [clusterStatus, setClusterStatus] = useState<Record<string, unknown> | null>(null);
  const [leases, setLeases] = useState<KvLeaseInfo[]>([]);
  const [rbacData, setRbacData] = useState<{ users: string[]; roles: string[] }>({ users: [], roles: [] });
  const [rbacNewUser, setRbacNewUser] = useState('');
  const [rbacNewPass, setRbacNewPass] = useState('');
  const [rbacNewRole, setRbacNewRole] = useState('');

  // Watch / Poll
  const [watchRunning, setWatchRunning] = useState(false);
  const [watchPrefix, setWatchPrefix] = useState(tab.prefix || '');
  const [watchEvents, setWatchEvents] = useState<WatchEvent[]>([]);
  const watchSnapRef = useRef<Map<string, string>>(new Map());

  // Consul state
  const [services, setServices] = useState<KvServiceInfo[]>([]);
  const [healthChecks, setHealthChecks] = useState<ConsulHealthCheckInfo[]>([]);
  const [sessions, setSessions] = useState<ConsulSessionInfo[]>([]);
  const [aclOverview, setAclOverview] = useState<{
    enabled: boolean;
    tokens: Array<Record<string, unknown>>;
    policies: Array<Record<string, unknown>>;
    note?: string;
  } | null>(null);

  // Nacos History & Diff, Search & Replace, Namespaces CRUD
  const [historyEntries, setHistoryEntries] = useState<KvConfigHistoryEntry[]>([]);
  const [diffHistoryId, setDiffHistoryId] = useState<string | null>(null);
  const [contentFind, setContentFind] = useState('');
  const [contentReplace, setContentReplace] = useState('');
  const [namespaces, setNamespaces] = useState<KvNamespaceInfo[]>([]);
  const [newNsId, setNewNsId] = useState('');
  const [newNsName, setNewNsName] = useState('');
  const [newNsDesc, setNewNsDesc] = useState('');

  useEffect(() => {
    setEditValue(tab.selectedEntry?.value ?? '');
  }, [tab.selectedEntry]);

  // Watch/Poll timer
  useEffect(() => {
    if (!watchRunning) return;
    let active = true;
    const poll = async () => {
      try {
        const list = await driver.listKeys(watchPrefix, { namespace: tab.namespace || undefined });
        if (!active) return;
        const nextMap = new Map(list.map((e) => [e.key, e.value]));
        const prev = watchSnapRef.current;
        if (prev.size > 0) {
          const events: WatchEvent[] = [];
          const now = Date.now();
          for (const [k, v] of nextMap.entries()) {
            if (!prev.has(k)) {
              events.push({ ts: now, kind: 'PUT', key: k, value: v });
            } else if (prev.get(k) !== v) {
              events.push({ ts: now, kind: 'MODIFY', key: k, value: v });
            }
          }
          for (const k of prev.keys()) {
            if (!nextMap.has(k)) {
              events.push({ ts: now, kind: 'DELETE', key: k });
            }
          }
          if (events.length > 0) {
            setWatchEvents((old) => [...events, ...old].slice(0, 200));
          }
        }
        watchSnapRef.current = nextMap;
      } catch {
        // ignore transient poll errors
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [watchRunning, watchPrefix, driver, tab.namespace]);

  const loadMembers = async () => {
    setBusy(true);
    try {
      const [m, st] = await Promise.all([
        driver.listMembers ? driver.listMembers() : Promise.resolve([]),
        driver.getClusterStatus ? driver.getClusterStatus() : Promise.resolve(null),
      ]);
      setMembers(m);
      setClusterStatus(st);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadLeases = async () => {
    if (!driver.listLeases) return;
    setBusy(true);
    try {
      setLeases(await driver.listLeases());
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadRbac = async () => {
    if (!extDriver.listEtcdRbac) return;
    setBusy(true);
    try {
      setRbacData(await extDriver.listEtcdRbac());
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadServices = async () => {
    if (!driver.listServices) return;
    setBusy(true);
    try {
      setServices(await driver.listServices({ namespace: tab.namespace || undefined }));
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadHealthChecks = async () => {
    if (!extDriver.listConsulHealthChecks) return;
    setBusy(true);
    try {
      setHealthChecks(await extDriver.listConsulHealthChecks());
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadSessions = async () => {
    if (!extDriver.listConsulSessions) return;
    setBusy(true);
    try {
      setSessions(await extDriver.listConsulSessions());
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadAclOverview = async () => {
    setBusy(true);
    try {
      const [acl, status] = await Promise.all([
        extDriver.getConsulAclOverview ? extDriver.getConsulAclOverview() : Promise.resolve(null),
        driver.getClusterStatus ? driver.getClusterStatus() : Promise.resolve(null),
      ]);
      setAclOverview(acl);
      setClusterStatus(status);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadConfigHistory = async () => {
    if (!driver.getConfigHistory || !tab.selectedEntry) return;
    setBusy(true);
    try {
      const list = await driver.getConfigHistory(tab.selectedEntry.key, {
        namespace: tab.namespace || undefined,
        group: tab.selectedEntry.group,
      });
      setHistoryEntries(list);
      setDiffHistoryId(list[0]?.id ?? null);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadNamespaces = async () => {
    setBusy(true);
    try {
      setNamespaces(await driver.listNamespaces());
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const contentSearchMatches = useMemo(() => {
    const q = contentFind.trim();
    if (!q) return [] as KvEntry[];
    return tab.entries.filter((e) => e.value.includes(q));
  }, [tab.entries, contentFind]);

  const diffTargetEntry = useMemo(
    () => historyEntries.find((h) => h.id === diffHistoryId) ?? null,
    [historyEntries, diffHistoryId],
  );

  const diffLines = useMemo(() => {
    if (!diffTargetEntry || !tab.selectedEntry) return [];
    return computeSimpleLineDiff(diffTargetEntry.value, tab.selectedEntry.value);
  }, [diffTargetEntry, tab.selectedEntry]);

  const handleSaveValue = async () => {
    if (!tab.selectedEntry) return;
    if (readOnly) {
      onNotify('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    setBusy(true);
    try {
      await driver.putKey(tab.selectedEntry.key, editValue, {
        namespace: tab.namespace || undefined,
        group: tab.selectedEntry.group,
        format: tab.selectedEntry.format,
      });
      onNotify('success', `Saved ${tab.selectedEntry.key}`);
      await onReload();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateKey = async () => {
    if (readOnly) {
      onNotify('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    const key = newKey.trim();
    if (!key) return;
    setBusy(true);
    try {
      await driver.putKey(key, newValue, { namespace: tab.namespace || undefined });
      onNotify('success', `Created ${key}`);
      setShowNew(false);
      setNewKey('');
      setNewValue('');
      await onReload();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteKey = async (entry: KvEntry) => {
    if (readOnly) {
      onNotify('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    setBusy(true);
    try {
      await driver.deleteKey(entry.key, {
        namespace: tab.namespace || undefined,
        group: entry.group,
      });
      onNotify('success', `Deleted ${entry.key}`);
      onUpdateTab({ selectedKey: null, selectedEntry: null });
      await onReload();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleNacosReplaceAll = async () => {
    if (readOnly || !contentFind.trim() || contentSearchMatches.length === 0) return;
    setBusy(true);
    try {
      let updated = 0;
      for (const entry of contentSearchMatches) {
        const nextVal = entry.value.split(contentFind).join(contentReplace);
        await driver.putKey(entry.key, nextVal, {
          namespace: tab.namespace || undefined,
          group: entry.group,
          format: entry.format,
        });
        updated++;
      }
      onNotify('success', `Updated ${updated} config(s)`);
      await onReload();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const subTabItems = useMemo(() => {
    const items: Array<{ id: KvSubTab; label: string; badge?: string | number }> = [
      { id: 'keys', label: 'Keys' },
    ];
    if (isEtcdAny) {
      items.push({ id: 'members', label: 'Members' });
    }
    if (isEtcdV3) {
      items.push({ id: 'leases', label: 'Leases' });
      items.push({
        id: 'watch',
        label: 'Watch',
        ...(watchRunning ? { badge: 'LIVE' } : {}),
      });
      items.push({ id: 'rbac', label: 'RBAC' });
    }
    if (isConsul) {
      items.push({ id: 'services', label: 'Services' });
      items.push({ id: 'health', label: 'Health' });
      items.push({ id: 'sessions', label: 'Sessions' });
      items.push({ id: 'acl', label: 'ACL / Overview' });
    }
    if (isNacos) {
      items.push({ id: 'history', label: 'History & Diff' });
      items.push({ id: 'services', label: 'Services' });
      items.push({ id: 'search_replace', label: 'Search & Replace' });
      items.push({ id: 'namespaces', label: 'Namespaces' });
    }
    return items;
  }, [isConsul, isEtcdAny, isEtcdV3, isNacos, watchRunning]);

  const handleSelectSubTab = (nextId: string) => {
    const next = nextId as KvSubTab;
    setSubTab(next);
    if (next === 'members') void loadMembers();
    else if (next === 'leases') void loadLeases();
    else if (next === 'rbac') void loadRbac();
    else if (next === 'services') void loadServices();
    else if (next === 'health') void loadHealthChecks();
    else if (next === 'sessions') void loadSessions();
    else if (next === 'acl') void loadAclOverview();
    else if (next === 'history') void loadConfigHistory();
    else if (next === 'namespaces') void loadNamespaces();
  };

  const canRevokeLease = !readOnly && Boolean(extDriver.revokeLease);
  const canDestroySession = !readOnly && Boolean(extDriver.destroyConsulSession);
  const canDeleteNamespace = !readOnly && Boolean(extDriver.deleteNamespace);

  return (
    <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}>
      <Toolbar wrap>
        <S.Stack direction="row" align="center" gap={6} wrap>
          <S.Badge tone="primary" variant="soft" size="xs">
            {`${driver.engine}${tab.namespace ? ` / ${tab.namespace}` : ''}`}
          </S.Badge>

          <S.Tabs
            variant="pill"
            value={subTab}
            items={subTabItems}
            onChange={handleSelectSubTab}
          />

          {subTab === 'keys' && (
            <S.Stack direction="row" align="center" gap={6}>
              <S.Input
                type="search"
                size="xs"
                placeholder={t('Filter key prefix...')}
                value={tab.prefix}
                onChange={(val) => onUpdateTab({ prefix: val })}
                onSubmit={() => void onReload()}
                layout={{ width: 200 }}
              />
              <S.Button
                variant="secondary"
                size="xs"
                disabled={tab.loading}
                loading={tab.loading}
                onClick={() => void onReload()}
              >
                <Icon name={tab.loading ? 'loader' : 'refresh'} size={13} />
                {t('Scan')}
              </S.Button>
            </S.Stack>
          )}
        </S.Stack>

        <Spacer />

        {subTab === 'keys' && !readOnly && (
          <S.Button
            variant="primary"
            size="xs"
            onClick={() => setShowNew((v) => !v)}
          >
            {`+ ${t('New Key')}`}
          </S.Button>
        )}
      </Toolbar>

      {tab.error && (
        <S.Box layout={{ px: 12, pt: 8, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={tab.error} />
        </S.Box>
      )}

      {showNew && subTab === 'keys' && (
        <S.Stack
          direction="row"
          align="center"
          gap={6}
          wrap
          layout={{
            px: 12,
            py: 8,
            flexShrink: 0,
            surface: 'subtle',
            border: 'bottom',
          }}
        >
          <S.Input
            size="xs"
            placeholder="/config/service/key"
            value={newKey}
            onChange={setNewKey}
            onSubmit={() => void handleCreateKey()}
            layout={{ width: 240 }}
          />
          <S.Input
            size="xs"
            placeholder="Value"
            value={newValue}
            onChange={setNewValue}
            onSubmit={() => void handleCreateKey()}
            layout={{ flex: 1, minWidth: 180 }}
          />
          <S.Button
            variant="primary"
            size="xs"
            disabled={busy}
            onClick={() => void handleCreateKey()}
          >
            {t('Save')}
          </S.Button>
          <S.Button
            variant="ghost"
            size="xs"
            onClick={() => setShowNew(false)}
          >
            {t('Cancel')}
          </S.Button>
        </S.Stack>
      )}

      {subTab === 'keys' && (
        <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
          <S.SplitPane
            direction="horizontal"
            initialSize={280}
            minSize={180}
            maxSize={520}
            layout={{ flex: 1, minHeight: 0 }}
          >
            <S.ScrollArea axis="y" layout={{ height: '100%', surface: 'subtle', border: 'right' }}>
              <S.Stack direction="col" gap={2} layout={{ p: 6 }}>
                {tab.entries.map((entry) => (
                  <S.Button
                    key={`${entry.group ?? ''}:${entry.key}`}
                    variant="ghost"
                    size="xs"
                    active={tab.selectedKey === entry.key}
                    layout={{ width: '100%' }}
                    onClick={() => void onSelectKey(entry)}
                  >
                    <S.Stack direction="row" align="center" gap={6} layout={{ width: '100%' }}>
                      <S.Text variant="mono" size="xs" truncate layout={{ flex: 1 }}>
                        {entry.key}
                      </S.Text>
                      {entry.group && (
                        <S.Badge tone="muted" variant="soft" size="xs">
                          {entry.group}
                        </S.Badge>
                      )}
                    </S.Stack>
                  </S.Button>
                ))}
                {tab.entries.length === 0 && !tab.loading && (
                  <EmptyBox icon="key" title={t('No keys found.')} />
                )}
              </S.Stack>
            </S.ScrollArea>

            <S.Stack direction="col" layout={{ height: '100%', minHeight: 0, surface: 'background' }}>
              {tab.selectedEntry ? (
                <>
                  <Toolbar px={12} py={6}>
                    <S.Text variant="mono" size="sm" weight="semibold" truncate>
                      {tab.selectedEntry.key}
                    </S.Text>
                    {tab.selectedEntry.revision !== undefined && (
                      <S.Badge tone="muted" variant="soft" size="xs">
                        {`rev ${tab.selectedEntry.revision}`}
                      </S.Badge>
                    )}
                    <Spacer />
                    {!readOnly && (
                      <S.Stack direction="row" align="center" gap={6}>
                        <S.Button
                          variant="primary"
                          size="xs"
                          disabled={busy}
                          onClick={() => void handleSaveValue()}
                        >
                          {t('Save')}
                        </S.Button>
                        <S.Button
                          variant="destructive"
                          size="xs"
                          disabled={busy}
                          onClick={() => void handleDeleteKey(tab.selectedEntry!)}
                        >
                          {t('Delete')}
                        </S.Button>
                      </S.Stack>
                    )}
                  </Toolbar>
                  <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
                    <S.CodeEditor
                      value={editValue}
                      language={
                        tab.selectedEntry.format === 'json' || editValue.trim().startsWith('{')
                          ? 'json'
                          : 'plaintext'
                      }
                      readOnly={readOnly}
                      lineNumbers="on"
                      minimap={false}
                      wordWrap="on"
                      layout={{ flex: 1, minHeight: 200 }}
                      onChange={(d) => setEditValue(d.value)}
                      onShortcut={onShortcut}
                    />
                  </S.Stack>
                </>
              ) : (
                <EmptyBox
                  icon="key"
                  title={t('Select a key on the left to inspect or edit its value.')}
                />
              )}
            </S.Stack>
          </S.SplitPane>
        </S.Stack>
      )}

      {subTab === 'members' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <SectionHeader
              title="Cluster Members"
              count={members.length}
              actions={
                <S.Button variant="secondary" size="xs" disabled={busy} onClick={() => void loadMembers()}>
                  {t('Refresh')}
                </S.Button>
              }
            />
            <S.Box surface="card" border="all" radius="none" overflow="hidden">
              <S.Table
                compact
                striped
                columns={[
                  { key: 'id', label: 'ID' },
                  { key: 'name', label: 'Name' },
                  { key: 'clientUrls', label: 'Client URLs' },
                  { key: 'peerUrls', label: 'Peer URLs' },
                  { key: 'status', label: 'Status' },
                ]}
                rows={members.map((m) => ({
                  id: m.id,
                  name: m.name,
                  clientUrls: (m.clientUrls ?? []).join(', ') || '—',
                  peerUrls: (m.peerUrls ?? []).join(', ') || '—',
                  status: m.status || '—',
                }))}
              />
            </S.Box>
            {clusterStatus && (
              <CodeBlock code={JSON.stringify(clusterStatus, null, 2)} maxHeight={260} />
            )}
          </S.Stack>
        </S.ScrollArea>
      )}

      {subTab === 'leases' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <SectionHeader
              title="Active Leases"
              count={leases.length}
              actions={
                <S.Button variant="secondary" size="xs" disabled={busy} onClick={() => void loadLeases()}>
                  {t('Refresh')}
                </S.Button>
              }
            />
            <S.Box surface="card" border="all" radius="none" overflow="hidden">
              <S.Stack direction="col">
                <S.Stack
                  direction="row"
                  align="center"
                  gap={8}
                  layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                >
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2, minWidth: 100 }}>
                    {'Lease ID'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 80 }}>
                    {'TTL (s)'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 95 }}>
                    {'Granted TTL'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 3, minWidth: 120 }}>
                    {'Attached Keys'}
                  </S.Text>
                  {canRevokeLease && (
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 80 }}>
                      {'Action'}
                    </S.Text>
                  )}
                </S.Stack>
                {leases.map((l) => (
                  <S.Stack
                    key={l.id}
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, border: 'bottom' }}
                  >
                    <S.Text variant="mono" size="xs" weight="semibold" truncate layout={{ flex: 2, minWidth: 100 }}>
                      {l.id}
                    </S.Text>
                    <S.Text variant="mono" size="xs" layout={{ width: 80 }}>
                      {l.ttlSeconds !== undefined ? String(l.ttlSeconds) : '—'}
                    </S.Text>
                    <S.Text variant="mono" size="xs" tone="muted" layout={{ width: 95 }}>
                      {l.grantedTtlSeconds !== undefined ? String(l.grantedTtlSeconds) : '—'}
                    </S.Text>
                    <S.Text variant="mono" size="xs" truncate layout={{ flex: 3, minWidth: 120 }}>
                      {(l.keys ?? []).join(', ') || '—'}
                    </S.Text>
                    {canRevokeLease && (
                      <S.Box layout={{ width: 80 }}>
                        <S.Button
                          variant="destructive"
                          size="xs"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            try {
                              await extDriver.revokeLease!(l.id);
                              onNotify('success', `Revoked lease ${l.id}`);
                              await loadLeases();
                            } catch (err) {
                              onNotify('error', err instanceof Error ? err.message : String(err));
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          {'Revoke'}
                        </S.Button>
                      </S.Box>
                    )}
                  </S.Stack>
                ))}
                {leases.length === 0 && (
                  <S.Box layout={{ p: 16 }}>
                    <S.Text variant="caption" tone="muted" size="sm">
                      {'No active leases.'}
                    </S.Text>
                  </S.Box>
                )}
              </S.Stack>
            </S.Box>
          </S.Stack>
        </S.ScrollArea>
      )}

      {subTab === 'watch' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <S.Stack direction="row" align="center" gap={8} wrap>
              <S.Stack direction="row" align="center" gap={6}>
                <S.Text variant="h3" size="sm" weight="semibold">
                  {'Prefix Watch / Poll'}
                </S.Text>
                {watchRunning && <StatusDot tone="success" size={7} />}
              </S.Stack>
              <S.Input
                size="xs"
                placeholder="/prefix/"
                value={watchPrefix}
                onChange={setWatchPrefix}
                layout={{ width: 220 }}
              />
              <S.Button
                variant={watchRunning ? 'destructive' : 'primary'}
                size="xs"
                onClick={() => {
                  if (!watchRunning) watchSnapRef.current = new Map();
                  setWatchRunning((v) => !v);
                }}
              >
                {watchRunning ? 'Stop Watch' : 'Start Watch'}
              </S.Button>
              <S.Button variant="ghost" size="xs" onClick={() => setWatchEvents([])}>
                {t('Clear')}
              </S.Button>
            </S.Stack>

            {watchEvents.length === 0 ? (
              <EmptyBox
                icon="eye"
                title={
                  watchRunning
                    ? 'Polling prefix every 3s for PUT / MODIFY / DELETE changes...'
                    : 'Start watch to track key changes.'
                }
              />
            ) : (
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Stack direction="col">
                  <S.Stack
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                  >
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 90 }}>
                      {'Time'}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 80 }}>
                      {'Event'}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2, minWidth: 120 }}>
                      {'Key'}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 3, minWidth: 120 }}>
                      {'Value'}
                    </S.Text>
                  </S.Stack>
                  {watchEvents.map((ev, i) => (
                    <S.Stack
                      key={`${ev.ts}-${ev.key}-${i}`}
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{ px: 10, py: 6, border: 'bottom' }}
                    >
                      <S.Text variant="mono" size="xs" tone="muted" layout={{ width: 90 }}>
                        {new Date(ev.ts).toLocaleTimeString()}
                      </S.Text>
                      <S.Box layout={{ width: 80 }}>
                        <S.Badge tone={ev.kind === 'DELETE' ? 'danger' : 'success'} variant="soft" size="xs">
                          {ev.kind}
                        </S.Badge>
                      </S.Box>
                      <S.Text variant="mono" size="xs" truncate layout={{ flex: 2, minWidth: 120 }}>
                        {ev.key}
                      </S.Text>
                      <S.Text variant="mono" size="xs" tone="muted" truncate layout={{ flex: 3, minWidth: 120 }}>
                        {ev.value ?? '—'}
                      </S.Text>
                    </S.Stack>
                  ))}
                </S.Stack>
              </S.Box>
            )}
          </S.Stack>
        </S.ScrollArea>
      )}

      {subTab === 'rbac' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={12} layout={{ p: 12 }}>
            <SectionHeader
              title={`etcd RBAC (${rbacData.users.length} users · ${rbacData.roles.length} roles)`}
              actions={
                <S.Button variant="secondary" size="xs" disabled={busy} onClick={() => void loadRbac()}>
                  {t('Refresh')}
                </S.Button>
              }
            />

            <S.Box surface="card" border="all" radius="none" layout={{ p: 12 }}>
              <S.Stack direction="col" gap={8}>
                <S.Text variant="h3" size="sm" weight="semibold">
                  {'Users'}
                </S.Text>
                <S.Stack direction="row" align="center" gap={6} wrap>
                  {rbacData.users.map((u) => (
                    <S.Stack
                      key={u}
                      direction="row"
                      align="center"
                      gap={4}
                      layout={{ px: 8, py: 3, surface: 'subtle', border: 'all', radius: 'none' }}
                    >
                      <S.Text variant="mono" size="xs">
                        {u}
                      </S.Text>
                      {!readOnly && extDriver.manageEtcdRbac && (
                        <S.Button
                          variant="ghost"
                          size="xs"
                          title={`Delete user ${u}`}
                          onClick={async () => {
                            setBusy(true);
                            try {
                              await extDriver.manageEtcdRbac!('user_delete', u);
                              await loadRbac();
                            } catch (err) {
                              onNotify('error', err instanceof Error ? err.message : String(err));
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          <Icon name="x" size={11} />
                        </S.Button>
                      )}
                    </S.Stack>
                  ))}
                </S.Stack>
                {!readOnly && extDriver.manageEtcdRbac && (
                  <S.Stack direction="row" align="center" gap={6} wrap>
                    <S.Input
                      size="xs"
                      placeholder="username"
                      value={rbacNewUser}
                      onChange={setRbacNewUser}
                      layout={{ width: 160 }}
                    />
                    <S.Input
                      type="password"
                      size="xs"
                      placeholder="password"
                      value={rbacNewPass}
                      onChange={setRbacNewPass}
                      layout={{ width: 160 }}
                    />
                    <S.Button
                      variant="primary"
                      size="xs"
                      disabled={busy || !rbacNewUser.trim()}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await extDriver.manageEtcdRbac!('user_add', rbacNewUser.trim(), rbacNewPass);
                          setRbacNewUser('');
                          setRbacNewPass('');
                          await loadRbac();
                        } catch (err) {
                          onNotify('error', err instanceof Error ? err.message : String(err));
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      {'Add User'}
                    </S.Button>
                  </S.Stack>
                )}
              </S.Stack>
            </S.Box>

            <S.Box surface="card" border="all" radius="none" layout={{ p: 12 }}>
              <S.Stack direction="col" gap={8}>
                <S.Text variant="h3" size="sm" weight="semibold">
                  {'Roles'}
                </S.Text>
                <S.Stack direction="row" align="center" gap={6} wrap>
                  {rbacData.roles.map((r) => (
                    <S.Stack
                      key={r}
                      direction="row"
                      align="center"
                      gap={4}
                      layout={{ px: 8, py: 3, surface: 'subtle', border: 'all', radius: 'none' }}
                    >
                      <S.Text variant="mono" size="xs">
                        {r}
                      </S.Text>
                      {!readOnly && extDriver.manageEtcdRbac && (
                        <S.Button
                          variant="ghost"
                          size="xs"
                          title={`Delete role ${r}`}
                          onClick={async () => {
                            setBusy(true);
                            try {
                              await extDriver.manageEtcdRbac!('role_delete', r);
                              await loadRbac();
                            } catch (err) {
                              onNotify('error', err instanceof Error ? err.message : String(err));
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          <Icon name="x" size={11} />
                        </S.Button>
                      )}
                    </S.Stack>
                  ))}
                </S.Stack>
                {!readOnly && extDriver.manageEtcdRbac && (
                  <S.Stack direction="row" align="center" gap={6} wrap>
                    <S.Input
                      size="xs"
                      placeholder="role name"
                      value={rbacNewRole}
                      onChange={setRbacNewRole}
                      layout={{ width: 180 }}
                    />
                    <S.Button
                      variant="primary"
                      size="xs"
                      disabled={busy || !rbacNewRole.trim()}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await extDriver.manageEtcdRbac!('role_add', rbacNewRole.trim());
                          setRbacNewRole('');
                          await loadRbac();
                        } catch (err) {
                          onNotify('error', err instanceof Error ? err.message : String(err));
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      {'Add Role'}
                    </S.Button>
                  </S.Stack>
                )}
              </S.Stack>
            </S.Box>
          </S.Stack>
        </S.ScrollArea>
      )}

      {subTab === 'services' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <SectionHeader
              title="Services"
              count={services.length}
              actions={
                <S.Button variant="secondary" size="xs" disabled={busy} onClick={() => void loadServices()}>
                  {t('Refresh')}
                </S.Button>
              }
            />
            <S.Box surface="card" border="all" radius="none" overflow="hidden">
              <S.Table
                compact
                striped
                columns={[
                  { key: 'name', label: 'Service' },
                  { key: 'scope', label: 'Namespace / Group' },
                  { key: 'tags', label: 'Tags' },
                  { key: 'status', label: 'Status' },
                ]}
                rows={services.map((s) => ({
                  name: s.name,
                  scope: [s.namespace, s.group].filter(Boolean).join(' / ') || '—',
                  tags: (s.tags ?? []).join(', ') || '—',
                  status: s.status || 'active',
                }))}
              />
            </S.Box>
          </S.Stack>
        </S.ScrollArea>
      )}

      {subTab === 'health' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <SectionHeader
              title="Consul Health Checks"
              count={healthChecks.length}
              actions={
                <S.Button variant="secondary" size="xs" disabled={busy} onClick={() => void loadHealthChecks()}>
                  {t('Refresh')}
                </S.Button>
              }
            />
            <S.Box surface="card" border="all" radius="none" overflow="hidden">
              <S.Stack direction="col">
                <S.Stack
                  direction="row"
                  align="center"
                  gap={8}
                  layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                >
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2, minWidth: 100 }}>
                    {'Check'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 90 }}>
                    {'Status'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1, minWidth: 90 }}>
                    {'Service'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1, minWidth: 90 }}>
                    {'Node'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 3, minWidth: 120 }}>
                    {'Output'}
                  </S.Text>
                </S.Stack>
                {healthChecks.map((c) => (
                  <S.Stack
                    key={`${c.node}:${c.checkId}`}
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, border: 'bottom' }}
                  >
                    <S.Text variant="mono" size="xs" weight="semibold" truncate layout={{ flex: 2, minWidth: 100 }}>
                      {c.name}
                    </S.Text>
                    <S.Box layout={{ width: 90 }}>
                      <S.Badge
                        tone={
                          c.status === 'passing'
                            ? 'success'
                            : c.status === 'warning'
                              ? 'warning'
                              : 'danger'
                        }
                        variant="soft"
                        size="xs"
                      >
                        {c.status}
                      </S.Badge>
                    </S.Box>
                    <S.Text variant="mono" size="xs" truncate layout={{ flex: 1, minWidth: 90 }}>
                      {c.serviceName || '—'}
                    </S.Text>
                    <S.Text variant="mono" size="xs" truncate layout={{ flex: 1, minWidth: 90 }}>
                      {c.node}
                    </S.Text>
                    <S.Text variant="mono" size="xs" tone="muted" truncate layout={{ flex: 3, minWidth: 120 }}>
                      {c.output || '—'}
                    </S.Text>
                  </S.Stack>
                ))}
                {healthChecks.length === 0 && (
                  <S.Box layout={{ p: 16 }}>
                    <S.Text variant="caption" tone="muted" size="sm">
                      {'No health checks reported.'}
                    </S.Text>
                  </S.Box>
                )}
              </S.Stack>
            </S.Box>
          </S.Stack>
        </S.ScrollArea>
      )}

      {subTab === 'sessions' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <SectionHeader
              title="Consul Sessions"
              count={sessions.length}
              actions={
                <S.Button variant="secondary" size="xs" disabled={busy} onClick={() => void loadSessions()}>
                  {t('Refresh')}
                </S.Button>
              }
            />
            <S.Box surface="card" border="all" radius="none" overflow="hidden">
              <S.Stack direction="col">
                <S.Stack
                  direction="row"
                  align="center"
                  gap={8}
                  layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                >
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2, minWidth: 110 }}>
                    {'ID'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1, minWidth: 90 }}>
                    {'Name'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1, minWidth: 90 }}>
                    {'Node'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 90 }}>
                    {'Behavior'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 70 }}>
                    {'TTL'}
                  </S.Text>
                  {canDestroySession && (
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 80 }}>
                      {'Action'}
                    </S.Text>
                  )}
                </S.Stack>
                {sessions.map((s) => (
                  <S.Stack
                    key={s.id}
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, border: 'bottom' }}
                  >
                    <S.Text variant="mono" size="xs" truncate layout={{ flex: 2, minWidth: 110 }}>
                      {s.id}
                    </S.Text>
                    <S.Text variant="mono" size="xs" truncate layout={{ flex: 1, minWidth: 90 }}>
                      {s.name || '—'}
                    </S.Text>
                    <S.Text variant="mono" size="xs" truncate layout={{ flex: 1, minWidth: 90 }}>
                      {s.node || '—'}
                    </S.Text>
                    <S.Text variant="mono" size="xs" layout={{ width: 90 }}>
                      {s.behavior || '—'}
                    </S.Text>
                    <S.Text variant="mono" size="xs" layout={{ width: 70 }}>
                      {s.ttl || '—'}
                    </S.Text>
                    {canDestroySession && (
                      <S.Box layout={{ width: 80 }}>
                        <S.Button
                          variant="destructive"
                          size="xs"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            try {
                              await extDriver.destroyConsulSession!(s.id);
                              onNotify('success', `Destroyed session ${s.id}`);
                              await loadSessions();
                            } catch (err) {
                              onNotify('error', err instanceof Error ? err.message : String(err));
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          {'Destroy'}
                        </S.Button>
                      </S.Box>
                    )}
                  </S.Stack>
                ))}
                {sessions.length === 0 && (
                  <S.Box layout={{ p: 16 }}>
                    <S.Text variant="caption" tone="muted" size="sm">
                      {'No active sessions.'}
                    </S.Text>
                  </S.Box>
                )}
              </S.Stack>
            </S.Box>
          </S.Stack>
        </S.ScrollArea>
      )}

      {subTab === 'acl' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <SectionHeader
              title="Consul ACL & Cluster Overview"
              actions={
                <S.Button variant="secondary" size="xs" disabled={busy} onClick={() => void loadAclOverview()}>
                  {t('Refresh')}
                </S.Button>
              }
            />
            {aclOverview?.note && (
              <StatusBanner tone="warning" message={aclOverview.note} />
            )}
            <CodeBlock
              code={JSON.stringify({ clusterStatus, acl: aclOverview }, null, 2)}
              maxHeight={420}
            />
          </S.Stack>
        </S.ScrollArea>
      )}

      {subTab === 'history' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <SectionHeader
              title={
                tab.selectedEntry
                  ? `Config History & Diff: ${tab.selectedEntry.key}`
                  : 'Select a config in Keys tab first to view history'
              }
              actions={
                <S.Button
                  variant="secondary"
                  size="xs"
                  disabled={busy || !tab.selectedEntry}
                  onClick={() => void loadConfigHistory()}
                >
                  {t('Refresh')}
                </S.Button>
              }
            />
            {historyEntries.length > 0 && (
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Stack direction="col">
                  <S.Stack
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                  >
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1, minWidth: 80 }}>
                      {'ID'}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 70 }}>
                      {'Op'}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2, minWidth: 120 }}>
                      {'Updated'}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2, minWidth: 120 }}>
                      {'MD5'}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 88 }}>
                      {'Diff'}
                    </S.Text>
                  </S.Stack>
                  {historyEntries.map((h) => (
                    <S.Stack
                      key={h.id}
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{ px: 10, py: 7, border: 'bottom' }}
                    >
                      <S.Text variant="mono" size="xs" truncate layout={{ flex: 1, minWidth: 80 }}>
                        {h.id}
                      </S.Text>
                      <S.Text variant="mono" size="xs" layout={{ width: 70 }}>
                        {h.opType || '—'}
                      </S.Text>
                      <S.Text variant="mono" size="xs" tone="muted" truncate layout={{ flex: 2, minWidth: 120 }}>
                        {h.updatedAt || '—'}
                      </S.Text>
                      <S.Text variant="mono" size="xs" tone="muted" truncate layout={{ flex: 2, minWidth: 120 }}>
                        {h.md5 || '—'}
                      </S.Text>
                      <S.Box layout={{ width: 88 }}>
                        <S.Button
                          variant={diffHistoryId === h.id ? 'primary' : 'ghost'}
                          size="xs"
                          onClick={() => setDiffHistoryId(h.id)}
                        >
                          {'Compare'}
                        </S.Button>
                      </S.Box>
                    </S.Stack>
                  ))}
                </S.Stack>
              </S.Box>
            )}
            {diffLines.length > 0 && (
              <CodeBlock
                code={diffLines
                  .map((l) => `${l.kind === 'add' ? '+' : l.kind === 'remove' ? '-' : ' '} ${l.text}`)
                  .join('\n')}
                maxHeight={340}
              />
            )}
          </S.Stack>
        </S.ScrollArea>
      )}

      {subTab === 'search_replace' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <S.Stack direction="row" align="center" gap={6} wrap>
              <S.Input
                size="xs"
                placeholder="Find in config content..."
                value={contentFind}
                onChange={setContentFind}
                layout={{ width: 220 }}
              />
              <S.Input
                size="xs"
                placeholder="Replace with..."
                value={contentReplace}
                onChange={setContentReplace}
                layout={{ width: 220 }}
              />
              <S.Badge tone="primary" variant="soft" size="xs">
                {`${contentSearchMatches.length} matched`}
              </S.Badge>
              {!readOnly && (
                <S.Button
                  variant="primary"
                  size="xs"
                  disabled={busy || !contentFind.trim() || contentSearchMatches.length === 0}
                  onClick={() => void handleNacosReplaceAll()}
                >
                  {'Replace All'}
                </S.Button>
              )}
            </S.Stack>
            <S.Box surface="card" border="all" radius="none" overflow="hidden">
              <S.Table
                compact
                striped
                columns={[
                  { key: 'key', label: 'Data ID' },
                  { key: 'group', label: 'Group' },
                  { key: 'preview', label: 'Preview' },
                ]}
                rows={contentSearchMatches.map((m) => ({
                  key: m.key,
                  group: m.group || 'DEFAULT_GROUP',
                  preview: m.value.slice(0, 120),
                }))}
              />
            </S.Box>
          </S.Stack>
        </S.ScrollArea>
      )}

      {subTab === 'namespaces' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
            <SectionHeader
              title="Nacos Namespaces"
              count={namespaces.length}
              actions={
                <S.Button variant="secondary" size="xs" disabled={busy} onClick={() => void loadNamespaces()}>
                  {t('Refresh')}
                </S.Button>
              }
            />
            <S.Box surface="card" border="all" radius="none" overflow="hidden">
              <S.Stack direction="col">
                <S.Stack
                  direction="row"
                  align="center"
                  gap={8}
                  layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                >
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2, minWidth: 110 }}>
                    {'ID'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2, minWidth: 110 }}>
                    {'Name'}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 80 }}>
                    {'Configs'}
                  </S.Text>
                  {canDeleteNamespace && (
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 80 }}>
                      {'Action'}
                    </S.Text>
                  )}
                </S.Stack>
                {namespaces.map((ns) => (
                  <S.Stack
                    key={ns.id || 'public'}
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, border: 'bottom' }}
                  >
                    <S.Text variant="mono" size="xs" truncate layout={{ flex: 2, minWidth: 110 }}>
                      {ns.id || '(public)'}
                    </S.Text>
                    <S.Text variant="mono" size="xs" weight="semibold" truncate layout={{ flex: 2, minWidth: 110 }}>
                      {ns.name}
                    </S.Text>
                    <S.Text variant="mono" size="xs" layout={{ width: 80 }}>
                      {ns.count !== undefined ? String(ns.count) : '—'}
                    </S.Text>
                    {canDeleteNamespace && (
                      <S.Box layout={{ width: 80 }}>
                        {ns.id && (
                          <S.Button
                            variant="destructive"
                            size="xs"
                            disabled={busy}
                            onClick={async () => {
                              setBusy(true);
                              try {
                                await extDriver.deleteNamespace!(ns.id);
                                onNotify('success', `Deleted namespace ${ns.name}`);
                                await loadNamespaces();
                              } catch (err) {
                                onNotify('error', err instanceof Error ? err.message : String(err));
                              } finally {
                                setBusy(false);
                              }
                            }}
                          >
                            {'Delete'}
                          </S.Button>
                        )}
                      </S.Box>
                    )}
                  </S.Stack>
                ))}
              </S.Stack>
            </S.Box>

            {!readOnly && extDriver.createNamespace && (
              <S.Stack direction="row" align="center" gap={6} wrap>
                <S.Input
                  size="xs"
                  placeholder="namespaceId"
                  value={newNsId}
                  onChange={setNewNsId}
                  layout={{ width: 150 }}
                />
                <S.Input
                  size="xs"
                  placeholder="display name"
                  value={newNsName}
                  onChange={setNewNsName}
                  layout={{ width: 160 }}
                />
                <S.Input
                  size="xs"
                  placeholder="description"
                  value={newNsDesc}
                  onChange={setNewNsDesc}
                  layout={{ flex: 1, minWidth: 160 }}
                />
                <S.Button
                  variant="primary"
                  size="xs"
                  disabled={busy || !newNsName.trim()}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await extDriver.createNamespace!(newNsId.trim(), newNsName.trim(), newNsDesc.trim());
                      setNewNsId('');
                      setNewNsName('');
                      setNewNsDesc('');
                      onNotify('success', 'Created namespace');
                      await loadNamespaces();
                    } catch (err) {
                      onNotify('error', err instanceof Error ? err.message : String(err));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {'Create Namespace'}
                </S.Button>
              </S.Stack>
            )}
          </S.Stack>
        </S.ScrollArea>
      )}

      <S.Stack
        direction="row"
        align="center"
        gap={10}
        layout={{
          px: 12,
          py: 5,
          flexShrink: 0,
          surface: 'subtle',
          border: 'top',
        }}
      >
        <S.Text variant="mono" size="xs" tone="muted">
          {`${tab.entries.length} keys`}
        </S.Text>
        <Spacer />
        <S.Text variant="mono" size="xs" tone="muted">
          {driver.serverVersion ?? ''}
        </S.Text>
      </S.Stack>
    </S.Stack>
  );
}
