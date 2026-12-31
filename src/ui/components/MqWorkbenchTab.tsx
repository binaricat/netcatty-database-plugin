/**
 * Message Queue & Event Broker Specialist Workbench Tab:
 * Borderless Monitor-style workbench supporting RabbitMQ, Apache Pulsar, MQTT, and Apache Kafka.
 *
 * Views:
 * - Overview: Borderless KPI strip (Version, Cluster, Nodes, Queues/Topics, Exchanges, Connections, Ready/Unacked)
 * - Topics / Queues: VHost/Namespace switcher, search filter, Create/Subscribe, Purge/Delete (Read-Only guarded)
 * - Exchanges & Bindings / Partitions: Exchanges, Bindings/Subscriptions, or Kafka Partition offsets/ISR
 * - Publish: Message composer with target topic/queue, exchange/routingKey, MQTT QoS/Retain, `S.CodeEditor`
 * - Messages (Peek / Consume): Split message list + payload/headers inspector (`S.CodeEditor`)
 * - Nodes & Connections: Broker nodes, connections, channels, consumer groups, and users/policies
 *
 * Pure `@netcatty/plugin-sdk/semantic` v2 primitives, zero HTML tags, zero inline CSS.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { PluginWorkbenchShortcut } from '@netcatty/plugin-sdk/semantic';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '../../Icon';
import type {
  MqBrokerDriver,
  MqChannelInfo,
  MqConnectionInfo,
  MqConsumerGroupInfo,
  MqNodeInfo,
  MqPartitionInfo,
  MqPolicyInfo,
  MqUserInfo,
} from '../../drivers/mqHttpDriver';
import type {
  MqBindingInfo,
  MqExchangeInfo,
  MqMessage,
  MqOverview,
  MqQueueInfo,
} from '../../drivers/types';
import { formatBytes } from '../i18n';
import {
  EmptyBox,
  KeyValueTable,
  KpiTile,
  SectionHeader,
  Spacer,
  StatusBanner,
  Toolbar,
} from '../semanticKit';

export type MqSubTab =
  | 'overview'
  | 'queues'
  | 'bindings'
  | 'publish'
  | 'messages'
  | 'nodes';

export interface MqWorkbenchTabState {
  id: string;
  connectionId: string;
  kind: 'mq';
  title: string;
  vhost: string;
  vhosts: string[];
  activeSubTab: MqSubTab;
  selectedQueue: string | null;
  overview: MqOverview | null;
  queues: MqQueueInfo[];
  exchanges: MqExchangeInfo[];
  bindings: MqBindingInfo[];
  messages: MqMessage[];
  loading: boolean;
  error?: string;
}

export interface MqWorkbenchTabProps {
  tab: MqWorkbenchTabState;
  driver: MqBrokerDriver;
  readOnly?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdateTab: (patch: Partial<MqWorkbenchTabState>) => void;
  onNotify: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

function isJsonText(text: string): boolean {
  const s = text.trim();
  return (s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'));
}

export function MqWorkbenchTab({
  tab,
  driver,
  readOnly = false,
  t,
  onUpdateTab,
  onNotify,
  onShortcut,
}: MqWorkbenchTabProps) {
  const engine = String(driver.engine);
  const isKafka = engine === 'kafka';
  const isMqtt = engine === 'mqtt';
  const isRabbit = engine === 'rabbitmq';
  const entityLabel = isRabbit ? t('Queues') : t('Topics');

  const [filterText, setFilterText] = useState('');
  const [busy, setBusy] = useState(false);

  // Create queue / subscribe topic form
  const [showCreate, setShowCreate] = useState(false);
  const [newQueueName, setNewQueueName] = useState('');
  const [newQueueDurable, setNewQueueDurable] = useState(true);

  // Publish composer state
  const [pubTarget, setPubTarget] = useState(tab.selectedQueue ?? '');
  const [pubExchange, setPubExchange] = useState(isRabbit ? 'amq.default' : '');
  const [pubRoutingKey, setPubRoutingKey] = useState('');
  const [pubQos, setPubQos] = useState<0 | 1>(0);
  const [pubRetain, setPubRetain] = useState(false);
  const [pubPayload, setPubPayload] = useState('{\n  "event": "ping"\n}');

  // Message peek/consume state
  const [peekTarget, setPeekTarget] = useState(tab.selectedQueue ?? '');
  const [peekCount, setPeekCount] = useState(20);
  const [peekRequeue, setPeekRequeue] = useState(true);
  const [selectedMsgIdx, setSelectedMsgIdx] = useState<number | null>(null);

  // Extended broker telemetry
  const [nodes, setNodes] = useState<MqNodeInfo[]>([]);
  const [connections, setConnections] = useState<MqConnectionInfo[]>([]);
  const [channels, setChannels] = useState<MqChannelInfo[]>([]);
  const [users, setUsers] = useState<MqUserInfo[]>([]);
  const [policies, setPolicies] = useState<MqPolicyInfo[]>([]);
  const [consumerGroups, setConsumerGroups] = useState<MqConsumerGroupInfo[]>([]);
  const [partitions, setPartitions] = useState<MqPartitionInfo[]>([]);

  useEffect(() => {
    if (tab.selectedQueue) {
      setPubTarget((prev) => prev || tab.selectedQueue || '');
      setPeekTarget((prev) => prev || tab.selectedQueue || '');
    }
  }, [tab.selectedQueue]);

  const refreshAll = useCallback(
    async (vhostOverride?: string) => {
      onUpdateTab({ loading: true, error: undefined });
      try {
        const vhosts = await driver.listVhosts().catch(() => [tab.vhost || '/']);
        const activeVhost = vhostOverride ?? (tab.vhost || vhosts[0] || '/');
        const [overview, queues, exchanges, bindings] = await Promise.all([
          driver.getOverview().catch(() => null),
          driver.listQueues(activeVhost).catch(() => []),
          driver.listExchanges(activeVhost).catch(() => []),
          driver.listBindings(activeVhost).catch(() => []),
        ]);

        const [nList, cList, chList, uList, pList, cgList] = await Promise.all([
          driver.listNodes ? driver.listNodes().catch(() => []) : Promise.resolve([]),
          driver.listConnections ? driver.listConnections().catch(() => []) : Promise.resolve([]),
          driver.listChannels ? driver.listChannels().catch(() => []) : Promise.resolve([]),
          driver.listUsers ? driver.listUsers().catch(() => []) : Promise.resolve([]),
          driver.listPolicies ? driver.listPolicies(activeVhost).catch(() => []) : Promise.resolve([]),
          driver.listConsumerGroups ? driver.listConsumerGroups().catch(() => []) : Promise.resolve([]),
        ]);

        setNodes(nList);
        setConnections(cList);
        setChannels(chList);
        setUsers(uList);
        setPolicies(pList);
        setConsumerGroups(cgList);

        const nextSelected =
          tab.selectedQueue && queues.some((q) => q.name === tab.selectedQueue)
            ? tab.selectedQueue
            : queues[0]?.name ?? null;

        onUpdateTab({
          vhosts,
          vhost: activeVhost,
          overview,
          queues,
          exchanges,
          bindings,
          selectedQueue: nextSelected,
          loading: false,
        });

        if (nextSelected && driver.listPartitions) {
          const parts = await driver.listPartitions(nextSelected).catch(() => []);
          setPartitions(parts);
        }
      } catch (err) {
        onUpdateTab({
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [driver, onUpdateTab, tab.selectedQueue, tab.vhost],
  );

  useEffect(() => {
    if (!tab.overview && tab.queues.length === 0 && !tab.loading) {
      void refreshAll();
    }
  }, [refreshAll, tab.loading, tab.overview, tab.queues.length]);

  const handleSelectQueue = async (queueName: string) => {
    onUpdateTab({ selectedQueue: queueName });
    setPubTarget(queueName);
    setPeekTarget(queueName);
    if (driver.listPartitions) {
      const parts = await driver.listPartitions(queueName).catch(() => []);
      setPartitions(parts);
    }
  };

  const handleCreateQueue = async () => {
    if (readOnly) {
      onNotify('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    const name = newQueueName.trim();
    if (!name || !driver.createQueue) return;
    setBusy(true);
    try {
      await driver.createQueue(name, { vhost: tab.vhost, durable: newQueueDurable });
      onNotify('success', isMqtt ? `Subscribed to ${name}` : `Created ${name}`);
      setNewQueueName('');
      setShowCreate(false);
      await refreshAll();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteQueue = async (name: string) => {
    if (readOnly) {
      onNotify('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    if (!driver.deleteQueue) return;
    setBusy(true);
    try {
      await driver.deleteQueue(name, tab.vhost);
      onNotify('success', isMqtt ? `Unsubscribed ${name}` : `Deleted ${name}`);
      await refreshAll();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePurgeQueue = async (name: string) => {
    if (readOnly) {
      onNotify('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    if (!driver.purgeQueue) return;
    setBusy(true);
    try {
      await driver.purgeQueue(name, tab.vhost);
      onNotify('success', `Purged ${name}`);
      await refreshAll();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePublish = async () => {
    if (readOnly) {
      onNotify('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    const target = pubTarget.trim() || (isMqtt ? '' : pubRoutingKey.trim());
    if (!target) {
      onNotify('warning', t('Specify a target queue or topic first.'));
      return;
    }
    setBusy(true);
    try {
      const res = await driver.publishMessage(target, pubPayload, {
        vhost: tab.vhost,
        exchange: pubExchange.trim() || undefined,
        routingKey: isMqtt ? undefined : pubRoutingKey.trim() || target,
        qos: pubQos,
        retain: pubRetain,
      });
      onNotify(
        res.routed ? 'success' : 'warning',
        res.routed ? `Published message to ${target}` : `Published to ${target} (not routed)`,
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePeekMessages = async (targetOverride?: string) => {
    const target = (targetOverride ?? peekTarget).trim();
    if (!target) {
      onNotify('warning', t('Select or enter a queue/topic to peek messages.'));
      return;
    }
    setBusy(true);
    try {
      const msgs = await driver.getMessages(target, {
        vhost: tab.vhost,
        count: peekCount,
        requeue: peekRequeue,
      });
      onUpdateTab({ messages: msgs, activeSubTab: 'messages' });
      setSelectedMsgIdx(msgs.length > 0 ? 0 : null);
      onNotify('info', `Fetched ${msgs.length} message(s) from ${target}`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const filteredQueues = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return tab.queues;
    return tab.queues.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.vhost.toLowerCase().includes(q) ||
        (item.type ?? '').toLowerCase().includes(q),
    );
  }, [filterText, tab.queues]);

  const selectedMessage =
    selectedMsgIdx !== null && selectedMsgIdx >= 0 && selectedMsgIdx < tab.messages.length
      ? tab.messages[selectedMsgIdx]
      : null;

  const kpiCards = useMemo(() => {
    const ov = tab.overview;
    return [
      { label: t('Engine'), value: engine.toUpperCase() },
      { label: t('Version'), value: ov?.serverVersion || driver.serverVersion || '-' },
      { label: t('Cluster'), value: ov?.clusterName || tab.vhost || '-' },
      { label: t('Nodes'), value: String(ov?.nodeCount ?? (nodes.length || 1)) },
      { label: entityLabel, value: String(ov?.queueCount ?? tab.queues.length) },
      {
        label: isRabbit ? t('Exchanges') : t('Bindings'),
        value: String(isRabbit ? ov?.exchangeCount ?? tab.exchanges.length : tab.bindings.length),
      },
      {
        label: t('Ready Messages'),
        value: ov?.messagesReady !== undefined ? String(ov.messagesReady) : String(tab.messages.length),
      },
      {
        label: isKafka ? t('Consumer Groups') : t('Connections'),
        value: String(
          isKafka ? consumerGroups.length : ov?.connectionCount ?? connections.length,
        ),
      },
    ];
  }, [
    connections.length,
    consumerGroups.length,
    driver.serverVersion,
    engine,
    entityLabel,
    isKafka,
    isRabbit,
    nodes.length,
    t,
    tab.bindings.length,
    tab.exchanges.length,
    tab.messages.length,
    tab.overview,
    tab.queues.length,
    tab.vhost,
  ]);

  const subTabItems = useMemo(
    () => [
      { id: 'overview', label: t('Overview') },
      { id: 'queues', label: entityLabel, badge: tab.queues.length },
      {
        id: 'bindings',
        label: isKafka
          ? t('Partitions')
          : isRabbit
            ? t('Exchanges & Bindings')
            : t('Subscriptions'),
        badge: isKafka
          ? partitions.length
          : isRabbit
            ? tab.exchanges.length
            : tab.bindings.length,
      },
      { id: 'publish', label: t('Publish') },
      { id: 'messages', label: t('Messages'), badge: tab.messages.length },
      {
        id: 'nodes',
        label: t('Nodes & Consumers'),
        badge: nodes.length || connections.length || consumerGroups.length,
      },
    ],
    [
      connections.length,
      consumerGroups.length,
      entityLabel,
      isKafka,
      isRabbit,
      nodes.length,
      partitions.length,
      t,
      tab.bindings.length,
      tab.exchanges.length,
      tab.messages.length,
      tab.queues.length,
    ],
  );

  return (
    <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}>
      {/* Top toolbar */}
      <Toolbar wrap>
        <S.Stack direction="row" align="center" gap={6} wrap>
          <S.Badge tone="primary" variant="soft" size="xs">
            {engine.toUpperCase()}
          </S.Badge>
          {!isMqtt && tab.vhosts.length > 0 && (
            <S.Select
              size="xs"
              value={tab.vhost}
              options={tab.vhosts.map((vh) => ({ value: vh, label: vh }))}
              onChange={(next) => {
                onUpdateTab({ vhost: next });
                void refreshAll(next);
              }}
              layout={{ minWidth: 120 }}
            />
          )}
          <S.Button
            variant="secondary"
            size="xs"
            disabled={tab.loading || busy}
            loading={tab.loading}
            onClick={() => void refreshAll()}
          >
            <Icon name={tab.loading ? 'loader' : 'refresh'} size={13} />
            {t('Refresh')}
          </S.Button>
        </S.Stack>

        <Spacer />

        {!readOnly && driver.createQueue && (
          <S.Button
            variant="primary"
            size="xs"
            onClick={() => {
              onUpdateTab({ activeSubTab: 'queues' });
              setShowCreate((v) => !v);
            }}
          >
            {`+ ${isMqtt ? t('Subscribe Topic') : isRabbit ? t('New Queue') : t('New Topic')}`}
          </S.Button>
        )}
      </Toolbar>

      {/* Sub-navigation bar */}
      <S.Box surface="background" border="bottom" layout={{ px: 10, flexShrink: 0 }}>
        <S.Tabs
          variant="underline"
          value={tab.activeSubTab}
          items={subTabItems}
          onChange={(next) => onUpdateTab({ activeSubTab: next as MqSubTab })}
        />
      </S.Box>

      {tab.error && (
        <S.Box layout={{ px: 12, pt: 8, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={tab.error} />
        </S.Box>
      )}

      {/* Overview KPIs */}
      {tab.activeSubTab === 'overview' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={14} layout={{ p: 14 }}>
            <S.Grid columns={4} gap={10}>
              {kpiCards.map((card) => (
                <KpiTile key={card.label} label={card.label} value={card.value} />
              ))}
            </S.Grid>

            {tab.overview?.raw && Object.keys(tab.overview.raw).length > 0 && (
              <S.Stack direction="col" gap={8}>
                <SectionHeader
                  title={t('Broker Telemetry')}
                  count={Object.keys(tab.overview.raw).length}
                />
                <KeyValueTable
                  keyLabel={t('Metric')}
                  valueLabel={t('Value')}
                  rows={Object.entries(tab.overview.raw).map(([k, v]) => ({
                    key: k,
                    value: typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? ''),
                  }))}
                />
              </S.Stack>
            )}
          </S.Stack>
        </S.ScrollArea>
      )}

      {/* Topics / Queues Browser */}
      {tab.activeSubTab === 'queues' && (
        <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
          <Toolbar wrap>
            <S.Input
              type="search"
              size="xs"
              placeholder={t('Filter queues or topics...')}
              value={filterText}
              onChange={setFilterText}
              layout={{ width: 240 }}
            />
            <Spacer />
            <S.Text variant="mono" size="xs" tone="muted">
              {`${filteredQueues.length} / ${tab.queues.length}`}
            </S.Text>
          </Toolbar>

          {showCreate && (
            <S.Stack
              direction="row"
              align="center"
              gap={8}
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
                placeholder={isMqtt ? 'sensors/+/temperature' : 'orders.events'}
                value={newQueueName}
                onChange={setNewQueueName}
                onSubmit={() => void handleCreateQueue()}
                layout={{ width: 260 }}
              />
              {isRabbit && (
                <S.Checkbox
                  checked={newQueueDurable}
                  label={t('Durable')}
                  onChange={setNewQueueDurable}
                />
              )}
              <S.Button
                variant="primary"
                size="xs"
                disabled={busy}
                onClick={() => void handleCreateQueue()}
              >
                {isMqtt ? t('Subscribe') : t('Create')}
              </S.Button>
              <S.Button variant="ghost" size="xs" onClick={() => setShowCreate(false)}>
                {t('Cancel')}
              </S.Button>
            </S.Stack>
          )}

          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" layout={{ p: 12 }}>
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Stack direction="col">
                  <S.Stack
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                  >
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2, minWidth: 140 }}>
                      {t('Name')}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 100 }}>
                      {t('VHost / Scope')}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 85 }}>
                      {t('Type')}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 76 }}>
                      {t('State')}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 110 }}>
                      {t('Messages')}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 76 }}>
                      {t('Consumers')}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2, minWidth: 210 }}>
                      {t('Actions')}
                    </S.Text>
                  </S.Stack>

                  {filteredQueues.map((q) => {
                    const isSelected = tab.selectedQueue === q.name;
                    return (
                      <S.Stack
                        key={`${q.vhost}:${q.name}`}
                        direction="row"
                        align="center"
                        gap={8}
                        layout={{
                          px: 10,
                          py: 6,
                          border: 'bottom',
                          surface: isSelected ? 'primary-soft' : 'transparent',
                        }}
                      >
                        <S.Box layout={{ flex: 2, minWidth: 140 }}>
                          <S.Button
                            variant="ghost"
                            size="xs"
                            active={isSelected}
                            onClick={() => void handleSelectQueue(q.name)}
                          >
                            <S.Text variant="mono" size="xs" weight="medium" truncate>
                              {q.name}
                            </S.Text>
                          </S.Button>
                        </S.Box>
                        <S.Text variant="mono" size="xs" tone="muted" truncate layout={{ width: 100 }}>
                          {q.vhost}
                        </S.Text>
                        <S.Text variant="caption" size="xs" truncate layout={{ width: 85 }}>
                          {q.type ?? (q.durable ? 'durable' : 'transient')}
                        </S.Text>
                        <S.Box layout={{ width: 76 }}>
                          <S.Badge tone="success" variant="soft" size="xs">
                            {q.state ?? 'active'}
                          </S.Badge>
                        </S.Box>
                        <S.Text variant="mono" size="xs" truncate layout={{ width: 110 }}>
                          {q.messagesReady !== undefined
                            ? `${q.messagesReady}${q.messagesUnacked ? ` (+${q.messagesUnacked} unacked)` : ''}`
                            : q.messages !== undefined
                              ? String(q.messages)
                              : '-'}
                        </S.Text>
                        <S.Text variant="mono" size="xs" layout={{ width: 76 }}>
                          {q.consumers !== undefined ? String(q.consumers) : '-'}
                        </S.Text>
                        <S.Stack direction="row" align="center" gap={4} wrap layout={{ flex: 2, minWidth: 210 }}>
                          <S.Button
                            variant="secondary"
                            size="xs"
                            onClick={() => {
                              setPeekTarget(q.name);
                              void handlePeekMessages(q.name);
                            }}
                          >
                            <Icon name="eye" size={12} />
                            {t('Peek')}
                          </S.Button>
                          <S.Button
                            variant="ghost"
                            size="xs"
                            onClick={() => {
                              setPubTarget(q.name);
                              setPubRoutingKey(q.name);
                              onUpdateTab({ activeSubTab: 'publish', selectedQueue: q.name });
                            }}
                          >
                            {t('Publish')}
                          </S.Button>
                          {!readOnly && driver.purgeQueue && (
                            <S.Button
                              variant="ghost"
                              size="xs"
                              disabled={busy}
                              onClick={() => void handlePurgeQueue(q.name)}
                            >
                              {t('Purge')}
                            </S.Button>
                          )}
                          {!readOnly && driver.deleteQueue && (
                            <S.Button
                              variant="destructive"
                              size="xs"
                              disabled={busy}
                              onClick={() => void handleDeleteQueue(q.name)}
                            >
                              {isMqtt ? t('Unsubscribe') : t('Delete')}
                            </S.Button>
                          )}
                        </S.Stack>
                      </S.Stack>
                    );
                  })}

                  {filteredQueues.length === 0 && (
                    <EmptyBox icon="database" title={t('No queues or topics found.')} />
                  )}
                </S.Stack>
              </S.Box>
            </S.Stack>
          </S.ScrollArea>
        </S.Stack>
      )}

      {/* Exchanges & Bindings / Kafka Partitions */}
      {tab.activeSubTab === 'bindings' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={14} layout={{ p: 12 }}>
            {isKafka && (
              <S.Stack direction="col" gap={8}>
                <SectionHeader
                  title={`${t('Partitions')}${tab.selectedQueue ? ` — ${tab.selectedQueue}` : ''}`}
                  count={partitions.length}
                />
                {partitions.length > 0 ? (
                  <S.Box surface="card" border="all" radius="none" overflow="hidden">
                    <S.Table
                      compact
                      striped
                      columns={[
                        { key: 'partitionId', label: t('Partition') },
                        { key: 'leader', label: t('Leader') },
                        { key: 'replicas', label: t('Replicas') },
                        { key: 'isr', label: t('ISR') },
                        { key: 'earliestOffset', label: t('Earliest Offset') },
                        { key: 'latestOffset', label: t('Latest Offset') },
                      ]}
                      rows={partitions.map((p) => ({
                        partitionId: String(p.partitionId),
                        leader: String(p.leader),
                        replicas: p.replicas.join(', '),
                        isr: p.isr.join(', '),
                        earliestOffset: p.earliestOffset !== undefined ? String(p.earliestOffset) : '-',
                        latestOffset: p.latestOffset !== undefined ? String(p.latestOffset) : '-',
                      }))}
                    />
                  </S.Box>
                ) : (
                  <EmptyBox icon="server" title={t('Select a topic to inspect its partitions.')} />
                )}
              </S.Stack>
            )}

            {tab.exchanges.length > 0 && (
              <S.Stack direction="col" gap={8}>
                <SectionHeader title={t('Exchanges')} count={tab.exchanges.length} />
                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                  <S.Table
                    compact
                    striped
                    columns={[
                      { key: 'name', label: t('Name') },
                      { key: 'vhost', label: t('VHost') },
                      { key: 'type', label: t('Type') },
                      { key: 'durable', label: t('Durable') },
                    ]}
                    rows={tab.exchanges.map((ex) => ({
                      name: ex.name,
                      vhost: ex.vhost,
                      type: ex.type,
                      durable: ex.durable ? 'yes' : 'no',
                    }))}
                  />
                </S.Box>
              </S.Stack>
            )}

            <S.Stack direction="col" gap={8}>
              <SectionHeader
                title={isRabbit ? t('Bindings') : t('Subscriptions & Consumer Groups')}
                count={tab.bindings.length}
              />
              {tab.bindings.length > 0 ? (
                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                  <S.Table
                    compact
                    striped
                    columns={[
                      { key: 'source', label: t('Source') },
                      { key: 'destination', label: t('Destination') },
                      { key: 'destinationType', label: t('Type') },
                      { key: 'routingKey', label: t('Routing Key') },
                    ]}
                    rows={tab.bindings.map((b) => ({
                      source: b.source,
                      destination: b.destination,
                      destinationType: b.destinationType ?? '-',
                      routingKey: b.routingKey || '(default)',
                    }))}
                  />
                </S.Box>
              ) : (
                <EmptyBox icon="arrow-right" title={t('No bindings or subscriptions found.')} />
              )}
            </S.Stack>
          </S.Stack>
        </S.ScrollArea>
      )}

      {/* Publish Composer */}
      {tab.activeSubTab === 'publish' && (
        <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
          <Toolbar wrap>
            <S.Stack direction="row" align="center" gap={6} wrap>
              <S.Input
                size="xs"
                placeholder={isRabbit ? 'Target Queue' : 'Target Topic'}
                value={pubTarget}
                onChange={setPubTarget}
                layout={{ width: 200 }}
              />
              {isRabbit && (
                <S.Input
                  size="xs"
                  placeholder="Exchange (amq.default)"
                  value={pubExchange}
                  onChange={setPubExchange}
                  layout={{ width: 180 }}
                />
              )}
              {!isMqtt && (
                <S.Input
                  size="xs"
                  placeholder={isKafka ? 'Message Key (optional)' : 'Routing Key (optional)'}
                  value={pubRoutingKey}
                  onChange={setPubRoutingKey}
                  layout={{ width: 180 }}
                />
              )}
              {isMqtt && (
                <S.Stack direction="row" align="center" gap={8}>
                  <S.Select
                    size="xs"
                    value={String(pubQos)}
                    options={[
                      { value: '0', label: 'QoS 0' },
                      { value: '1', label: 'QoS 1' },
                    ]}
                    onChange={(val) => setPubQos(val === '1' ? 1 : 0)}
                    layout={{ width: 92 }}
                  />
                  <S.Checkbox
                    checked={pubRetain}
                    label={t('Retain')}
                    onChange={setPubRetain}
                  />
                </S.Stack>
              )}
            </S.Stack>

            <Spacer />

            <S.Button
              variant="primary"
              size="xs"
              disabled={busy || readOnly}
              loading={busy}
              onClick={() => void handlePublish()}
            >
              {`▶ ${t('Publish Message')}`}
            </S.Button>
          </Toolbar>

          <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
            <S.CodeEditor
              value={pubPayload}
              language={isJsonText(pubPayload) ? 'json' : 'plaintext'}
              readOnly={readOnly}
              lineNumbers="on"
              minimap={false}
              wordWrap="on"
              layout={{ flex: 1, minHeight: 200 }}
              onChange={(d) => setPubPayload(d.value)}
              onShortcut={onShortcut}
            />
          </S.Stack>
        </S.Stack>
      )}

      {/* Consume / Peek Messages Inspector */}
      {tab.activeSubTab === 'messages' && (
        <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
          <Toolbar wrap>
            <S.Stack direction="row" align="center" gap={6} wrap>
              <S.Input
                size="xs"
                placeholder={isRabbit ? 'Queue name' : 'Topic name'}
                value={peekTarget}
                onChange={setPeekTarget}
                onSubmit={() => void handlePeekMessages()}
                layout={{ width: 220 }}
              />
              <S.Input
                type="number"
                size="xs"
                value={String(peekCount)}
                onChange={(val) => setPeekCount(Math.max(1, Math.min(200, Number(val) || 10)))}
                layout={{ width: 76 }}
              />
              {isRabbit && (
                <S.Checkbox
                  checked={peekRequeue}
                  label={t('Requeue')}
                  onChange={setPeekRequeue}
                />
              )}
              <S.Button
                variant="primary"
                size="xs"
                disabled={busy}
                loading={busy}
                onClick={() => void handlePeekMessages()}
              >
                {t('Peek / Fetch')}
              </S.Button>
            </S.Stack>
          </Toolbar>

          <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
            <S.SplitPane
              direction="horizontal"
              initialSize={300}
              minSize={180}
              maxSize={540}
              layout={{ flex: 1, minHeight: 0 }}
            >
              <S.ScrollArea axis="y" layout={{ height: '100%', surface: 'subtle', border: 'right' }}>
                <S.Stack direction="col" gap={4} layout={{ p: 6 }}>
                  {tab.messages.map((m, idx) => (
                    <S.Card
                      key={`${m.id ?? idx}-${idx}`}
                      interactive
                      selected={selectedMsgIdx === idx}
                      padding={8}
                      onClick={() => setSelectedMsgIdx(idx)}
                    >
                      <S.Stack direction="col" gap={3}>
                        <S.Stack direction="row" align="center" justify="between" gap={6}>
                          <S.Text variant="mono" size="xs" weight="semibold" truncate layout={{ flex: 1 }}>
                            {m.routingKey || m.topicOrQueue}
                          </S.Text>
                          <S.Text variant="mono" size="xs" tone="muted">
                            {m.id ? `#${m.id}` : `#${idx + 1}`}
                          </S.Text>
                        </S.Stack>
                        <S.Text variant="mono" size="xs" tone="muted" truncate>
                          {m.payload.slice(0, 80)}
                        </S.Text>
                      </S.Stack>
                    </S.Card>
                  ))}
                  {tab.messages.length === 0 && (
                    <EmptyBox
                      icon="eye"
                      title={t('No messages fetched yet. Click Peek / Fetch above.')}
                    />
                  )}
                </S.Stack>
              </S.ScrollArea>

              <S.Stack direction="col" layout={{ height: '100%', minHeight: 0, surface: 'background' }}>
                {selectedMessage ? (
                  <>
                    <Toolbar px={12} py={6}>
                      <S.Text variant="mono" size="xs" weight="semibold">
                        {selectedMessage.topicOrQueue}
                      </S.Text>
                      {selectedMessage.routingKey && (
                        <S.Badge tone="muted" variant="soft" size="xs">
                          {selectedMessage.routingKey}
                        </S.Badge>
                      )}
                      {selectedMessage.redelivered && (
                        <S.Badge tone="warning" variant="soft" size="xs">
                          {'redelivered'}
                        </S.Badge>
                      )}
                      <Spacer />
                      {selectedMessage.timestamp && (
                        <S.Text variant="mono" size="xs" tone="muted">
                          {new Date(selectedMessage.timestamp).toISOString()}
                        </S.Text>
                      )}
                    </Toolbar>
                    <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
                      <S.CodeEditor
                        value={selectedMessage.payload}
                        language={isJsonText(selectedMessage.payload) ? 'json' : 'plaintext'}
                        readOnly
                        lineNumbers="on"
                        minimap={false}
                        wordWrap="on"
                        layout={{ flex: 1, minHeight: 200 }}
                        onShortcut={onShortcut}
                      />
                    </S.Stack>
                  </>
                ) : (
                  <EmptyBox
                    icon="eye"
                    title={t('Select a message to inspect its payload and headers.')}
                  />
                )}
              </S.Stack>
            </S.SplitPane>
          </S.Stack>
        </S.Stack>
      )}

      {/* Nodes, Connections, Channels, Consumer Groups, Users & Policies */}
      {tab.activeSubTab === 'nodes' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={14} layout={{ p: 12 }}>
            <S.Stack direction="col" gap={8}>
              <SectionHeader title={t('Cluster Nodes')} count={nodes.length} />
              {nodes.length > 0 ? (
                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                  <S.Stack direction="col">
                    <S.Stack
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                    >
                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2, minWidth: 120 }}>
                        {t('Node')}
                      </S.Text>
                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1, minWidth: 90 }}>
                        {t('Role / Type')}
                      </S.Text>
                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 90 }}>
                        {t('Status')}
                      </S.Text>
                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 110 }}>
                        {t('Memory')}
                      </S.Text>
                    </S.Stack>
                    {nodes.map((n) => (
                      <S.Stack
                        key={n.name}
                        direction="row"
                        align="center"
                        gap={8}
                        layout={{ px: 10, py: 7, border: 'bottom' }}
                      >
                        <S.Text variant="mono" size="xs" truncate layout={{ flex: 2, minWidth: 120 }}>
                          {n.name}
                        </S.Text>
                        <S.Text variant="caption" size="xs" truncate layout={{ flex: 1, minWidth: 90 }}>
                          {n.type ?? 'node'}
                        </S.Text>
                        <S.Box layout={{ width: 90 }}>
                          <S.Badge tone={n.running ? 'success' : 'danger'} variant="soft" size="xs">
                            {n.running ? 'running' : 'down'}
                          </S.Badge>
                        </S.Box>
                        <S.Text variant="mono" size="xs" layout={{ width: 110 }}>
                          {n.memUsedBytes !== undefined ? formatBytes(n.memUsedBytes) : '-'}
                        </S.Text>
                      </S.Stack>
                    ))}
                  </S.Stack>
                </S.Box>
              ) : (
                <EmptyBox icon="server" title={t('No node telemetry reported.')} />
              )}
            </S.Stack>

            {connections.length > 0 && (
              <S.Stack direction="col" gap={8}>
                <SectionHeader title={t('Connections')} count={connections.length} />
                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                  <S.Table
                    compact
                    striped
                    columns={[
                      { key: 'name', label: t('Name') },
                      { key: 'user', label: t('User') },
                      { key: 'vhost', label: t('VHost') },
                      { key: 'protocol', label: t('Protocol') },
                      { key: 'state', label: t('State') },
                    ]}
                    rows={connections.map((c) => ({
                      name: c.name,
                      user: c.user ?? '-',
                      vhost: c.vhost ?? '-',
                      protocol: c.protocol ?? '-',
                      state: c.state ?? 'running',
                    }))}
                  />
                </S.Box>
              </S.Stack>
            )}

            {channels.length > 0 && (
              <S.Stack direction="col" gap={8}>
                <SectionHeader title={t('Channels')} count={channels.length} />
                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                  <S.Table
                    compact
                    striped
                    columns={[
                      { key: 'name', label: t('Channel') },
                      { key: 'user', label: t('User') },
                      { key: 'consumerCount', label: t('Consumers') },
                      { key: 'unackedCount', label: t('Unacked') },
                    ]}
                    rows={channels.map((ch) => ({
                      name: ch.name,
                      user: ch.user ?? '-',
                      consumerCount: ch.consumerCount ?? 0,
                      unackedCount: ch.unackedCount ?? 0,
                    }))}
                  />
                </S.Box>
              </S.Stack>
            )}

            {consumerGroups.length > 0 && (
              <S.Stack direction="col" gap={8}>
                <SectionHeader title={t('Consumer Groups')} count={consumerGroups.length} />
                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                  <S.Table
                    compact
                    striped
                    columns={[
                      { key: 'groupId', label: t('Group ID') },
                      { key: 'protocolType', label: t('Protocol') },
                    ]}
                    rows={consumerGroups.map((cg) => ({
                      groupId: cg.groupId,
                      protocolType: cg.protocolType ?? 'consumer',
                    }))}
                  />
                </S.Box>
              </S.Stack>
            )}

            {users.length > 0 && (
              <S.Stack direction="col" gap={8}>
                <SectionHeader title={t('Users & Permissions')} count={users.length} />
                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                  <S.Table
                    compact
                    striped
                    columns={[
                      { key: 'name', label: t('User') },
                      { key: 'tags', label: t('Tags') },
                      { key: 'vhosts', label: t('VHosts') },
                    ]}
                    rows={users.map((u) => ({
                      name: u.name,
                      tags: u.tags.join(', ') || '-',
                      vhosts: (u.permissions ?? []).map((p) => p.vhost).join(', ') || '-',
                    }))}
                  />
                </S.Box>
              </S.Stack>
            )}

            {policies.length > 0 && (
              <S.Stack direction="col" gap={8}>
                <SectionHeader title={t('Policies')} count={policies.length} />
                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                  <S.Table
                    compact
                    striped
                    columns={[
                      { key: 'name', label: t('Policy') },
                      { key: 'vhost', label: t('VHost') },
                      { key: 'pattern', label: t('Pattern') },
                      { key: 'applyTo', label: t('Apply To') },
                    ]}
                    rows={policies.map((p) => ({
                      name: p.name,
                      vhost: p.vhost,
                      pattern: p.pattern,
                      applyTo: p.applyTo ?? 'all',
                    }))}
                  />
                </S.Box>
              </S.Stack>
            )}
          </S.Stack>
        </S.ScrollArea>
      )}

      {/* Footer status strip */}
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
          {`${tab.queues.length} ${entityLabel.toLowerCase()}`}
        </S.Text>
        <S.Text variant="mono" size="xs" tone="muted">
          {`${nodes.length || 1} node(s)`}
        </S.Text>
        <Spacer />
        <S.Text variant="mono" size="xs" tone="muted">
          {driver.serverVersion ?? ''}
        </S.Text>
      </S.Stack>
    </S.Stack>
  );
}

export default MqWorkbenchTab;
