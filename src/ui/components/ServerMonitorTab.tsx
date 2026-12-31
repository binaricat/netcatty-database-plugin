/**
 * Live Server Status Monitor, Auto-Refreshing Processlist & Variables Inspector Tab.
 * Lazy-loaded via React.lazy. Uses host S.MetricChart & S.BiChart (no inline SVG/Canvas).
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { PluginMetricChartSeries } from '@netcatty/plugin-sdk/semantic';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../Icon';
import type {
  ProcessEntry,
  RelationalDriver,
  ServerStatusSnapshot,
  ServerVariableEntry,
} from '../../drivers/types';
import {
  MAX_MONITOR_SAMPLES,
  buildCancelQuerySql,
  buildServerStatusSnapshot,
  buildTerminateSessionSql,
  clampRefreshInterval,
  computeServerDeltaMetrics,
  formatBytesPerSec,
  formatNumber,
  formatRate,
  formatUptime,
  isPgLegacyProcessListError,
  isPgLegacyStatusError,
  parseProcessListResult,
  parseServerVariablesResult,
  parseStatusMapForDialect,
  resolveMonitorProfile,
  statusNumber,
  type ServerDeltaMetrics,
  type StatusSample,
} from '../../sql/serverMonitor';
import { EmptyBox, KpiTile, SectionHeader, Spacer, StatusBanner, Toolbar } from '../semanticKit';
import { isRelationalDriver } from '../sessionManager';
import type { ActiveSession } from '../types';

export interface ServerMonitorTabProps {
  session: ActiveSession;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onOpenSqlInQuery?: (sql: string, title?: string) => void;
  onNotify?: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
}

interface ChartSamplePoint {
  at: number;
  qps: number;
  activeConn: number;
  totalConn: number;
  bytesInPerSec: number;
  bytesOutPerSec: number;
}

export function ServerMonitorTab({
  session,
  t,
  onOpenSqlInQuery,
  onNotify,
}: ServerMonitorTabProps) {
  const profile = useMemo(
    () => resolveMonitorProfile(session.connection.engine),
    [session.connection.engine],
  );
  const readOnly = Boolean(session.connection.readOnly);

  const [subTab, setSubTab] = useState<'overview' | 'processes' | 'variables'>('overview');
  const [refreshSec, setRefreshSec] = useState<number>(5);
  const [paused, setPaused] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<ServerStatusSnapshot | null>(null);
  const [delta, setDelta] = useState<ServerDeltaMetrics | null>(null);
  const [rawStatus, setRawStatus] = useState<Record<string, string>>({});
  const [history, setHistory] = useState<ChartSamplePoint[]>([]);

  const [processes, setProcesses] = useState<ProcessEntry[]>([]);
  const [processFilter, setProcessFilter] = useState('');
  const [hideIdle, setHideIdle] = useState(false);
  const [confirmKill, setConfirmKill] = useState<{
    id: string;
    mode: 'cancel' | 'terminate';
    sql: string;
  } | null>(null);
  const [killingId, setKillingId] = useState<string | null>(null);

  const [variables, setVariables] = useState<ServerVariableEntry[]>([]);
  const [variablesLoaded, setVariablesLoaded] = useState(false);
  const [varFilter, setVarFilter] = useState('');

  const inFlightRef = useRef(false);
  const prevSampleRef = useRef<StatusSample | null>(null);
  const ownSessionRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset history when switching connections
  useEffect(() => {
    prevSampleRef.current = null;
    ownSessionRef.current = null;
    setHistory([]);
    setSnapshot(null);
    setDelta(null);
    setRawStatus({});
    setProcesses([]);
    setVariables([]);
    setVariablesLoaded(false);
    setError(null);
  }, [session.connectionId]);

  const fetchVariables = useCallback(async () => {
    if (!profile || !isRelationalDriver(session.driver)) return;
    const drv = session.driver as RelationalDriver;
    try {
      const res = await drv.query(profile.variablesSql, { maxRows: 2000 });
      if (!mountedRef.current) return;
      const parsed = parseServerVariablesResult(res.results[0]);
      setVariables(parsed);
      setVariablesLoaded(true);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [profile, session.driver]);

  const pollOnce = useCallback(async () => {
    if (!profile || !isRelationalDriver(session.driver)) return;
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);

    const drv = session.driver as RelationalDriver;
    try {
      if (ownSessionRef.current === null) {
        try {
          const ownRes = await drv.query(profile.ownSessionSql, { maxRows: 1 });
          const val = ownRes.results[0]?.rows?.[0]?.[0];
          if (val !== null && val !== undefined) ownSessionRef.current = String(val);
        } catch {
          ownSessionRef.current = '';
        }
      }

      // 1. Server Status
      let statusRes;
      try {
        statusRes = await drv.query(profile.statusSql, { maxRows: 1000 });
      } catch (err) {
        if (profile.fallbackStatusSql && profile.dialect === 'postgres' && isPgLegacyStatusError(err)) {
          statusRes = await drv.query(profile.fallbackStatusSql, { maxRows: 1000 });
        } else {
          throw err;
        }
      }

      const now = Date.now();
      const statusMap = parseStatusMapForDialect(profile.dialect, statusRes.results[0]);
      const sample: StatusSample = { at: now, status: statusMap };
      const nextDelta = computeServerDeltaMetrics(profile.dialect, prevSampleRef.current, sample);
      prevSampleRef.current = sample;

      const snap = buildServerStatusSnapshot({
        engine: session.connection.engine as ServerStatusSnapshot['engine'],
        dialect: profile.dialect,
        status: statusMap,
        variables,
        delta: nextDelta,
        timestamp: now,
      });

      // 2. Processlist
      let procRes;
      try {
        procRes = await drv.query(profile.processListSql, { maxRows: 1000 });
      } catch (err) {
        if (
          profile.fallbackProcessListSql &&
          profile.dialect === 'postgres' &&
          isPgLegacyProcessListError(err)
        ) {
          procRes = await drv.query(profile.fallbackProcessListSql, { maxRows: 1000 });
        } else {
          procRes = null;
        }
      }

      if (!mountedRef.current) return;

      setRawStatus(statusMap);
      setDelta(nextDelta);
      setSnapshot(snap);
      setError(null);
      if (procRes?.results[0]) {
        setProcesses(parseProcessListResult(profile.dialect, procRes.results[0], ownSessionRef.current));
      }
      setHistory((prev) => {
        const next: ChartSamplePoint = {
          at: now,
          qps: Number(nextDelta.qpsOrTps.toFixed(2)),
          activeConn: snap.activeConnections,
          totalConn: snap.totalConnections ?? snap.activeConnections,
          bytesInPerSec: Math.round(nextDelta.bytesInPerSec),
          bytesOutPerSec: Math.round(nextDelta.bytesOutPerSec),
        };
        return [...prev, next].slice(-MAX_MONITOR_SAMPLES);
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setLoading(false);
    }
  }, [profile, session.connection.engine, session.driver, variables]);

  // Initial fetch & polling interval
  useEffect(() => {
    if (!profile) return;
    void pollOnce();
  }, [profile, session.connectionId]);

  useEffect(() => {
    if (!profile || paused || refreshSec <= 0) return;
    const ms = clampRefreshInterval(refreshSec) * 1000;
    const timer = window.setInterval(() => {
      void pollOnce();
    }, ms);
    return () => window.clearInterval(timer);
  }, [profile, paused, refreshSec, pollOnce]);

  useEffect(() => {
    if (subTab === 'variables' && !variablesLoaded && profile) {
      void fetchVariables();
    }
  }, [subTab, variablesLoaded, profile, fetchVariables]);

  const handleRequestKill = useCallback(
    (entry: ProcessEntry, mode: 'cancel' | 'terminate') => {
      if (!profile) return;
      try {
        const sql =
          mode === 'cancel'
            ? buildCancelQuerySql(profile.dialect, entry.id)
            : buildTerminateSessionSql(profile.dialect, entry.id);
        setConfirmKill({ id: entry.id, mode, sql });
      } catch (err) {
        onNotify?.('error', err instanceof Error ? err.message : String(err));
      }
    },
    [onNotify, profile],
  );

  const handleExecuteKill = useCallback(async () => {
    if (!confirmKill || !isRelationalDriver(session.driver)) return;
    if (readOnly) {
      onNotify?.('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    setKillingId(confirmKill.id);
    try {
      await (session.driver as RelationalDriver).query(confirmKill.sql, { maxRows: 10 });
      onNotify?.('success', `${t('Executed')}: ${confirmKill.sql}`);
      setConfirmKill(null);
      void pollOnce();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onNotify?.('error', msg);
    } finally {
      if (mountedRef.current) setKillingId(null);
    }
  }, [confirmKill, onNotify, pollOnce, readOnly, session.driver, t]);

  const filteredProcesses = useMemo(() => {
    const q = processFilter.trim().toLowerCase();
    return processes.filter((p) => {
      if (hideIdle) {
        const st = (p.state || p.command || '').toLowerCase();
        if (st === 'sleep' || st === 'idle' || st === 'sleeping') return false;
      }
      if (!q) return true;
      return (
        p.id.toLowerCase().includes(q) ||
        p.user.toLowerCase().includes(q) ||
        (p.database ?? '').toLowerCase().includes(q) ||
        (p.host ?? '').toLowerCase().includes(q) ||
        (p.state ?? '').toLowerCase().includes(q) ||
        (p.sql ?? '').toLowerCase().includes(q)
      );
    });
  }, [processes, processFilter, hideIdle]);

  const filteredVariables = useMemo(() => {
    const q = varFilter.trim().toLowerCase();
    if (!q) return variables;
    return variables.filter(
      (v) =>
        v.name.toLowerCase().includes(q) ||
        v.value.toLowerCase().includes(q) ||
        (v.description ?? '').toLowerCase().includes(q),
    );
  }, [variables, varFilter]);

  const qpsSeries: PluginMetricChartSeries[] = useMemo(
    () => [
      {
        id: 'qps',
        label: profile?.qpsLabel ?? 'QPS',
        color: 'primary',
        unit: 'count',
        points: history.map((pt) => ({ at: pt.at, value: pt.qps })),
      },
    ],
    [history, profile?.qpsLabel],
  );

  const connSeries: PluginMetricChartSeries[] = useMemo(
    () => [
      {
        id: 'active',
        label: t('Active'),
        color: 'emerald',
        unit: 'count',
        points: history.map((pt) => ({ at: pt.at, value: pt.activeConn })),
      },
      {
        id: 'total',
        label: t('Total'),
        color: 'sky',
        unit: 'count',
        points: history.map((pt) => ({ at: pt.at, value: pt.totalConn })),
      },
    ],
    [history, t],
  );

  const trafficSeries: PluginMetricChartSeries[] = useMemo(
    () => [
      {
        id: 'in',
        label: profile?.dialect === 'postgres' ? 'WAL/s' : t('Traffic In'),
        color: 'violet',
        unit: 'bytes/s',
        points: history.map((pt) => ({ at: pt.at, value: pt.bytesInPerSec })),
      },
      ...(profile?.dialect === 'mysql' || profile?.dialect === 'clickhouse'
        ? [
            {
              id: 'out',
              label: t('Traffic Out'),
              color: 'amber' as const,
              unit: 'bytes/s' as const,
              points: history.map((pt) => ({ at: pt.at, value: pt.bytesOutPerSec })),
            },
          ]
        : []),
    ],
    [history, profile?.dialect, t],
  );

  const commandBreakdown = useMemo(() => {
    if (!profile) return null;
    if (profile.dialect === 'mysql') {
      const cats = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
      const vals = [
        statusNumber(rawStatus, 'Com_select'),
        statusNumber(rawStatus, 'Com_insert'),
        statusNumber(rawStatus, 'Com_update'),
        statusNumber(rawStatus, 'Com_delete'),
      ];
      if (vals.every((v) => v === 0)) return null;
      return { title: t('Cumulative DML Breakdown'), categories: cats, values: vals };
    }
    if (profile.dialect === 'postgres') {
      const cats = ['Returned', 'Fetched', 'Inserted', 'Updated', 'Deleted'];
      const vals = [
        statusNumber(rawStatus, 'tup_returned'),
        statusNumber(rawStatus, 'tup_fetched'),
        statusNumber(rawStatus, 'tup_inserted'),
        statusNumber(rawStatus, 'tup_updated'),
        statusNumber(rawStatus, 'tup_deleted'),
      ];
      if (vals.every((v) => v === 0)) return null;
      return { title: t('Tuple Activity Breakdown'), categories: cats, values: vals };
    }
    return null;
  }, [profile, rawStatus, t]);

  const refreshOptions = useMemo(
    () => [
      { value: '0', label: t('Manual') },
      { value: '2', label: '2s' },
      { value: '5', label: '5s' },
      { value: '10', label: '10s' },
      { value: '30', label: '30s' },
    ],
    [t],
  );

  if (!profile) {
    return (
      <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background', p: 24 }}>
        <S.Card padding={16} layout={{ maxWidth: 540 }}>
          <S.Stack direction="col" gap={8}>
            <S.Stack direction="row" align="center" gap={8}>
              <Icon name="server" size={16} />
              <S.Text variant="h3" size="md" weight="semibold">
                {t('Server Monitor')}
              </S.Text>
            </S.Stack>
            <S.Text variant="body" tone="muted" size="sm">
              {t('Server status monitoring is supported for MySQL, MariaDB, TiDB, OceanBase, PostgreSQL, openGauss, Kingbase, SQL Server, and ClickHouse connections.')}
            </S.Text>
          </S.Stack>
        </S.Card>
      </S.Stack>
    );
  }

  return (
    <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}>
      {/* Top Toolbar */}
      <Toolbar>
        <S.Tabs
          variant="pill"
          value={subTab}
          items={[
            { id: 'overview', label: t('Overview') },
            { id: 'processes', label: t('Processlist'), badge: processes.length },
            { id: 'variables', label: t('Variables'), badge: variables.length || undefined },
          ]}
          onChange={(id) => setSubTab(id as 'overview' | 'processes' | 'variables')}
        />

        <S.Badge tone="muted" variant="soft" size="xs">
          {session.connection.engine}
        </S.Badge>
        {snapshot && (
          <S.Text variant="mono" tone="muted" size="xs">
            {`${t('Uptime')}: ${formatUptime(snapshot.uptimeSeconds)}`}
          </S.Text>
        )}

        <Spacer />

        <S.Stack direction="row" align="center" gap={6}>
          <S.Select
            size="xs"
            value={String(refreshSec)}
            options={refreshOptions}
            onChange={(val) => setRefreshSec(Number(val))}
          />
          <S.Button
            variant={paused ? 'secondary' : 'ghost'}
            size="xs"
            onClick={() => setPaused((p) => !p)}
          >
            <Icon name={paused ? 'play' : 'square'} size={12} />
            {paused ? t('Resume') : t('Pause')}
          </S.Button>
          <S.Button
            variant="secondary"
            size="xs"
            disabled={loading}
            onClick={() => {
              void pollOnce();
              if (subTab === 'variables') void fetchVariables();
            }}
          >
            <Icon name={loading ? 'loader' : 'refresh'} size={12} />
            {t('Refresh')}
          </S.Button>
        </S.Stack>
      </Toolbar>

      {error && (
        <S.Box layout={{ px: 12, pt: 8, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={error} />
        </S.Box>
      )}

      {/* SUB-TAB 1: OVERVIEW */}
      {subTab === 'overview' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={14} layout={{ p: 14 }}>
            {/* Borderless KPI Strip */}
            <S.Stack direction="row" gap={10} wrap>
              <KpiTile
                label={profile.qpsLabel}
                value={delta ? formatRate(delta.qpsOrTps) : '--'}
                sub={t('per second')}
                tone="primary"
              />
              <KpiTile
                label={t('Active / Total Conn')}
                value={
                  snapshot
                    ? `${snapshot.activeConnections} / ${snapshot.totalConnections ?? snapshot.activeConnections}`
                    : '--'
                }
                sub={
                  snapshot?.idleConnections !== undefined
                    ? `${snapshot.idleConnections} ${t('idle')}`
                    : t('sessions')
                }
              />
              <KpiTile
                label={profile.cacheLabel}
                value={snapshot?.cacheHitRatio !== undefined ? `${snapshot.cacheHitRatio.toFixed(2)}%` : '--'}
                sub={t('buffer ratio')}
                tone={
                  snapshot?.cacheHitRatio !== undefined && snapshot.cacheHitRatio >= 95
                    ? 'success'
                    : 'default'
                }
              />
              <KpiTile
                label={profile.dialect === 'postgres' ? 'WAL Rate' : t('Traffic In / Out')}
                value={
                  delta
                    ? profile.dialect === 'postgres'
                      ? formatBytesPerSec(delta.walBytesPerSec ?? 0)
                      : `${formatBytesPerSec(delta.bytesInPerSec)} / ${formatBytesPerSec(delta.bytesOutPerSec)}`
                    : '--'
                }
                sub={
                  snapshot?.slowQueries !== undefined
                    ? `${t('Slow Queries')}: ${formatNumber(snapshot.slowQueries)}`
                    : snapshot?.deadlocks !== undefined
                      ? `${t('Deadlocks')}: ${formatNumber(snapshot.deadlocks)}`
                      : t('throughput')
                }
              />
            </S.Stack>

            {/* Live Metric Charts Grid */}
            <S.Grid columns={2} gap={12}>
              <S.Card padding={12}>
                <S.Stack direction="col" gap={8}>
                  <SectionHeader
                    title={`${profile.qpsLabel} (${t('Live')})`}
                    subtitle={delta ? `${formatRate(delta.qpsOrTps)} /s` : undefined}
                  />
                  <S.MetricChart
                    variant="area"
                    series={qpsSeries}
                    height={170}
                    showGrid
                    showAxes
                    interactive
                    emptyText={t('Collecting samples...')}
                  />
                </S.Stack>
              </S.Card>

              <S.Card padding={12}>
                <S.Stack direction="col" gap={8}>
                  <SectionHeader
                    title={t('Connections')}
                    subtitle={snapshot ? `${snapshot.activeConnections} active` : undefined}
                  />
                  <S.MetricChart
                    variant="line"
                    series={connSeries}
                    height={170}
                    showGrid
                    showAxes
                    showLegend
                    interactive
                    emptyText={t('Collecting samples...')}
                  />
                </S.Stack>
              </S.Card>

              {(profile.dialect === 'mysql' || profile.dialect === 'postgres' || profile.dialect === 'clickhouse') && (
                <S.Card padding={12}>
                  <S.Stack direction="col" gap={8}>
                    <SectionHeader
                      title={profile.dialect === 'postgres' ? t('WAL Throughput') : t('Network Traffic')}
                    />
                    <S.MetricChart
                      variant="line"
                      series={trafficSeries}
                      height={170}
                      showGrid
                      showAxes
                      showLegend
                      interactive
                      emptyText={t('Collecting samples...')}
                    />
                  </S.Stack>
                </S.Card>
              )}

              {commandBreakdown && (
                <S.Card padding={12}>
                  <S.Stack direction="col" gap={8}>
                    <SectionHeader title={commandBreakdown.title} />
                    <S.BiChart
                      type="bar"
                      categories={commandBreakdown.categories}
                      series={[{ id: 'ops', name: t('Count'), data: commandBreakdown.values, color: 'primary' }]}
                      valueFormat="compact"
                      height={170}
                      showGrid
                    />
                  </S.Stack>
                </S.Card>
              )}
            </S.Grid>

            {/* Detailed Key-Value Metrics Table */}
            {snapshot && snapshot.metrics.length > 0 && (
              <S.Card padding={12}>
                <S.Stack direction="col" gap={8}>
                  <SectionHeader
                    title={t('Server Counters')}
                    count={`${snapshot.metrics.length} metrics`}
                  />
                  <S.Box surface="card" border="all" radius="none" overflow="hidden">
                    <S.Table
                      compact
                      striped
                      columns={[
                        { key: 'group', label: t('Group') },
                        { key: 'label', label: t('Metric') },
                        { key: 'key', label: t('Key') },
                        { key: 'value', label: t('Value') },
                      ]}
                      rows={snapshot.metrics.map((m) => ({
                        group: m.group || 'General',
                        label: m.label,
                        key: m.key,
                        value: m.value,
                      }))}
                    />
                  </S.Box>
                </S.Stack>
              </S.Card>
            )}
          </S.Stack>
        </S.ScrollArea>
      )}

      {/* SUB-TAB 2: PROCESSLIST */}
      {subTab === 'processes' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 14 }}>
            <S.Stack direction="row" align="center" gap={8} wrap>
              <S.Input
                type="search"
                size="xs"
                placeholder={t('Filter by user, db, state, or SQL...')}
                value={processFilter}
                onChange={setProcessFilter}
                layout={{ width: 260 }}
              />
              <S.Checkbox
                checked={hideIdle}
                label={t('Hide idle / sleep')}
                onChange={setHideIdle}
              />
              <Spacer />
              {readOnly && (
                <S.Badge tone="warning" variant="soft" size="xs">
                  {t('Read-Only')}
                </S.Badge>
              )}
              <S.Text variant="mono" tone="muted" size="xs">
                {`${filteredProcesses.length} / ${processes.length}`}
              </S.Text>
            </S.Stack>

            {confirmKill && (
              <StatusBanner
                tone="danger"
                icon="alert-circle"
                title={confirmKill.mode === 'cancel' ? t('Cancel Query') : t('Terminate Session')}
                message={
                  <S.Text variant="mono" size="xs" tone="danger" selectable>
                    {confirmKill.sql}
                  </S.Text>
                }
                actions={
                  <>
                    <S.Button
                      variant="ghost"
                      size="xs"
                      onClick={() => setConfirmKill(null)}
                    >
                      {t('Cancel')}
                    </S.Button>
                    <S.Button
                      variant="destructive"
                      size="xs"
                      disabled={readOnly || killingId === confirmKill.id}
                      onClick={() => void handleExecuteKill()}
                    >
                      <Icon name={killingId === confirmKill.id ? 'loader' : 'check'} size={12} />
                      {t('Confirm')}
                    </S.Button>
                  </>
                }
              />
            )}

            <S.Box surface="card" border="all" radius="none" overflow="hidden">
              <S.ScrollArea axis="x">
                <S.Stack direction="col" layout={{ minWidth: 880 }}>
                  {/* Column Header */}
                  <S.Stack
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                  >
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 90, flexShrink: 0 }}>
                      ID
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 100, flexShrink: 0 }}>
                      {t('User')}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 130, flexShrink: 0 }}>
                      {t('Host')}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 100, flexShrink: 0 }}>
                      {t('Database')}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 130, flexShrink: 0 }}>
                      {t('State')}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 58, flexShrink: 0 }}>
                      {t('Time')}
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1, minWidth: 160 }}>
                      SQL
                    </S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 150, flexShrink: 0 }}>
                      {t('Actions')}
                    </S.Text>
                  </S.Stack>

                  {/* Process Rows */}
                  {filteredProcesses.map((proc) => {
                    const isActive =
                      (proc.state || '').toLowerCase().includes('active') ||
                      (proc.command || '').toLowerCase() === 'query';
                    return (
                      <S.Stack
                        key={proc.id}
                        direction="row"
                        align="center"
                        gap={8}
                        layout={{
                          px: 10,
                          py: 6,
                          border: 'bottom',
                          opacity: proc.isCurrentSession ? 0.7 : 1,
                        }}
                      >
                        <S.Stack direction="row" align="center" gap={4} layout={{ width: 90, flexShrink: 0 }}>
                          <S.Text variant="mono" size="xs" truncate>
                            {proc.id}
                          </S.Text>
                          {proc.isCurrentSession && (
                            <S.Badge tone="muted" variant="soft" size="xs">
                              self
                            </S.Badge>
                          )}
                        </S.Stack>

                        <S.Text variant="mono" size="xs" truncate layout={{ width: 100, flexShrink: 0 }}>
                          {proc.user}
                        </S.Text>

                        <S.Text variant="mono" tone="muted" size="xs" truncate layout={{ width: 130, flexShrink: 0 }}>
                          {proc.host || '-'}
                        </S.Text>

                        <S.Text variant="mono" size="xs" truncate layout={{ width: 100, flexShrink: 0 }}>
                          {proc.database || '-'}
                        </S.Text>

                        <S.Stack direction="row" align="center" gap={4} layout={{ width: 130, flexShrink: 0, minWidth: 0 }}>
                          <S.Badge tone={isActive ? 'success' : 'muted'} variant="soft" size="xs">
                            {proc.state || proc.command || '-'}
                          </S.Badge>
                          {proc.waitEvent && (
                            <S.Text variant="mono" tone="muted" size="xs" truncate>
                              {proc.waitEvent}
                            </S.Text>
                          )}
                        </S.Stack>

                        <S.Text variant="mono" size="xs" layout={{ width: 58, flexShrink: 0 }}>
                          {`${proc.durationSec ?? 0}s`}
                        </S.Text>

                        <S.Text
                          variant="mono"
                          size="xs"
                          tone={proc.sql ? 'default' : 'muted'}
                          truncate
                          selectable
                          layout={{ flex: 1, minWidth: 160 }}
                        >
                          {proc.sql || '-'}
                        </S.Text>

                        <S.Stack direction="row" align="center" gap={4} layout={{ width: 150, flexShrink: 0 }}>
                          {proc.sql && onOpenSqlInQuery && (
                            <S.Button
                              variant="ghost"
                              size="xs"
                              title={t('Open in Query')}
                              onClick={() => onOpenSqlInQuery(proc.sql!, `Process ${proc.id}`)}
                            >
                              SQL
                            </S.Button>
                          )}
                          {profile.supportsCancelQuery && !proc.isCurrentSession && (
                            <S.Button
                              variant="ghost"
                              size="xs"
                              disabled={readOnly}
                              onClick={() => handleRequestKill(proc, 'cancel')}
                            >
                              {t('Cancel')}
                            </S.Button>
                          )}
                          {profile.supportsTerminateSession && !proc.isCurrentSession && (
                            <S.Button
                              variant="destructive"
                              size="xs"
                              disabled={readOnly}
                              onClick={() => handleRequestKill(proc, 'terminate')}
                            >
                              {t('Kill')}
                            </S.Button>
                          )}
                        </S.Stack>
                      </S.Stack>
                    );
                  })}

                  {filteredProcesses.length === 0 && (
                    <S.Stack direction="row" align="center" justify="center" layout={{ p: 20 }}>
                      <S.Text variant="caption" tone="muted" size="sm">
                        {t('No matching server sessions.')}
                      </S.Text>
                    </S.Stack>
                  )}
                </S.Stack>
              </S.ScrollArea>
            </S.Box>
          </S.Stack>
        </S.ScrollArea>
      )}

      {/* SUB-TAB 3: VARIABLES / SETTINGS */}
      {subTab === 'variables' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={10} layout={{ p: 14 }}>
            <S.Stack direction="row" align="center" gap={8}>
              <S.Input
                type="search"
                size="xs"
                placeholder={t('Search server variables / settings...')}
                value={varFilter}
                onChange={setVarFilter}
                layout={{ width: 280 }}
              />
              <Spacer />
              <S.Text variant="mono" tone="muted" size="xs">
                {`${filteredVariables.length} / ${variables.length}`}
              </S.Text>
            </S.Stack>

            {filteredVariables.length > 0 ? (
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Table
                  compact
                  striped
                  columns={[
                    { key: 'name', label: t('Variable') },
                    { key: 'value', label: t('Value') },
                    { key: 'description', label: t('Description') },
                  ]}
                  rows={filteredVariables.slice(0, 500).map((entry) => ({
                    name: entry.name,
                    value: entry.value,
                    description: entry.description || '',
                  }))}
                />
              </S.Box>
            ) : (
              <EmptyBox
                icon={variablesLoaded ? 'search' : 'loader'}
                title={variablesLoaded ? t('No matching variables.') : t('Loading server variables...')}
              />
            )}
          </S.Stack>
        </S.ScrollArea>
      )}
    </S.Stack>
  );
}

export default ServerMonitorTab;
