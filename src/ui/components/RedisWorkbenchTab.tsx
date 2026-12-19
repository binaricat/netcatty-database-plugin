/**
 * Redis Specialist Workbench Tab (SDK v2 Semantic):
 * - Sub-tabs: Keys | Server Info (sectioned dashboard + searchable raw INFO) | Pub/Sub (live publish + subscribe)
 *   plus Slowlog, Clients, Live Monitor
 * - DB 0..15 switcher, MATCH filter, SCAN Load More cursor pagination, Tree (:) vs Flat toggle
 * - Structured CRUD + inline editing for all 6 Redis data types:
 *   String (Monaco + Codecs), Hash (inline value edit), List (inline LSET edit), Set, ZSet (inline score edit), Stream (+ Consumer Groups)
 * - Interactive CLI Console with command history navigation
 * - Read-Only Safe Mode enforcement
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { PluginWorkbenchShortcut } from '@netcatty/plugin-sdk/semantic';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../Icon';
import {
  decodeRedisValueCodec,
  parseRedisInfoSections,
  type RedisCommandStatEntry,
  type RedisMonitorSubscription,
  type RedisValueCodec,
  type RedisValueSearchHit,
} from '../../drivers/redisDriver';
import type {
  RedisClientInfo,
  RedisDriver,
  RedisKeyEntry,
  RedisKeyType,
  RedisNamespaceNode,
  RedisSlowlogEntry,
  RedisStreamConsumerInfo,
  RedisStreamEntry,
  RedisStreamGroupInfo,
  RedisStreamPendingEntry,
  RedisSubscription,
} from '../../drivers/types';
import { formatBytes, formatTtl } from '../i18n';
import {
  EmptyBox,
  SectionHeader,
  Spacer,
  StatusDot,
  Toolbar,
} from '../semanticKit';
import type { RedisWorkbenchTabState } from '../types';

type ExtendedRedisDriver = RedisDriver & {
  getCommandStats?: () => Promise<RedisCommandStatEntry[]>;
  searchKeyValues?: (
    keys: readonly RedisKeyEntry[],
    query: string,
    maxCheck?: number,
  ) => Promise<RedisValueSearchHit[]>;
  startMonitor?: (
    onEntry: (line: string, timestamp: number) => void,
  ) => Promise<RedisMonitorSubscription>;
};

type ExtraRedisSubTab = 'slowlog' | 'clients' | 'monitor';

export interface RedisWorkbenchTabProps {
  tab: RedisWorkbenchTabState;
  driver: RedisDriver;
  readOnly?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdateTab: (patch: Partial<RedisWorkbenchTabState>) => void;
  onScan: (opts?: { db?: number; match?: string; append?: boolean }) => Promise<void>;
  onSelectKey: (key: string) => Promise<void>;
  onNotify: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

const TYPE_LABEL: Record<RedisKeyType, string> = {
  string: 'STR',
  hash: 'HASH',
  list: 'LIST',
  set: 'SET',
  zset: 'ZSET',
  stream: 'STREAM',
  none: 'NONE',
  unknown: 'KEY',
};

const TYPE_TONE: Record<RedisKeyType, 'default' | 'muted' | 'primary' | 'success' | 'warning' | 'danger'> = {
  string: 'primary',
  hash: 'success',
  list: 'warning',
  set: 'default',
  zset: 'danger',
  stream: 'primary',
  none: 'muted',
  unknown: 'muted',
};

function isJsonLike(val: string): boolean {
  const s = val.trim();
  return (s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'));
}

export function RedisWorkbenchTab({
  tab,
  driver,
  readOnly = false,
  t,
  onUpdateTab,
  onScan,
  onSelectKey,
  onNotify,
  onShortcut,
}: RedisWorkbenchTabProps) {
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [showNewKey, setShowNewKey] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [newKeyType, setNewKeyType] = useState<'string' | 'hash' | 'list' | 'set' | 'zset' | 'stream'>('string');
  const [newKeyValue, setNewKeyValue] = useState('');
  const [newKeyField, setNewKeyField] = useState('field1');
  const [newKeyScore, setNewKeyScore] = useState('1');
  const [newKeyTtl, setNewKeyTtl] = useState('');

  // Value editing drafts
  const [stringDraft, setStringDraft] = useState<string | null>(null);
  const [ttlDraft, setTtlDraft] = useState('');
  const [renameDraft, setRenameDraft] = useState('');
  const [hashField, setHashField] = useState('');
  const [hashVal, setHashVal] = useState('');
  const [editingHashField, setEditingHashField] = useState<string | null>(null);
  const [editingHashVal, setEditingHashVal] = useState('');
  const [listVal, setListVal] = useState('');
  const [editingListIdx, setEditingListIdx] = useState<number | null>(null);
  const [editingListVal, setEditingListVal] = useState('');
  const [setMember, setSetMember] = useState('');
  const [zsetMember, setZsetMember] = useState('');
  const [zsetScore, setZsetScore] = useState('1');
  const [editingZsetMember, setEditingZsetMember] = useState<string | null>(null);
  const [editingZsetScore, setEditingZsetScore] = useState('');
  const [streamField, setStreamField] = useState('event');
  const [streamVal, setStreamVal] = useState('');
  const [busy, setBusy] = useState(false);

  // Wave C specialist sub-tabs & tools
  const extDriver = driver as ExtendedRedisDriver;
  const [extraSubTab, setExtraSubTab] = useState<ExtraRedisSubTab | null>(null);
  const [keySeparator, setKeySeparator] = useState<string>(':');
  const [customSepMode, setCustomSepMode] = useState(false);

  // Multi-select & Batch Delete / FLUSHDB confirm
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [showBatchPanel, setShowBatchPanel] = useState(false);
  const [batchPattern, setBatchPattern] = useState('');
  const [confirmFlushDb, setConfirmFlushDb] = useState(false);
  const [confirmBatchPattern, setConfirmBatchPattern] = useState(false);

  // Value content search across scanned keys
  const [valueSearchQuery, setValueSearchQuery] = useState('');
  const [valueSearchHits, setValueSearchHits] = useState<RedisValueSearchHit[] | null>(null);
  const [valueSearchLoading, setValueSearchLoading] = useState(false);

  // String Value Codecs (Raw / JSON / Hex / Base64 / Gzip)
  const [valueCodec, setValueCodec] = useState<RedisValueCodec>('raw');
  const [codecPreview, setCodecPreview] = useState<{ text: string; error?: string }>({ text: '' });

  // Stream Consumer Groups / Consumers / Pending
  const [streamGroups, setStreamGroups] = useState<RedisStreamGroupInfo[]>([]);
  const [streamGroupsLoading, setStreamGroupsLoading] = useState(false);
  const [selectedStreamGroup, setSelectedStreamGroup] = useState<string | null>(null);
  const [streamConsumers, setStreamConsumers] = useState<RedisStreamConsumerInfo[]>([]);
  const [streamPending, setStreamPending] = useState<RedisStreamPendingEntry[]>([]);

  // Slowlog panel
  const [slowlogEntries, setSlowlogEntries] = useState<RedisSlowlogEntry[]>([]);
  const [slowlogLoading, setSlowlogLoading] = useState(false);
  const [confirmSlowlogReset, setConfirmSlowlogReset] = useState(false);

  // Connected Clients panel
  const [clientsList, setClientsList] = useState<RedisClientInfo[]>([]);
  const [clientsLoading, setClientsLoading] = useState(false);
  const [clientsFilter, setClientsFilter] = useState('');
  const [confirmKillClientId, setConfirmKillClientId] = useState<string | null>(null);

  // Live Monitor / Command Activity
  const [monitorRunning, setMonitorRunning] = useState(false);
  const [monitorLogs, setMonitorLogs] = useState<Array<{ ts: number; line: string }>>([]);
  const [monitorFilter, setMonitorFilter] = useState('');
  const [commandStats, setCommandStats] = useState<RedisCommandStatEntry[]>([]);
  const monitorRef = useRef<RedisMonitorSubscription | null>(null);

  // CLI command history cursor (-1 = fresh input)
  const [cliHistIdx, setCliHistIdx] = useState(-1);

  // Pub/Sub subscription lifecycle
  const subRef = useRef<RedisSubscription | null>(null);
  const pubsubLogRef = useRef(tab.pubsubLog);
  pubsubLogRef.current = tab.pubsubLog;

  useEffect(() => {
    return () => {
      if (subRef.current) {
        void subRef.current.unsubscribe().catch(() => {});
        subRef.current = null;
      }
      if (monitorRef.current) {
        void monitorRef.current.stop().catch(() => {});
        monitorRef.current = null;
      }
    };
  }, []);

  const keyspaceCounts = useMemo(
    () => new Map((tab.info?.keyspace ?? []).map((k) => [k.db, k.keys])),
    [tab.info],
  );

  const infoSections = useMemo(
    () => (tab.info?.raw ? parseRedisInfoSections(tab.info.raw) : []),
    [tab.info],
  );

  const filteredRawInfo = useMemo(() => {
    if (!tab.info?.sections) return [] as Array<[string, string, string]>;
    const q = (tab.infoFilter || '').trim().toLowerCase();
    const rows: Array<[string, string, string]> = [];
    for (const [sec, kv] of Object.entries(tab.info.sections)) {
      for (const [k, v] of Object.entries(kv)) {
        if (!q || sec.toLowerCase().includes(q) || k.toLowerCase().includes(q) || v.toLowerCase().includes(q)) {
          rows.push([sec, k, v]);
        }
      }
    }
    return rows;
  }, [tab.info, tab.infoFilter]);

  const treeNodes = useMemo(
    () => driver.buildNamespaceTree(tab.keys, keySeparator || ':'),
    [driver, tab.keys, keySeparator],
  );

  const detail = tab.keyDetail;
  const activeStringValue =
    detail?.type === 'string' ? (stringDraft ?? String(detail.value ?? '')) : '';

  useEffect(() => {
    if (detail?.type !== 'string' || valueCodec === 'raw') {
      setCodecPreview({ text: activeStringValue });
      return;
    }
    let cancelled = false;
    void decodeRedisValueCodec(activeStringValue, valueCodec).then((res) => {
      if (!cancelled) setCodecPreview(res);
    });
    return () => {
      cancelled = true;
    };
  }, [detail?.type, activeStringValue, valueCodec]);

  useEffect(() => {
    if (detail?.type !== 'stream' || !driver.getStreamGroups) {
      setStreamGroups([]);
      setSelectedStreamGroup(null);
      setStreamConsumers([]);
      setStreamPending([]);
      return;
    }
    let cancelled = false;
    setStreamGroupsLoading(true);
    void driver
      .getStreamGroups(detail.key)
      .then((groups) => {
        if (!cancelled) {
          setStreamGroups(groups);
          setSelectedStreamGroup(null);
          setStreamConsumers([]);
          setStreamPending([]);
        }
      })
      .catch(() => {
        if (!cancelled) setStreamGroups([]);
      })
      .finally(() => {
        if (!cancelled) setStreamGroupsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detail?.key, detail?.type, driver]);

  const loadSlowlog = async () => {
    if (!driver.getSlowlog) return;
    setSlowlogLoading(true);
    try {
      setSlowlogEntries(await driver.getSlowlog(128));
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSlowlogLoading(false);
    }
  };

  const loadClients = async () => {
    if (!driver.listClients) return;
    setClientsLoading(true);
    try {
      setClientsList(await driver.listClients());
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setClientsLoading(false);
    }
  };

  const loadCommandStats = async () => {
    if (!extDriver.getCommandStats) return;
    try {
      setCommandStats(await extDriver.getCommandStats());
    } catch {
      // optional
    }
  };

  const handleToggleMonitor = async () => {
    if (monitorRef.current) {
      await monitorRef.current.stop().catch(() => {});
      monitorRef.current = null;
      setMonitorRunning(false);
      return;
    }
    if (!extDriver.startMonitor) {
      onNotify('warning', 'MONITOR is not supported by this Redis driver.');
      return;
    }
    setBusy(true);
    try {
      const sub = await extDriver.startMonitor((line, ts) => {
        setMonitorLogs((prev) => [...prev.slice(-299), { ts, line }]);
      });
      monitorRef.current = sub;
      setMonitorRunning(true);
      void loadCommandStats();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleInspectStreamGroup = async (streamKey: string, groupName: string) => {
    setSelectedStreamGroup(groupName);
    try {
      const [consumers, pending] = await Promise.all([
        driver.getStreamConsumers ? driver.getStreamConsumers(streamKey, groupName) : Promise.resolve([]),
        driver.getStreamPending ? driver.getStreamPending(streamKey, groupName, 100) : Promise.resolve([]),
      ]);
      setStreamConsumers(consumers);
      setStreamPending(pending);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleValueContentSearch = async () => {
    const q = valueSearchQuery.trim();
    if (!q) {
      setValueSearchHits(null);
      return;
    }
    if (!extDriver.searchKeyValues) return;
    setValueSearchLoading(true);
    try {
      const hits = await extDriver.searchKeyValues(tab.keys, q, 200);
      setValueSearchHits(hits);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setValueSearchLoading(false);
    }
  };

  const toggleKeySelection = (key: string) => {
    setSelectedKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  const runMutation = async (fn: () => Promise<void>, successMsg: string) => {
    if (readOnly) {
      onNotify('warning', t('Read-only connection: write operation blocked'));
      return;
    }
    setBusy(true);
    try {
      await fn();
      onNotify('success', successMsg);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateKey = async () => {
    const k = newKeyName.trim();
    if (!k) return;
    await runMutation(async () => {
      const ttlNum = newKeyTtl.trim() ? Number(newKeyTtl.trim()) : undefined;
      if (newKeyType === 'string') {
        await driver.setString(k, newKeyValue, ttlNum && ttlNum > 0 ? ttlNum : undefined);
      } else if (newKeyType === 'hash') {
        await driver.setHashField(k, newKeyField.trim() || 'field', newKeyValue);
        if (ttlNum && ttlNum > 0) await driver.setTtl(k, ttlNum);
      } else if (newKeyType === 'list') {
        await driver.pushList(k, newKeyValue || 'item', 'right');
        if (ttlNum && ttlNum > 0) await driver.setTtl(k, ttlNum);
      } else if (newKeyType === 'set') {
        await driver.addSetMembers(k, newKeyValue || 'member');
        if (ttlNum && ttlNum > 0) await driver.setTtl(k, ttlNum);
      } else if (newKeyType === 'zset') {
        await driver.addZSetMember(k, Number(newKeyScore) || 0, newKeyValue || 'member');
        if (ttlNum && ttlNum > 0) await driver.setTtl(k, ttlNum);
      } else if (newKeyType === 'stream') {
        await driver.addStreamEntry(k, { [newKeyField.trim() || 'event']: newKeyValue || 'created' });
        if (ttlNum && ttlNum > 0) await driver.setTtl(k, ttlNum);
      }
      setShowNewKey(false);
      setNewKeyName('');
      setNewKeyValue('');
      setNewKeyTtl('');
      await onScan();
      await onSelectKey(k);
    }, `Created key ${k}`);
  };

  const handleCliSubmit = async () => {
    const cmd = tab.cliInput.trim();
    if (!cmd) return;
    const nextCmdHist = [...(tab.cliCommandHistory ?? []).filter((c) => c !== cmd).slice(-49), cmd];
    setCliHistIdx(-1);
    onUpdateTab({ cliInput: '', cliCommandHistory: nextCmdHist });
    try {
      const res = await driver.executeCli(cmd);
      onUpdateTab({ cliHistory: [...tab.cliHistory.slice(-49), res] });
    } catch (err) {
      onUpdateTab({
        cliHistory: [
          ...tab.cliHistory.slice(-49),
          {
            command: cmd.split(/\s+/)[0] || cmd,
            args: [],
            output: null,
            formatted: err instanceof Error ? err.message : String(err),
            executionMs: 0,
            isError: true,
          },
        ],
      });
    }
  };

  const handleCliHistoryNav = (dir: 'prev' | 'next') => {
    const hist = tab.cliCommandHistory ?? [];
    if (hist.length === 0) return;
    if (dir === 'prev') {
      const nextIdx = cliHistIdx < 0 ? hist.length - 1 : Math.max(0, cliHistIdx - 1);
      setCliHistIdx(nextIdx);
      onUpdateTab({ cliInput: hist[nextIdx] });
    } else {
      if (cliHistIdx < 0) return;
      const nextIdx = cliHistIdx + 1;
      if (nextIdx >= hist.length) {
        setCliHistIdx(-1);
        onUpdateTab({ cliInput: '' });
      } else {
        setCliHistIdx(nextIdx);
        onUpdateTab({ cliInput: hist[nextIdx] });
      }
    }
  };

  const handleToggleSubscribe = async () => {
    if (subRef.current) {
      try {
        await subRef.current.unsubscribe();
      } catch {
        // ignore close errors
      }
      subRef.current = null;
      onUpdateTab({ pubsubSubscribed: [] });
      onNotify('info', t('Unsubscribe'));
      return;
    }
    const channels = tab.pubsubChannel
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (channels.length === 0) return;
    setBusy(true);
    try {
      const sub = await driver.subscribe(channels, (msg) => {
        const nextLog = [...(pubsubLogRef.current ?? []).slice(-199), msg];
        pubsubLogRef.current = nextLog;
        onUpdateTab({ pubsubLog: nextLog });
      });
      subRef.current = sub;
      onUpdateTab({ pubsubSubscribed: sub.channels });
      onNotify('success', `Subscribed to ${sub.channels.join(', ')}`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePublish = async () => {
    const channel = tab.pubsubChannel.split(',')[0]?.trim();
    if (!channel) return;
    await runMutation(async () => {
      const receivers = await driver.publish(channel, tab.pubsubMessage);
      onUpdateTab({ pubsubMessage: '' });
      onNotify('info', `Delivered to ${receivers} subscriber(s)`);
    }, `Published to ${channel}`);
  };

  const handleAddHashField = () => {
    if (!detail || !hashField.trim()) return;
    void runMutation(async () => {
      await driver.setHashField(detail.key, hashField.trim(), hashVal);
      setHashField('');
      setHashVal('');
      await onSelectKey(detail.key);
    }, 'Saved hash field');
  };

  const handlePushList = (side: 'left' | 'right') => {
    if (!detail || !listVal) return;
    void runMutation(async () => {
      await driver.pushList(detail.key, listVal, side);
      setListVal('');
      await onSelectKey(detail.key);
    }, side === 'left' ? 'Prepended to list' : 'Appended to list');
  };

  const handleAddSetMember = () => {
    if (!detail || !setMember) return;
    void runMutation(async () => {
      await driver.addSetMembers(detail.key, setMember);
      setSetMember('');
      await onSelectKey(detail.key);
    }, 'Added member');
  };

  const handleAddZSetMember = () => {
    if (!detail || !zsetMember) return;
    void runMutation(async () => {
      await driver.addZSetMember(detail.key, Number(zsetScore) || 0, zsetMember);
      setZsetMember('');
      await onSelectKey(detail.key);
    }, 'Updated sorted set');
  };

  const handleAddStreamEntry = () => {
    if (!detail || !streamField.trim()) return;
    void runMutation(async () => {
      await driver.addStreamEntry(detail.key, { [streamField.trim()]: streamVal });
      setStreamVal('');
      await onSelectKey(detail.key);
    }, 'Appended stream entry');
  };

  const renderTreeNode = (node: RedisNamespaceNode, depth = 0): React.ReactNode => {
    if (node.isLeaf && node.key) {
      return renderKeyRow(node.key, node.name, depth);
    }
    const open = expandedFolders[node.fullPath] ?? depth === 0;
    return (
      <S.Stack key={`ns:${node.fullPath}`} direction="col" gap={1}>
        <S.Button
          variant="ghost"
          size="xs"
          layout={{ width: '100%', pl: 8 + depth * 14, pr: 6 }}
          onClick={() =>
            setExpandedFolders((prev) => ({ ...prev, [node.fullPath]: !open }))
          }
        >
          <S.Stack direction="row" align="center" gap={5} layout={{ width: '100%', minWidth: 0 }}>
            <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
            <Icon name="folder" size={13} />
            <S.Text variant="body" size="xs" truncate layout={{ flex: 1 }}>
              {node.name}
            </S.Text>
            <S.Badge tone="muted" variant="soft" size="xs">
              {String(node.keyCount)}
            </S.Badge>
          </S.Stack>
        </S.Button>
        {open && node.children.map((ch) => renderTreeNode(ch, depth + 1))}
      </S.Stack>
    );
  };

  const renderKeyRow = (entry: RedisKeyEntry, displayLabel?: string, depth = 0) => {
    const active = tab.selectedKey === entry.key;
    const checked = selectedKeys.includes(entry.key);
    return (
      <S.Stack
        key={entry.key}
        direction="row"
        align="center"
        gap={4}
        layout={{
          pl: 8 + depth * 14,
          pr: 4,
          py: 1,
          surface: active ? 'primary-soft' : 'transparent',
          radius: 'none',
        }}
      >
        {!readOnly && (
          <S.Checkbox
            checked={checked}
            onChange={() => toggleKeySelection(entry.key)}
          />
        )}
        <S.Button
          variant="ghost"
          size="xs"
          active={active}
          title={entry.key}
          layout={{ flex: 1, minWidth: 0 }}
          onClick={() => {
            setStringDraft(null);
            setValueCodec('raw');
            setTtlDraft('');
            setRenameDraft(entry.key);
            setEditingHashField(null);
            setEditingListIdx(null);
            setEditingZsetMember(null);
            void onSelectKey(entry.key);
          }}
        >
          <S.Stack direction="row" align="center" gap={6} layout={{ width: '100%', minWidth: 0 }}>
            <S.Badge tone={TYPE_TONE[entry.type] ?? 'muted'} variant="soft" size="xs">
              {TYPE_LABEL[entry.type] ?? 'KEY'}
            </S.Badge>
            <S.Text variant="mono" size="xs" truncate layout={{ flex: 1 }}>
              {displayLabel ?? entry.key}
            </S.Text>
            {entry.ttlMs !== -1 && (
              <S.Badge tone="muted" variant="outline" size="xs">
                {formatTtl(entry.ttlMs)}
              </S.Badge>
            )}
          </S.Stack>
        </S.Button>
      </S.Stack>
    );
  };

  const activeSubTab: 'keys' | 'info' | 'pubsub' | ExtraRedisSubTab = extraSubTab ?? (tab.activeSubTab || 'keys');

  const filteredClients = useMemo(() => {
    const q = clientsFilter.trim().toLowerCase();
    if (!q) return clientsList;
    return clientsList.filter(
      (c) =>
        c.id.toLowerCase().includes(q) ||
        c.addr.toLowerCase().includes(q) ||
        (c.name ?? '').toLowerCase().includes(q) ||
        (c.cmd ?? '').toLowerCase().includes(q),
    );
  }, [clientsList, clientsFilter]);

  const filteredMonitorLogs = useMemo(() => {
    const q = monitorFilter.trim().toLowerCase();
    if (!q) return monitorLogs;
    return monitorLogs.filter((m) => m.line.toLowerCase().includes(q));
  }, [monitorLogs, monitorFilter]);

  const dbOptions = useMemo(
    () =>
      Array.from({ length: 16 }, (_, i) => {
        const cnt = keyspaceCounts.get(i);
        return {
          value: String(i),
          label: cnt !== undefined ? `DB ${i} (${cnt})` : `DB ${i}`,
        };
      }),
    [keyspaceCounts],
  );

  const separatorOptions = useMemo(
    () => [
      { value: ':', label: 'Sep :' },
      { value: '/', label: 'Sep /' },
      { value: '.', label: 'Sep .' },
      { value: '__custom__', label: 'Custom...' },
    ],
    [],
  );

  const keyTypeOptions = useMemo(
    () => [
      { value: 'string', label: 'STRING' },
      { value: 'hash', label: 'HASH' },
      { value: 'list', label: 'LIST' },
      { value: 'set', label: 'SET' },
      { value: 'zset', label: 'ZSET' },
      { value: 'stream', label: 'STREAM' },
    ],
    [],
  );

  return (
    <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}>
      {/* Top Toolbar */}
      <Toolbar wrap px={10} py={6} gap={8}>
        <S.Stack
          direction="row"
          align="center"
          gap={2}
          layout={{ p: 2, surface: 'muted', border: 'all', radius: 'none' }}
        >
          <S.Button
            variant="ghost"
            size="xs"
            active={activeSubTab === 'keys'}
            onClick={() => {
              setExtraSubTab(null);
              onUpdateTab({ activeSubTab: 'keys' });
            }}
          >
            {t('Keys')}
          </S.Button>
          <S.Button
            variant="ghost"
            size="xs"
            active={activeSubTab === 'info'}
            onClick={() => {
              setExtraSubTab(null);
              onUpdateTab({ activeSubTab: 'info' });
            }}
          >
            {t('Server Info')}
          </S.Button>
          <S.Button
            variant="ghost"
            size="xs"
            active={activeSubTab === 'pubsub'}
            onClick={() => {
              setExtraSubTab(null);
              onUpdateTab({ activeSubTab: 'pubsub' });
            }}
          >
            <S.Stack direction="row" align="center" gap={4}>
              <S.Text variant="body" size="xs">{t('Pub/Sub')}</S.Text>
              {tab.pubsubSubscribed.length > 0 && (
                <S.Badge tone="success" variant="soft" size="xs">
                  {String(tab.pubsubSubscribed.length)}
                </S.Badge>
              )}
            </S.Stack>
          </S.Button>
          {driver.getSlowlog && (
            <S.Button
              variant="ghost"
              size="xs"
              active={activeSubTab === 'slowlog'}
              onClick={() => {
                setExtraSubTab('slowlog');
                void loadSlowlog();
              }}
            >
              Slowlog
            </S.Button>
          )}
          {driver.listClients && (
            <S.Button
              variant="ghost"
              size="xs"
              active={activeSubTab === 'clients'}
              onClick={() => {
                setExtraSubTab('clients');
                void loadClients();
              }}
            >
              Clients
            </S.Button>
          )}
          {extDriver.startMonitor && (
            <S.Button
              variant="ghost"
              size="xs"
              active={activeSubTab === 'monitor'}
              onClick={() => {
                setExtraSubTab('monitor');
                void loadCommandStats();
              }}
            >
              <S.Stack direction="row" align="center" gap={5}>
                <S.Text variant="body" size="xs">Monitor</S.Text>
                {monitorRunning && <StatusDot tone="success" size={6} />}
              </S.Stack>
            </S.Button>
          )}
        </S.Stack>

        {activeSubTab === 'keys' && (
          <S.Stack direction="row" align="center" gap={6} wrap>
            <S.Select
              size="xs"
              value={String(tab.db)}
              options={dbOptions}
              layout={{ width: 108 }}
              onChange={(val) => {
                setSelectedKeys([]);
                setValueSearchHits(null);
                void onScan({ db: Number(val) });
              }}
            />
            <S.Input
              size="xs"
              type="search"
              placeholder="MATCH *"
              value={tab.matchPattern}
              layout={{ width: 150 }}
              onChange={(val) => onUpdateTab({ matchPattern: val })}
              onSubmit={(val) => void onScan({ match: val })}
            />
            <S.Button
              variant="secondary"
              size="xs"
              disabled={tab.loading}
              onClick={() => void onScan({ match: tab.matchPattern })}
            >
              <Icon name="search" size={12} />
              Scan
            </S.Button>

            <S.Stack
              direction="row"
              align="center"
              gap={2}
              layout={{ p: 2, surface: 'muted', border: 'all', radius: 'none' }}
            >
              <S.Button
                variant="ghost"
                size="xs"
                active={tab.viewMode === 'tree'}
                onClick={() => onUpdateTab({ viewMode: 'tree' })}
              >
                {t('Tree')}
              </S.Button>
              <S.Button
                variant="ghost"
                size="xs"
                active={tab.viewMode === 'flat'}
                onClick={() => onUpdateTab({ viewMode: 'flat' })}
              >
                {t('Flat')}
              </S.Button>
            </S.Stack>

            {tab.viewMode === 'tree' && (
              <S.Stack direction="row" align="center" gap={4}>
                <S.Select
                  size="xs"
                  value={customSepMode ? '__custom__' : keySeparator}
                  options={separatorOptions}
                  layout={{ width: 92 }}
                  onChange={(val) => {
                    if (val === '__custom__') {
                      setCustomSepMode(true);
                    } else {
                      setCustomSepMode(false);
                      setKeySeparator(val);
                    }
                  }}
                />
                {customSepMode && (
                  <S.Input
                    size="xs"
                    placeholder="sep"
                    value={keySeparator}
                    layout={{ width: 52 }}
                    onChange={(val) => setKeySeparator(val)}
                  />
                )}
              </S.Stack>
            )}
          </S.Stack>
        )}

        <Spacer />

        <S.Stack direction="row" align="center" gap={6}>
          {readOnly && (
            <S.Badge tone="warning" variant="soft" size="xs">
              {t('Read-Only')}
            </S.Badge>
          )}
          {activeSubTab === 'keys' && !readOnly && (
            <>
              <S.Button
                variant="primary"
                size="xs"
                onClick={() => setShowNewKey((v) => !v)}
              >
                {`+ ${t('New Key')}`}
              </S.Button>
              <S.Button
                variant={showBatchPanel ? 'secondary' : 'ghost'}
                size="xs"
                active={showBatchPanel}
                onClick={() => {
                  setShowBatchPanel((v) => !v);
                  setConfirmFlushDb(false);
                  setConfirmBatchPattern(false);
                }}
              >
                <S.Stack direction="row" align="center" gap={4}>
                  <S.Text variant="body" size="xs">Batch / Flush</S.Text>
                  {selectedKeys.length > 0 && (
                    <S.Badge tone="primary" variant="soft" size="xs">
                      {String(selectedKeys.length)}
                    </S.Badge>
                  )}
                </S.Stack>
              </S.Button>
            </>
          )}
          <S.Button
            variant={tab.showCli ? 'secondary' : 'ghost'}
            size="xs"
            active={tab.showCli}
            onClick={() => onUpdateTab({ showCli: !tab.showCli })}
          >
            <Icon name="file-code" size={12} />
            {t('CLI Console')}
          </S.Button>
          <S.Button
            variant="ghost"
            size="xs"
            title={t('Refresh')}
            disabled={tab.loading}
            onClick={() => {
              if (activeSubTab === 'slowlog') void loadSlowlog();
              else if (activeSubTab === 'clients') void loadClients();
              else if (activeSubTab === 'monitor') void loadCommandStats();
              else void onScan();
            }}
          >
            <Icon name={tab.loading ? 'loader' : 'refresh'} size={13} />
          </S.Button>
        </S.Stack>
      </Toolbar>

      {/* Batch Delete / FLUSHDB Bar */}
      {showBatchPanel && activeSubTab === 'keys' && !readOnly && (
        <Toolbar wrap px={10} py={6} gap={8} subtle>
          {selectedKeys.length > 0 && (
            <S.Stack direction="row" align="center" gap={6}>
              <S.Badge tone="primary" variant="soft" size="xs">
                {`${selectedKeys.length} selected`}
              </S.Badge>
              <S.Button
                variant="destructive"
                size="xs"
                disabled={busy}
                onClick={() =>
                  void runMutation(async () => {
                    const count = await driver.deleteKeys(selectedKeys);
                    if (tab.selectedKey && selectedKeys.includes(tab.selectedKey)) {
                      onUpdateTab({ selectedKey: null, keyDetail: null });
                    }
                    setSelectedKeys([]);
                    await onScan();
                    onNotify('info', `Deleted ${count} selected key(s)`);
                  }, 'Batch deleted selected keys')
                }
              >
                {`Delete Selected (${selectedKeys.length})`}
              </S.Button>
              <S.Button
                variant="ghost"
                size="xs"
                onClick={() => setSelectedKeys([])}
              >
                Clear Selection
              </S.Button>
            </S.Stack>
          )}

          {driver.batchDeleteByPattern && (
            <S.Stack direction="row" align="center" gap={6}>
              <S.Input
                size="xs"
                placeholder="Delete pattern (e.g. cache:*)"
                value={batchPattern}
                layout={{ width: 210 }}
                onChange={(val) => {
                  setBatchPattern(val);
                  setConfirmBatchPattern(false);
                }}
              />
              {!confirmBatchPattern ? (
                <S.Button
                  variant="outline"
                  size="xs"
                  disabled={busy || !batchPattern.trim()}
                  onClick={() => setConfirmBatchPattern(true)}
                >
                  Delete Pattern
                </S.Button>
              ) : (
                <>
                  <S.Button
                    variant="destructive"
                    size="xs"
                    disabled={busy}
                    onClick={() =>
                      void runMutation(async () => {
                        const deleted = await driver.batchDeleteByPattern!(batchPattern.trim());
                        setConfirmBatchPattern(false);
                        setBatchPattern('');
                        setSelectedKeys([]);
                        onUpdateTab({ selectedKey: null, keyDetail: null });
                        await onScan();
                        onNotify('info', `Deleted ${deleted} matching key(s)`);
                      }, 'Batch deleted pattern')
                    }
                  >
                    {`Confirm DEL ${batchPattern.trim()}`}
                  </S.Button>
                  <S.Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setConfirmBatchPattern(false)}
                  >
                    {t('Cancel')}
                  </S.Button>
                </>
              )}
            </S.Stack>
          )}

          <Spacer />

          {driver.flushDb && (
            !confirmFlushDb ? (
              <S.Button
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => setConfirmFlushDb(true)}
              >
                <S.Text variant="body" size="xs" tone="danger">
                  {`FLUSHDB (db${tab.db})`}
                </S.Text>
              </S.Button>
            ) : (
              <S.Stack direction="row" align="center" gap={6}>
                <S.Button
                  variant="destructive"
                  size="xs"
                  disabled={busy}
                  onClick={() =>
                    void runMutation(async () => {
                      await driver.flushDb!();
                      setConfirmFlushDb(false);
                      setSelectedKeys([]);
                      onUpdateTab({ selectedKey: null, keyDetail: null });
                      await onScan();
                    }, `Flushed DB ${tab.db}`)
                  }
                >
                  {`Confirm FLUSHDB db${tab.db}`}
                </S.Button>
                <S.Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setConfirmFlushDb(false)}
                >
                  {t('Cancel')}
                </S.Button>
              </S.Stack>
            )
          )}
        </Toolbar>
      )}

      {/* Inline New Key Form */}
      {showNewKey && activeSubTab === 'keys' && !readOnly && (
        <Toolbar wrap px={10} py={6} gap={6} subtle>
          <S.Select
            size="xs"
            value={newKeyType}
            options={keyTypeOptions}
            layout={{ width: 96 }}
            onChange={(val) => setNewKeyType(val as typeof newKeyType)}
          />
          <S.Input
            size="xs"
            placeholder="namespace:key"
            value={newKeyName}
            layout={{ width: 170 }}
            onChange={(val) => setNewKeyName(val)}
            onSubmit={() => void handleCreateKey()}
          />
          {(newKeyType === 'hash' || newKeyType === 'stream') && (
            <S.Input
              size="xs"
              placeholder="field"
              value={newKeyField}
              layout={{ width: 110 }}
              onChange={(val) => setNewKeyField(val)}
              onSubmit={() => void handleCreateKey()}
            />
          )}
          {newKeyType === 'zset' && (
            <S.Input
              size="xs"
              type="number"
              placeholder="score"
              value={newKeyScore}
              layout={{ width: 76 }}
              onChange={(val) => setNewKeyScore(val)}
              onSubmit={() => void handleCreateKey()}
            />
          )}
          <S.Input
            size="xs"
            placeholder="value"
            value={newKeyValue}
            layout={{ flex: 1, minWidth: 140 }}
            onChange={(val) => setNewKeyValue(val)}
            onSubmit={() => void handleCreateKey()}
          />
          <S.Input
            size="xs"
            type="number"
            placeholder="TTL (s)"
            value={newKeyTtl}
            layout={{ width: 82 }}
            onChange={(val) => setNewKeyTtl(val)}
            onSubmit={() => void handleCreateKey()}
          />
          <S.Button
            variant="primary"
            size="xs"
            disabled={busy || !newKeyName.trim()}
            onClick={() => void handleCreateKey()}
          >
            {t('Create')}
          </S.Button>
          <S.Button
            variant="ghost"
            size="xs"
            onClick={() => setShowNewKey(false)}
          >
            {t('Cancel')}
          </S.Button>
        </Toolbar>
      )}

      {/* Main Content Area by Sub-tab */}
      {activeSubTab === 'info' ? (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          {!tab.info ? (
            <EmptyBox icon="loader" title={t('Loading...')} />
          ) : (
            <S.Stack direction="col" gap={12} layout={{ p: 14 }}>
              <S.Grid columns={3} gap={10}>
                {infoSections.map((sec) => (
                  <S.Card key={sec.id} padding={12}>
                    <S.Stack direction="col" gap={8}>
                      <S.Text variant="h3" size="sm" weight="semibold">
                        {sec.title}
                      </S.Text>
                      <S.Stack direction="col" gap={4}>
                        {sec.metrics.map((m) => (
                          <S.Stack
                            key={m.key}
                            direction="row"
                            align="center"
                            justify="between"
                            gap={8}
                          >
                            <S.Text variant="caption" tone="muted" size="xs" truncate>
                              {m.label}
                            </S.Text>
                            <S.Text variant="mono" size="xs" weight="semibold" selectable>
                              {m.value}
                            </S.Text>
                          </S.Stack>
                        ))}
                      </S.Stack>
                    </S.Stack>
                  </S.Card>
                ))}
              </S.Grid>

              <S.Card padding={12}>
                <S.Stack direction="col" gap={10}>
                  <SectionHeader
                    title="Raw INFO"
                    count={filteredRawInfo.length}
                    actions={
                      <S.Input
                        size="xs"
                        type="search"
                        placeholder={t('Filter INFO keys...')}
                        value={tab.infoFilter || ''}
                        layout={{ width: 220 }}
                        onChange={(val) => onUpdateTab({ infoFilter: val })}
                      />
                    }
                  />
                  <S.Box surface="card" border="all" radius="none" overflow="hidden">
                    <S.Table
                      compact
                      striped
                      columns={[
                        { key: 'section', label: 'Section' },
                        { key: 'key', label: 'Key' },
                        { key: 'value', label: 'Value' },
                      ]}
                      rows={filteredRawInfo.slice(0, 200).map(([sec, k, v]) => ({
                        section: sec,
                        key: k,
                        value: v,
                      }))}
                    />
                  </S.Box>
                </S.Stack>
              </S.Card>
            </S.Stack>
          )}
        </S.ScrollArea>
      ) : activeSubTab === 'pubsub' ? (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={12} layout={{ p: 14 }}>
            <S.Grid columns={readOnly ? 1 : 2} gap={10}>
              <S.Card padding={12}>
                <S.Stack direction="col" gap={8}>
                  <S.Text variant="h3" size="sm" weight="semibold">
                    {t('Subscribe')}
                  </S.Text>
                  <S.Stack direction="row" align="center" gap={6}>
                    <S.Input
                      size="xs"
                      placeholder="channel1, channel2"
                      value={tab.pubsubChannel}
                      layout={{ flex: 1 }}
                      onChange={(val) => onUpdateTab({ pubsubChannel: val })}
                      onSubmit={() => void handleToggleSubscribe()}
                    />
                    <S.Button
                      variant={tab.pubsubSubscribed.length > 0 ? 'destructive' : 'primary'}
                      size="xs"
                      disabled={busy || (!tab.pubsubSubscribed.length && !tab.pubsubChannel.trim())}
                      onClick={() => void handleToggleSubscribe()}
                    >
                      {tab.pubsubSubscribed.length > 0 ? t('Unsubscribe') : t('Subscribe')}
                    </S.Button>
                  </S.Stack>
                  {tab.pubsubSubscribed.length > 0 && (
                    <S.Stack direction="row" align="center" gap={6} wrap>
                      <S.Badge tone="success" variant="soft" size="xs">
                        {t('Subscribed')}
                      </S.Badge>
                      {tab.pubsubSubscribed.map((ch) => (
                        <S.Badge key={ch} tone="muted" variant="outline" size="xs">
                          {ch}
                        </S.Badge>
                      ))}
                    </S.Stack>
                  )}
                </S.Stack>
              </S.Card>

              {!readOnly && (
                <S.Card padding={12}>
                  <S.Stack direction="col" gap={8}>
                    <S.Text variant="h3" size="sm" weight="semibold">
                      {t('Publish')}
                    </S.Text>
                    <S.Stack direction="row" align="center" gap={6}>
                      <S.Input
                        size="xs"
                        placeholder={`${t('Message')}...`}
                        value={tab.pubsubMessage}
                        layout={{ flex: 1 }}
                        onChange={(val) => onUpdateTab({ pubsubMessage: val })}
                        onSubmit={() => void handlePublish()}
                      />
                      <S.Button
                        variant="secondary"
                        size="xs"
                        disabled={busy || !tab.pubsubChannel.trim() || !tab.pubsubMessage}
                        onClick={() => void handlePublish()}
                      >
                        {t('Publish')}
                      </S.Button>
                    </S.Stack>
                  </S.Stack>
                </S.Card>
              )}
            </S.Grid>

            <S.Card padding={12}>
              <S.Stack direction="col" gap={8}>
                <SectionHeader
                  title={t('Messages')}
                  count={tab.pubsubLog.length}
                  actions={
                    tab.pubsubLog.length > 0 ? (
                      <S.Button
                        variant="ghost"
                        size="xs"
                        onClick={() => onUpdateTab({ pubsubLog: [] })}
                      >
                        {t('Clear')}
                      </S.Button>
                    ) : undefined
                  }
                />
                {tab.pubsubLog.length === 0 ? (
                  <S.Text variant="caption" tone="muted" size="sm">
                    {t('No messages received yet')}
                  </S.Text>
                ) : (
                  <S.Box surface="subtle" border="all" radius="none" layout={{ p: 8 }}>
                    <S.Stack direction="col" gap={4}>
                      {tab.pubsubLog.map((m, idx) => (
                        <S.Stack key={idx} direction="row" align="center" gap={8}>
                          <S.Text variant="mono" size="xs" tone="muted">
                            {new Date(m.timestamp).toLocaleTimeString()}
                          </S.Text>
                          <S.Badge tone="primary" variant="soft" size="xs">
                            {m.channel}
                          </S.Badge>
                          <S.Text variant="mono" size="xs" selectable layout={{ flex: 1 }}>
                            {m.message}
                          </S.Text>
                        </S.Stack>
                      ))}
                    </S.Stack>
                  </S.Box>
                )}
              </S.Stack>
            </S.Card>
          </S.Stack>
        </S.ScrollArea>
      ) : activeSubTab === 'slowlog' ? (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 14 }}>
            <SectionHeader
              title="Slowlog"
              count={slowlogEntries.length}
              actions={
                <>
                  <S.Button
                    variant="secondary"
                    size="xs"
                    disabled={slowlogLoading}
                    onClick={() => void loadSlowlog()}
                  >
                    <Icon name={slowlogLoading ? 'loader' : 'refresh'} size={12} />
                    {t('Refresh')}
                  </S.Button>
                  {!readOnly && driver.resetSlowlog && (
                    !confirmSlowlogReset ? (
                      <S.Button
                        variant="ghost"
                        size="xs"
                        onClick={() => setConfirmSlowlogReset(true)}
                      >
                        <S.Text variant="body" size="xs" tone="danger">
                          SLOWLOG RESET
                        </S.Text>
                      </S.Button>
                    ) : (
                      <>
                        <S.Button
                          variant="destructive"
                          size="xs"
                          disabled={busy}
                          onClick={() =>
                            void runMutation(async () => {
                              await driver.resetSlowlog!();
                              setConfirmSlowlogReset(false);
                              await loadSlowlog();
                            }, 'Reset Redis slowlog')
                          }
                        >
                          Confirm Reset
                        </S.Button>
                        <S.Button
                          variant="ghost"
                          size="xs"
                          onClick={() => setConfirmSlowlogReset(false)}
                        >
                          {t('Cancel')}
                        </S.Button>
                      </>
                    )
                  )}
                </>
              }
            />
            {slowlogEntries.length === 0 ? (
              <EmptyBox
                icon="history"
                title={slowlogLoading ? t('Loading...') : 'No slowlog entries recorded.'}
              />
            ) : (
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Table
                  compact
                  striped
                  columns={[
                    { key: 'id', label: 'ID' },
                    { key: 'time', label: 'Time' },
                    { key: 'duration', label: 'Duration' },
                    { key: 'command', label: 'Command' },
                    { key: 'client', label: 'Client' },
                  ]}
                  rows={slowlogEntries.map((entry) => ({
                    id: String(entry.id),
                    time: entry.timestamp ? new Date(entry.timestamp * 1000).toLocaleString() : '—',
                    duration:
                      entry.durationUs >= 1000
                        ? `${(entry.durationUs / 1000).toFixed(2)} ms`
                        : `${entry.durationUs} us`,
                    command: entry.command.join(' '),
                    client: [entry.clientAddr, entry.clientName].filter(Boolean).join(' ') || '—',
                  }))}
                />
              </S.Box>
            )}
          </S.Stack>
        </S.ScrollArea>
      ) : activeSubTab === 'clients' ? (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 14 }}>
            <SectionHeader
              title="Connected Clients"
              count={filteredClients.length}
              actions={
                <>
                  <S.Input
                    size="xs"
                    type="search"
                    placeholder="Filter addr, name, cmd..."
                    value={clientsFilter}
                    layout={{ width: 200 }}
                    onChange={(val) => setClientsFilter(val)}
                  />
                  <S.Button
                    variant="secondary"
                    size="xs"
                    disabled={clientsLoading}
                    onClick={() => void loadClients()}
                  >
                    <Icon name={clientsLoading ? 'loader' : 'refresh'} size={12} />
                    {t('Refresh')}
                  </S.Button>
                </>
              }
            />
            {filteredClients.length === 0 ? (
              <EmptyBox
                icon="server"
                title={clientsLoading ? t('Loading...') : 'No connected clients.'}
              />
            ) : readOnly || !driver.killClient ? (
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Table
                  compact
                  striped
                  columns={[
                    { key: 'id', label: 'ID' },
                    { key: 'addr', label: 'Address' },
                    { key: 'name', label: 'Name' },
                    { key: 'db', label: 'DB' },
                    { key: 'ageIdle', label: 'Age / Idle' },
                    { key: 'flags', label: 'Flags' },
                    { key: 'cmd', label: 'Last Cmd' },
                  ]}
                  rows={filteredClients.map((client) => ({
                    id: client.id,
                    addr: client.addr,
                    name: client.name || '—',
                    db: client.db ?? '—',
                    ageIdle: `${client.ageSec ?? 0}s / ${client.idleSec ?? 0}s`,
                    flags: client.flags || '—',
                    cmd: client.cmd || '—',
                  }))}
                />
              </S.Box>
            ) : (
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Stack direction="col" gap={0}>
                  <S.Stack
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                  >
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 64 }}>ID</S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2 }}>Address</S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>Name</S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 42 }}>DB</S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 96 }}>Age / Idle</S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 64 }}>Flags</S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>Last Cmd</S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 130 }}>Action</S.Text>
                  </S.Stack>
                  {filteredClients.map((client) => (
                    <S.Stack
                      key={client.id || client.addr}
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{ px: 10, py: 6, border: 'bottom' }}
                    >
                      <S.Text variant="mono" size="xs" truncate layout={{ width: 64 }}>{client.id}</S.Text>
                      <S.Text variant="mono" size="xs" truncate layout={{ flex: 2 }}>{client.addr}</S.Text>
                      <S.Text variant="mono" size="xs" truncate layout={{ flex: 1 }}>{client.name || '—'}</S.Text>
                      <S.Text variant="mono" size="xs" layout={{ width: 42 }}>{String(client.db ?? '—')}</S.Text>
                      <S.Text variant="mono" size="xs" tone="muted" layout={{ width: 96 }}>{`${client.ageSec ?? 0}s / ${client.idleSec ?? 0}s`}</S.Text>
                      <S.Text variant="mono" size="xs" truncate layout={{ width: 64 }}>{client.flags || '—'}</S.Text>
                      <S.Text variant="mono" size="xs" truncate layout={{ flex: 1 }}>{client.cmd || '—'}</S.Text>
                      <S.Stack direction="row" align="center" gap={4} layout={{ width: 130 }}>
                        {confirmKillClientId === client.id ? (
                          <>
                            <S.Button
                              variant="destructive"
                              size="xs"
                              disabled={busy}
                              onClick={() =>
                                void runMutation(async () => {
                                  await driver.killClient!(client.id);
                                  setConfirmKillClientId(null);
                                  await loadClients();
                                }, `Killed client ${client.id}`)
                              }
                            >
                              Confirm
                            </S.Button>
                            <S.Button
                              variant="ghost"
                              size="xs"
                              onClick={() => setConfirmKillClientId(null)}
                            >
                              {t('Cancel')}
                            </S.Button>
                          </>
                        ) : (
                          <S.Button
                            variant="ghost"
                            size="xs"
                            disabled={!client.id}
                            onClick={() => setConfirmKillClientId(client.id)}
                          >
                            <S.Text variant="body" size="xs" tone="danger">Kill</S.Text>
                          </S.Button>
                        )}
                      </S.Stack>
                    </S.Stack>
                  ))}
                </S.Stack>
              </S.Box>
            )}
          </S.Stack>
        </S.ScrollArea>
      ) : activeSubTab === 'monitor' ? (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={12} layout={{ p: 14 }}>
            <S.Card padding={12}>
              <S.Stack direction="col" gap={8}>
                <S.Stack direction="row" align="center" gap={8} wrap>
                  <S.Text variant="h3" size="sm" weight="semibold">
                    Live MONITOR & Command Activity
                  </S.Text>
                  <S.Badge tone={monitorRunning ? 'success' : 'muted'} variant="soft" size="xs">
                    {monitorRunning ? 'Streaming' : 'Stopped'}
                  </S.Badge>
                  <Spacer />
                  <S.Input
                    size="xs"
                    type="search"
                    placeholder="Filter commands..."
                    value={monitorFilter}
                    layout={{ width: 190 }}
                    onChange={(val) => setMonitorFilter(val)}
                  />
                  <S.Button
                    variant={monitorRunning ? 'destructive' : 'primary'}
                    size="xs"
                    disabled={busy}
                    onClick={() => void handleToggleMonitor()}
                  >
                    <Icon name={monitorRunning ? 'square' : 'play'} size={12} />
                    {monitorRunning ? 'Stop MONITOR' : 'Start MONITOR'}
                  </S.Button>
                  <S.Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setMonitorLogs([])}
                  >
                    {t('Clear')}
                  </S.Button>
                </S.Stack>
                {commandStats.length > 0 && (
                  <S.Stack direction="row" align="center" gap={6} wrap>
                    {commandStats.slice(0, 12).map((st) => (
                      <S.Badge key={st.command} tone="muted" variant="outline" size="xs">
                        {`${st.command}: ${st.calls} (${st.usecPerCall.toFixed(1)}us)`}
                      </S.Badge>
                    ))}
                  </S.Stack>
                )}
              </S.Stack>
            </S.Card>

            <S.Card padding={12}>
              {filteredMonitorLogs.length === 0 ? (
                <S.Text variant="caption" tone="muted" size="sm">
                  {monitorRunning
                    ? 'Listening for Redis commands...'
                    : 'Click Start MONITOR to stream live commands.'}
                </S.Text>
              ) : (
                <S.Stack direction="col" gap={4}>
                  {filteredMonitorLogs.map((m, idx) => (
                    <S.Stack key={idx} direction="row" align="center" gap={8}>
                      <S.Text variant="mono" size="xs" tone="muted">
                        {new Date(m.ts).toLocaleTimeString()}
                      </S.Text>
                      <S.Text variant="mono" size="xs" selectable layout={{ flex: 1 }}>
                        {m.line}
                      </S.Text>
                    </S.Stack>
                  ))}
                </S.Stack>
              )}
            </S.Card>
          </S.Stack>
        </S.ScrollArea>
      ) : (
        /* Keys Sub-tab: Left = Tree/Flat + Value Search + Load More, Right = Structured Value Editor */
        <S.SplitPane
          direction="horizontal"
          initialSize={300}
          minSize={200}
          maxSize={520}
          layout={{ flex: 1, minHeight: 0 }}
        >
          {/* Left Pane: Keys List */}
          <S.Stack direction="col" layout={{ height: '100%', minHeight: 0, surface: 'subtle', border: 'right' }}>
            {extDriver.searchKeyValues && (
              <S.Stack
                direction="row"
                align="center"
                gap={4}
                layout={{ p: 6, border: 'bottom', flexShrink: 0 }}
              >
                <S.Input
                  size="xs"
                  type="search"
                  placeholder="Search value content..."
                  value={valueSearchQuery}
                  layout={{ flex: 1 }}
                  onChange={(val) => {
                    setValueSearchQuery(val);
                    if (!val.trim()) setValueSearchHits(null);
                  }}
                  onSubmit={() => void handleValueContentSearch()}
                />
                <S.Button
                  variant="ghost"
                  size="xs"
                  disabled={valueSearchLoading || !valueSearchQuery.trim()}
                  onClick={() => void handleValueContentSearch()}
                >
                  <Icon name={valueSearchLoading ? 'loader' : 'search'} size={12} />
                </S.Button>
                {valueSearchHits !== null && (
                  <S.Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setValueSearchQuery('');
                      setValueSearchHits(null);
                    }}
                  >
                    <Icon name="x" size={12} />
                  </S.Button>
                )}
              </S.Stack>
            )}

            <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
              <S.Stack direction="col" gap={2} layout={{ p: 4 }}>
                {valueSearchHits !== null && (
                  <S.Stack
                    direction="col"
                    gap={4}
                    layout={{ p: 6, my: 2, surface: 'card', border: 'all', radius: 'none' }}
                  >
                    <S.Text variant="mono" size="xs" tone="muted">
                      {`Value matches: ${valueSearchHits.length}`}
                    </S.Text>
                    {valueSearchHits.map((hit) => (
                      <S.Card
                        key={`hit:${hit.key}`}
                        interactive
                        padding={6}
                        onClick={() => void onSelectKey(hit.key)}
                      >
                        <S.Stack direction="col" gap={2}>
                          <S.Text variant="mono" size="xs" weight="semibold" truncate>
                            {hit.key}
                          </S.Text>
                          <S.Text variant="mono" size="xs" tone="muted" truncate>
                            {hit.snippet}
                          </S.Text>
                        </S.Stack>
                      </S.Card>
                    ))}
                  </S.Stack>
                )}

                {tab.keys.length === 0 ? (
                  <EmptyBox
                    icon="key"
                    title={tab.loading ? t('Loading...') : 'No keys matched'}
                  />
                ) : (
                  <>
                    {tab.viewMode === 'tree'
                      ? treeNodes.map((n) => renderTreeNode(n, 0))
                      : tab.keys.map((k) => renderKeyRow(k))}
                    {tab.cursor && tab.cursor !== '0' && (
                      <S.Box layout={{ p: 6 }}>
                        <S.Button
                          variant="secondary"
                          size="xs"
                          layout={{ width: '100%' }}
                          disabled={tab.loading}
                          onClick={() => void onScan({ append: true })}
                        >
                          <Icon name={tab.loading ? 'loader' : 'refresh'} size={12} />
                          {`${t('Load More')} (cursor ${tab.cursor})`}
                        </S.Button>
                      </S.Box>
                    )}
                  </>
                )}
              </S.Stack>
            </S.ScrollArea>
          </S.Stack>

          {/* Right Pane: Key Detail & Type-Specific Editor */}
          <S.Stack direction="col" layout={{ height: '100%', minHeight: 0, surface: 'background' }}>
            {!detail ? (
              <EmptyBox
                icon="key"
                title={t('Select a key from the left to inspect or edit')}
              />
            ) : (
              <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
                {/* Key Header + TTL + Rename + Delete */}
                <Toolbar wrap px={10} py={6} gap={6}>
                  <S.Badge tone={TYPE_TONE[detail.type] ?? 'muted'} variant="soft" size="xs">
                    {TYPE_LABEL[detail.type]}
                  </S.Badge>
                  <S.Input
                    size="xs"
                    readOnly={readOnly}
                    value={renameDraft || detail.key}
                    layout={{ flex: 1, minWidth: 160 }}
                    onChange={(val) => setRenameDraft(val)}
                  />
                  {!readOnly && renameDraft && renameDraft !== detail.key && (
                    <S.Button
                      variant="secondary"
                      size="xs"
                      disabled={busy}
                      onClick={() =>
                        void runMutation(async () => {
                          await driver.renameKey(detail.key, renameDraft.trim());
                          await onScan();
                          await onSelectKey(renameDraft.trim());
                        }, `Renamed to ${renameDraft.trim()}`)
                      }
                    >
                      {t('Rename')}
                    </S.Button>
                  )}

                  <S.Badge tone="muted" variant="outline" size="xs">
                    {`TTL: ${formatTtl(detail.ttlMs)}`}
                  </S.Badge>
                  {detail.size !== undefined && (
                    <S.Badge tone="muted" variant="outline" size="xs">
                      {formatBytes(detail.size)}
                    </S.Badge>
                  )}

                  {!readOnly && (
                    <>
                      <S.Input
                        size="xs"
                        type="number"
                        placeholder="TTL (s)"
                        value={ttlDraft}
                        layout={{ width: 82 }}
                        onChange={(val) => setTtlDraft(val)}
                      />
                      <S.Button
                        variant="secondary"
                        size="xs"
                        disabled={busy || !ttlDraft.trim()}
                        onClick={() =>
                          void runMutation(async () => {
                            await driver.setTtl(detail.key, Number(ttlDraft));
                            setTtlDraft('');
                            await onSelectKey(detail.key);
                          }, 'Updated TTL')
                        }
                      >
                        Set TTL
                      </S.Button>
                      {detail.ttlMs > 0 && (
                        <S.Button
                          variant="ghost"
                          size="xs"
                          disabled={busy}
                          onClick={() =>
                            void runMutation(async () => {
                              await driver.persistKey(detail.key);
                              await onSelectKey(detail.key);
                            }, 'Persisted key')
                          }
                        >
                          Persist
                        </S.Button>
                      )}
                      <S.Button
                        variant="destructive"
                        size="xs"
                        disabled={busy}
                        onClick={() =>
                          void runMutation(async () => {
                            await driver.deleteKeys(detail.key);
                            onUpdateTab({ selectedKey: null, keyDetail: null });
                            await onScan();
                          }, `Deleted ${detail.key}`)
                        }
                      >
                        {t('Delete')}
                      </S.Button>
                    </>
                  )}
                </Toolbar>

                {/* Type-specific CRUD Editor */}
                <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
                  {detail.type === 'string' && (
                    <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
                      <Toolbar px={10} py={5} gap={8} subtle>
                        <S.Text variant="caption" tone="muted" size="xs">
                          Codec
                        </S.Text>
                        <S.Stack
                          direction="row"
                          align="center"
                          gap={2}
                          layout={{ p: 2, surface: 'muted', border: 'all', radius: 'none' }}
                        >
                          {(['raw', 'json', 'hex', 'base64', 'gzip'] as RedisValueCodec[]).map((c) => (
                            <S.Button
                              key={c}
                              variant="ghost"
                              size="xs"
                              active={valueCodec === c}
                              onClick={() => setValueCodec(c)}
                            >
                              {c.toUpperCase()}
                            </S.Button>
                          ))}
                        </S.Stack>
                        {codecPreview.error && (
                          <S.Text variant="mono" size="xs" tone="warning">
                            {codecPreview.error}
                          </S.Text>
                        )}
                      </Toolbar>

                      <S.Box layout={{ flex: 1, minHeight: 0 }}>
                        <S.CodeEditor
                          value={valueCodec === 'raw' ? activeStringValue : codecPreview.text}
                          language={
                            valueCodec === 'json' || (valueCodec === 'raw' && isJsonLike(activeStringValue))
                              ? 'json'
                              : 'plaintext'
                          }
                          readOnly={readOnly || valueCodec !== 'raw'}
                          wordWrap="on"
                          layout={{ flex: 1, height: '100%' }}
                          onChange={({ value }) => {
                            if (valueCodec === 'raw') setStringDraft(value);
                          }}
                          onShortcut={onShortcut}
                        />
                      </S.Box>

                      <S.Stack
                        direction="row"
                        align="center"
                        gap={8}
                        layout={{ px: 10, py: 6, surface: 'subtle', border: 'top', flexShrink: 0 }}
                      >
                        {valueCodec === 'raw' && isJsonLike(activeStringValue) && !readOnly && (
                          <S.Button
                            variant="ghost"
                            size="xs"
                            onClick={() => {
                              try {
                                setStringDraft(JSON.stringify(JSON.parse(activeStringValue), null, 2));
                              } catch {
                                // ignore invalid json
                              }
                            }}
                          >
                            Prettify JSON
                          </S.Button>
                        )}
                        <Spacer />
                        {!readOnly && valueCodec === 'raw' && (
                          <S.Button
                            variant="primary"
                            size="xs"
                            disabled={busy || stringDraft === null}
                            onClick={() =>
                              void runMutation(async () => {
                                await driver.setString(detail.key, activeStringValue);
                                setStringDraft(null);
                                await onSelectKey(detail.key);
                              }, 'Saved string value')
                            }
                          >
                            {t('Save')}
                          </S.Button>
                        )}
                      </S.Stack>
                    </S.Stack>
                  )}

                  {detail.type === 'hash' && (
                    <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
                      <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
                        <S.Box surface="card" border="all" radius="none" overflow="hidden">
                          <S.Stack direction="col" gap={0}>
                            <S.Stack
                              direction="row"
                              align="center"
                              gap={8}
                              layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                            >
                              <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>Field</S.Text>
                              <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2 }}>Value</S.Text>
                              {!readOnly && (
                                <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 120 }}>Action</S.Text>
                              )}
                            </S.Stack>
                            {Object.entries((detail.value as Record<string, string>) ?? {}).map(([f, v]) => {
                              const isEd = editingHashField === f;
                              return (
                                <S.Stack
                                  key={f}
                                  direction="row"
                                  align="center"
                                  gap={8}
                                  layout={{ px: 10, py: 6, border: 'bottom' }}
                                >
                                  <S.Text variant="mono" size="xs" weight="semibold" selectable layout={{ flex: 1 }}>
                                    {f}
                                  </S.Text>
                                  <S.Box layout={{ flex: 2, minWidth: 0 }}>
                                    {isEd ? (
                                      <S.Input
                                        size="xs"
                                        value={editingHashVal}
                                        layout={{ width: '100%' }}
                                        onChange={(val) => setEditingHashVal(val)}
                                      />
                                    ) : (
                                      <S.Text variant="mono" size="xs" selectable>
                                        {v}
                                      </S.Text>
                                    )}
                                  </S.Box>
                                  {!readOnly && (
                                    <S.Stack direction="row" align="center" gap={4} layout={{ width: 120 }}>
                                      {isEd ? (
                                        <>
                                          <S.Button
                                            variant="primary"
                                            size="xs"
                                            disabled={busy}
                                            onClick={() =>
                                              void runMutation(async () => {
                                                await driver.setHashField(detail.key, f, editingHashVal);
                                                setEditingHashField(null);
                                                await onSelectKey(detail.key);
                                              }, `Updated field ${f}`)
                                            }
                                          >
                                            {t('Save')}
                                          </S.Button>
                                          <S.Button
                                            variant="ghost"
                                            size="xs"
                                            onClick={() => setEditingHashField(null)}
                                          >
                                            {t('Cancel')}
                                          </S.Button>
                                        </>
                                      ) : (
                                        <>
                                          <S.Button
                                            variant="ghost"
                                            size="xs"
                                            disabled={busy}
                                            onClick={() => {
                                              setEditingHashField(f);
                                              setEditingHashVal(v);
                                            }}
                                          >
                                            {t('Edit')}
                                          </S.Button>
                                          <S.Button
                                            variant="ghost"
                                            size="xs"
                                            disabled={busy}
                                            onClick={() =>
                                              void runMutation(async () => {
                                                await driver.deleteHashField(detail.key, f);
                                                await onSelectKey(detail.key);
                                              }, `Removed field ${f}`)
                                            }
                                          >
                                            <S.Text variant="body" size="xs" tone="danger">{t('Delete')}</S.Text>
                                          </S.Button>
                                        </>
                                      )}
                                    </S.Stack>
                                  )}
                                </S.Stack>
                              );
                            })}
                          </S.Stack>
                        </S.Box>

                        {!readOnly && (
                          <S.Stack direction="row" align="center" gap={6} layout={{ p: 8, surface: 'subtle', border: 'all', radius: 'none' }}>
                            <S.Input
                              size="xs"
                              placeholder="field"
                              value={hashField}
                              layout={{ flex: 1 }}
                              onChange={(val) => setHashField(val)}
                              onSubmit={handleAddHashField}
                            />
                            <S.Input
                              size="xs"
                              placeholder="value"
                              value={hashVal}
                              layout={{ flex: 2 }}
                              onChange={(val) => setHashVal(val)}
                              onSubmit={handleAddHashField}
                            />
                            <S.Button
                              variant="primary"
                              size="xs"
                              disabled={busy || !hashField.trim()}
                              onClick={handleAddHashField}
                            >
                              HSET
                            </S.Button>
                          </S.Stack>
                        )}
                      </S.Stack>
                    </S.ScrollArea>
                  )}

                  {detail.type === 'list' && (
                    <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
                      <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
                        <S.Box surface="card" border="all" radius="none" overflow="hidden">
                          <S.Stack direction="col" gap={0}>
                            <S.Stack
                              direction="row"
                              align="center"
                              gap={8}
                              layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                            >
                              <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 48 }}>#</S.Text>
                              <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>Element</S.Text>
                              {!readOnly && (
                                <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 120 }}>Action</S.Text>
                              )}
                            </S.Stack>
                            {((detail.value as string[]) ?? []).map((item, idx) => {
                              const isEd = editingListIdx === idx;
                              return (
                                <S.Stack
                                  key={`${idx}:${item}`}
                                  direction="row"
                                  align="center"
                                  gap={8}
                                  layout={{ px: 10, py: 6, border: 'bottom' }}
                                >
                                  <S.Text variant="mono" size="xs" tone="muted" layout={{ width: 48 }}>
                                    {String(idx)}
                                  </S.Text>
                                  <S.Box layout={{ flex: 1, minWidth: 0 }}>
                                    {isEd ? (
                                      <S.Input
                                        size="xs"
                                        value={editingListVal}
                                        layout={{ width: '100%' }}
                                        onChange={(val) => setEditingListVal(val)}
                                      />
                                    ) : (
                                      <S.Text variant="mono" size="xs" selectable>
                                        {item}
                                      </S.Text>
                                    )}
                                  </S.Box>
                                  {!readOnly && (
                                    <S.Stack direction="row" align="center" gap={4} layout={{ width: 120 }}>
                                      {isEd ? (
                                        <>
                                          <S.Button
                                            variant="primary"
                                            size="xs"
                                            disabled={busy}
                                            onClick={() =>
                                              void runMutation(async () => {
                                                await driver.setListIndex(detail.key, idx, editingListVal);
                                                setEditingListIdx(null);
                                                await onSelectKey(detail.key);
                                              }, `Updated list index ${idx}`)
                                            }
                                          >
                                            LSET
                                          </S.Button>
                                          <S.Button
                                            variant="ghost"
                                            size="xs"
                                            onClick={() => setEditingListIdx(null)}
                                          >
                                            {t('Cancel')}
                                          </S.Button>
                                        </>
                                      ) : (
                                        <>
                                          <S.Button
                                            variant="ghost"
                                            size="xs"
                                            disabled={busy}
                                            onClick={() => {
                                              setEditingListIdx(idx);
                                              setEditingListVal(item);
                                            }}
                                          >
                                            {t('Edit')}
                                          </S.Button>
                                          <S.Button
                                            variant="ghost"
                                            size="xs"
                                            disabled={busy}
                                            onClick={() =>
                                              void runMutation(async () => {
                                                await driver.removeListValue(detail.key, item, 1);
                                                await onSelectKey(detail.key);
                                              }, 'Removed element')
                                            }
                                          >
                                            <S.Text variant="body" size="xs" tone="danger">LREM</S.Text>
                                          </S.Button>
                                        </>
                                      )}
                                    </S.Stack>
                                  )}
                                </S.Stack>
                              );
                            })}
                          </S.Stack>
                        </S.Box>

                        {!readOnly && (
                          <S.Stack direction="row" align="center" gap={6} layout={{ p: 8, surface: 'subtle', border: 'all', radius: 'none' }}>
                            <S.Input
                              size="xs"
                              placeholder="new element"
                              value={listVal}
                              layout={{ flex: 1 }}
                              onChange={(val) => setListVal(val)}
                              onSubmit={() => handlePushList('right')}
                            />
                            <S.Button
                              variant="secondary"
                              size="xs"
                              disabled={busy || !listVal}
                              onClick={() => handlePushList('left')}
                            >
                              LPUSH
                            </S.Button>
                            <S.Button
                              variant="primary"
                              size="xs"
                              disabled={busy || !listVal}
                              onClick={() => handlePushList('right')}
                            >
                              RPUSH
                            </S.Button>
                          </S.Stack>
                        )}
                      </S.Stack>
                    </S.ScrollArea>
                  )}

                  {detail.type === 'set' && (
                    <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
                      <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
                        <S.Box surface="card" border="all" radius="none" overflow="hidden">
                          <S.Stack direction="col" gap={0}>
                            <S.Stack
                              direction="row"
                              align="center"
                              gap={8}
                              layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                            >
                              <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>Member</S.Text>
                              {!readOnly && (
                                <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 72 }}>Action</S.Text>
                              )}
                            </S.Stack>
                            {((detail.value as string[]) ?? []).map((member) => (
                              <S.Stack
                                key={member}
                                direction="row"
                                align="center"
                                gap={8}
                                layout={{ px: 10, py: 6, border: 'bottom' }}
                              >
                                <S.Text variant="mono" size="xs" selectable layout={{ flex: 1 }}>
                                  {member}
                                </S.Text>
                                {!readOnly && (
                                  <S.Box layout={{ width: 72 }}>
                                    <S.Button
                                      variant="ghost"
                                      size="xs"
                                      disabled={busy}
                                      onClick={() =>
                                        void runMutation(async () => {
                                          await driver.removeSetMembers(detail.key, member);
                                          await onSelectKey(detail.key);
                                        }, 'Removed member')
                                      }
                                    >
                                      <S.Text variant="body" size="xs" tone="danger">SREM</S.Text>
                                    </S.Button>
                                  </S.Box>
                                )}
                              </S.Stack>
                            ))}
                          </S.Stack>
                        </S.Box>

                        {!readOnly && (
                          <S.Stack direction="row" align="center" gap={6} layout={{ p: 8, surface: 'subtle', border: 'all', radius: 'none' }}>
                            <S.Input
                              size="xs"
                              placeholder="member"
                              value={setMember}
                              layout={{ flex: 1 }}
                              onChange={(val) => setSetMember(val)}
                              onSubmit={handleAddSetMember}
                            />
                            <S.Button
                              variant="primary"
                              size="xs"
                              disabled={busy || !setMember}
                              onClick={handleAddSetMember}
                            >
                              SADD
                            </S.Button>
                          </S.Stack>
                        )}
                      </S.Stack>
                    </S.ScrollArea>
                  )}

                  {detail.type === 'zset' && (
                    <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
                      <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
                        <S.Box surface="card" border="all" radius="none" overflow="hidden">
                          <S.Stack direction="col" gap={0}>
                            <S.Stack
                              direction="row"
                              align="center"
                              gap={8}
                              layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                            >
                              <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 100 }}>Score</S.Text>
                              <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>Member</S.Text>
                              {!readOnly && (
                                <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 120 }}>Action</S.Text>
                              )}
                            </S.Stack>
                            {((detail.value as Array<{ member: string; score: number }>) ?? []).map((entry) => {
                              const isEd = editingZsetMember === entry.member;
                              return (
                                <S.Stack
                                  key={entry.member}
                                  direction="row"
                                  align="center"
                                  gap={8}
                                  layout={{ px: 10, py: 6, border: 'bottom' }}
                                >
                                  <S.Box layout={{ width: 100 }}>
                                    {isEd ? (
                                      <S.Input
                                        size="xs"
                                        type="number"
                                        value={editingZsetScore}
                                        layout={{ width: '100%' }}
                                        onChange={(val) => setEditingZsetScore(val)}
                                      />
                                    ) : (
                                      <S.Text variant="mono" size="xs">
                                        {String(entry.score)}
                                      </S.Text>
                                    )}
                                  </S.Box>
                                  <S.Text variant="mono" size="xs" selectable layout={{ flex: 1 }}>
                                    {entry.member}
                                  </S.Text>
                                  {!readOnly && (
                                    <S.Stack direction="row" align="center" gap={4} layout={{ width: 120 }}>
                                      {isEd ? (
                                        <>
                                          <S.Button
                                            variant="primary"
                                            size="xs"
                                            disabled={busy}
                                            onClick={() =>
                                              void runMutation(async () => {
                                                await driver.addZSetMember(detail.key, Number(editingZsetScore) || 0, entry.member);
                                                setEditingZsetMember(null);
                                                await onSelectKey(detail.key);
                                              }, 'Updated ZSet score')
                                            }
                                          >
                                            {t('Save')}
                                          </S.Button>
                                          <S.Button
                                            variant="ghost"
                                            size="xs"
                                            onClick={() => setEditingZsetMember(null)}
                                          >
                                            {t('Cancel')}
                                          </S.Button>
                                        </>
                                      ) : (
                                        <>
                                          <S.Button
                                            variant="ghost"
                                            size="xs"
                                            disabled={busy}
                                            onClick={() => {
                                              setEditingZsetMember(entry.member);
                                              setEditingZsetScore(String(entry.score));
                                            }}
                                          >
                                            {t('Edit')}
                                          </S.Button>
                                          <S.Button
                                            variant="ghost"
                                            size="xs"
                                            disabled={busy}
                                            onClick={() =>
                                              void runMutation(async () => {
                                                await driver.removeZSetMembers(detail.key, entry.member);
                                                await onSelectKey(detail.key);
                                              }, 'Removed member')
                                            }
                                          >
                                            <S.Text variant="body" size="xs" tone="danger">ZREM</S.Text>
                                          </S.Button>
                                        </>
                                      )}
                                    </S.Stack>
                                  )}
                                </S.Stack>
                              );
                            })}
                          </S.Stack>
                        </S.Box>

                        {!readOnly && (
                          <S.Stack direction="row" align="center" gap={6} layout={{ p: 8, surface: 'subtle', border: 'all', radius: 'none' }}>
                            <S.Input
                              size="xs"
                              type="number"
                              placeholder="score"
                              value={zsetScore}
                              layout={{ width: 88 }}
                              onChange={(val) => setZsetScore(val)}
                              onSubmit={handleAddZSetMember}
                            />
                            <S.Input
                              size="xs"
                              placeholder="member"
                              value={zsetMember}
                              layout={{ flex: 1 }}
                              onChange={(val) => setZsetMember(val)}
                              onSubmit={handleAddZSetMember}
                            />
                            <S.Button
                              variant="primary"
                              size="xs"
                              disabled={busy || !zsetMember}
                              onClick={handleAddZSetMember}
                            >
                              ZADD
                            </S.Button>
                          </S.Stack>
                        )}
                      </S.Stack>
                    </S.ScrollArea>
                  )}

                  {detail.type === 'stream' && (
                    <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
                      <S.Stack direction="col" gap={12} layout={{ p: 12 }}>
                        <S.Box surface="card" border="all" radius="none" overflow="hidden">
                          <S.Stack direction="col" gap={0}>
                            <S.Stack
                              direction="row"
                              align="center"
                              gap={8}
                              layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                            >
                              <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 150 }}>Stream ID</S.Text>
                              <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>Fields</S.Text>
                              {!readOnly && (
                                <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 72 }}>Action</S.Text>
                              )}
                            </S.Stack>
                            {((detail.value as RedisStreamEntry[]) ?? []).map((entry) => (
                              <S.Stack
                                key={entry.id}
                                direction="row"
                                align="center"
                                gap={8}
                                layout={{ px: 10, py: 6, border: 'bottom' }}
                              >
                                <S.Text variant="mono" size="xs" weight="semibold" selectable layout={{ width: 150 }}>
                                  {entry.id}
                                </S.Text>
                                <S.Text variant="mono" size="xs" selectable layout={{ flex: 1 }}>
                                  {JSON.stringify(entry.fields)}
                                </S.Text>
                                {!readOnly && (
                                  <S.Box layout={{ width: 72 }}>
                                    <S.Button
                                      variant="ghost"
                                      size="xs"
                                      disabled={busy}
                                      onClick={() =>
                                        void runMutation(async () => {
                                          await driver.deleteStreamEntries(detail.key, entry.id);
                                          await onSelectKey(detail.key);
                                        }, 'Deleted stream entry')
                                      }
                                    >
                                      <S.Text variant="body" size="xs" tone="danger">XDEL</S.Text>
                                    </S.Button>
                                  </S.Box>
                                )}
                              </S.Stack>
                            ))}
                          </S.Stack>
                        </S.Box>

                        {!readOnly && (
                          <S.Stack direction="row" align="center" gap={6} layout={{ p: 8, surface: 'subtle', border: 'all', radius: 'none' }}>
                            <S.Input
                              size="xs"
                              placeholder="field"
                              value={streamField}
                              layout={{ flex: 1 }}
                              onChange={(val) => setStreamField(val)}
                              onSubmit={handleAddStreamEntry}
                            />
                            <S.Input
                              size="xs"
                              placeholder="value"
                              value={streamVal}
                              layout={{ flex: 2 }}
                              onChange={(val) => setStreamVal(val)}
                              onSubmit={handleAddStreamEntry}
                            />
                            <S.Button
                              variant="primary"
                              size="xs"
                              disabled={busy || !streamField.trim()}
                              onClick={handleAddStreamEntry}
                            >
                              XADD *
                            </S.Button>
                          </S.Stack>
                        )}

                        {driver.getStreamGroups && (
                          <S.Card padding={12}>
                            <S.Stack direction="col" gap={10}>
                              <S.Stack direction="row" align="center" gap={6}>
                                <S.Text variant="h3" size="sm" weight="semibold">
                                  {`Consumer Groups (${streamGroups.length})`}
                                </S.Text>
                                {streamGroupsLoading && <Icon name="loader" size={13} />}
                              </S.Stack>

                              {streamGroups.length === 0 ? (
                                <S.Text variant="caption" tone="muted" size="sm">
                                  No consumer groups configured for this stream.
                                </S.Text>
                              ) : (
                                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                                  <S.Stack direction="col" gap={0}>
                                    <S.Stack
                                      direction="row"
                                      align="center"
                                      gap={8}
                                      layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                                    >
                                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>Group</S.Text>
                                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 76 }}>Consumers</S.Text>
                                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 64 }}>Pending</S.Text>
                                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>Last Delivered ID</S.Text>
                                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 56 }}>Lag</S.Text>
                                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 136 }}>Inspect</S.Text>
                                    </S.Stack>
                                    {streamGroups.map((g) => (
                                      <S.Stack
                                        key={g.name}
                                        direction="row"
                                        align="center"
                                        gap={8}
                                        layout={{ px: 10, py: 6, border: 'bottom' }}
                                      >
                                        <S.Text variant="mono" size="xs" weight="semibold" truncate layout={{ flex: 1 }}>{g.name}</S.Text>
                                        <S.Text variant="mono" size="xs" layout={{ width: 76 }}>{String(g.consumers)}</S.Text>
                                        <S.Text variant="mono" size="xs" layout={{ width: 64 }}>{String(g.pending)}</S.Text>
                                        <S.Text variant="mono" size="xs" truncate layout={{ flex: 1 }}>{g.lastDeliveredId}</S.Text>
                                        <S.Text variant="mono" size="xs" layout={{ width: 56 }}>{String(g.lag ?? '—')}</S.Text>
                                        <S.Box layout={{ width: 136 }}>
                                          <S.Button
                                            variant="ghost"
                                            size="xs"
                                            active={selectedStreamGroup === g.name}
                                            onClick={() => void handleInspectStreamGroup(detail.key, g.name)}
                                          >
                                            Consumers & Pending
                                          </S.Button>
                                        </S.Box>
                                      </S.Stack>
                                    ))}
                                  </S.Stack>
                                </S.Box>
                              )}

                              {selectedStreamGroup && (
                                <S.Stack direction="col" gap={8} layout={{ pt: 4 }}>
                                  <S.Text variant="mono" size="sm" weight="semibold">
                                    {`Group: ${selectedStreamGroup}`}
                                  </S.Text>

                                  <S.Stack direction="col" gap={4}>
                                    <S.Text variant="caption" tone="muted" size="xs">
                                      {`Consumers (${streamConsumers.length})`}
                                    </S.Text>
                                    {streamConsumers.length > 0 && (
                                      <S.Box surface="card" border="all" radius="none" overflow="hidden">
                                        <S.Table
                                          compact
                                          striped
                                          columns={[
                                            { key: 'name', label: 'Consumer' },
                                            { key: 'pending', label: 'Pending' },
                                            { key: 'idleMs', label: 'Idle (ms)' },
                                          ]}
                                          rows={streamConsumers.map((c) => ({
                                            name: c.name,
                                            pending: c.pending,
                                            idleMs: c.idleMs,
                                          }))}
                                        />
                                      </S.Box>
                                    )}
                                  </S.Stack>

                                  <S.Stack direction="col" gap={4}>
                                    <S.Text variant="caption" tone="muted" size="xs">
                                      {`Pending Entries (${streamPending.length})`}
                                    </S.Text>
                                    {streamPending.length > 0 && (
                                      <S.Box surface="card" border="all" radius="none" overflow="hidden">
                                        <S.Table
                                          compact
                                          striped
                                          columns={[
                                            { key: 'id', label: 'Entry ID' },
                                            { key: 'consumer', label: 'Consumer' },
                                            { key: 'idleMs', label: 'Idle (ms)' },
                                            { key: 'deliveryCount', label: 'Deliveries' },
                                          ]}
                                          rows={streamPending.map((p) => ({
                                            id: p.id,
                                            consumer: p.consumer,
                                            idleMs: p.idleMs,
                                            deliveryCount: p.deliveryCount,
                                          }))}
                                        />
                                      </S.Box>
                                    )}
                                  </S.Stack>
                                </S.Stack>
                              )}
                            </S.Stack>
                          </S.Card>
                        )}
                      </S.Stack>
                    </S.ScrollArea>
                  )}
                </S.Stack>
              </S.Stack>
            )}
          </S.Stack>
        </S.SplitPane>
      )}

      {/* Collapsible Interactive Redis CLI Console */}
      {tab.showCli && (
        <S.Stack
          direction="col"
          layout={{
            height: 210,
            flexShrink: 0,
            surface: 'card',
            border: 'top',
          }}
        >
          <S.Stack
            direction="row"
            align="center"
            gap={6}
            layout={{ px: 10, py: 5, surface: 'subtle', border: 'bottom', flexShrink: 0 }}
          >
            <S.Text variant="mono" size="xs" weight="semibold">
              {`redis:${tab.db}> CLI`}
            </S.Text>
            <Spacer />
            <S.Button
              variant="ghost"
              size="xs"
              onClick={() => onUpdateTab({ cliHistory: [] })}
            >
              {t('Clear')}
            </S.Button>
            <S.Button
              variant="ghost"
              size="xs"
              title={t('Close')}
              onClick={() => onUpdateTab({ showCli: false })}
            >
              <Icon name="x" size={12} />
            </S.Button>
          </S.Stack>

          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0, p: 8 }}>
            <S.Stack direction="col" gap={6}>
              {tab.cliHistory.map((item, i) => (
                <S.Stack key={i} direction="col" gap={2}>
                  <S.Text variant="mono" size="xs" tone="primary" weight="semibold">
                    {`> ${item.command}${item.args.length ? ' ' + item.args.join(' ') : ''}`}
                  </S.Text>
                  <S.Text
                    variant="mono"
                    size="xs"
                    tone={item.isError ? 'danger' : 'default'}
                    selectable
                  >
                    {item.formatted}
                  </S.Text>
                </S.Stack>
              ))}
            </S.Stack>
          </S.ScrollArea>

          <S.Stack
            direction="row"
            align="center"
            gap={6}
            layout={{ px: 10, py: 6, surface: 'subtle', border: 'top', flexShrink: 0 }}
          >
            <S.Text variant="mono" size="xs" tone="primary" weight="semibold">
              {`db${tab.db}>`}
            </S.Text>
            <S.Input
              size="xs"
              placeholder="PING, GET mykey, INFO server, KEYS *"
              value={tab.cliInput}
              layout={{ flex: 1 }}
              onChange={(val) => onUpdateTab({ cliInput: val })}
              onSubmit={() => void handleCliSubmit()}
            />
            {(tab.cliCommandHistory?.length ?? 0) > 0 && (
              <>
                <S.Button
                  variant="ghost"
                  size="xs"
                  title="Previous command"
                  onClick={() => handleCliHistoryNav('prev')}
                >
                  ↑
                </S.Button>
                <S.Button
                  variant="ghost"
                  size="xs"
                  title="Next command"
                  onClick={() => handleCliHistoryNav('next')}
                >
                  ↓
                </S.Button>
              </>
            )}
            <S.Button
              variant="primary"
              size="xs"
              onClick={() => void handleCliSubmit()}
            >
              {t('Run')}
            </S.Button>
          </S.Stack>
        </S.Stack>
      )}
    </S.Stack>
  );
}
