/**
 * Clean, generous Netcatty-native Welcome / Empty State screen when no tab is active.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import React from 'react';
import { Icon, type IconName } from '../../Icon';
import { driverById } from '../../driverRegistry';
import { EmptyBox, SectionHeader, Spacer } from '../semanticKit';
import type { SavedConnection } from '../types';
import { EngineIcon, EnvColorDot } from './EngineBadge';

export interface WelcomeViewProps {
  connections: SavedConnection[];
  connectedIds: Set<string>;
  connectingId: string | null;
  theme: string;
  compact?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onNewConnection: () => void;
  onOpenSqliteFile: () => void;
  onLaunchSampleSqlite: () => void;
  onOpenSyntheticGraph?: () => void;
  onImportConnections?: () => void;
  onExportConnections?: () => void;
  onConnect: (conn: SavedConnection) => void;
  onEdit: (conn: SavedConnection) => void;
}

function QuickActionCard({
  icon,
  title,
  subtitle,
  primary = false,
  onClick,
}: {
  icon: IconName;
  title: string;
  subtitle: string;
  primary?: boolean;
  onClick: () => void;
}) {
  return (
    <S.Card
      padding={12}
      interactive
      tone={primary ? 'primary' : 'default'}
      onClick={onClick}
    >
      <S.Stack direction="row" align="center" gap={10}>
        <S.Box
          surface={primary ? 'primary-soft' : 'subtle'}
          radius="md"
          layout={{ p: 8, flexShrink: 0 }}
        >
          <Icon name={icon} size={16} />
        </S.Box>
        <S.Stack direction="col" gap={2} layout={{ flex: 1, minWidth: 0 }}>
          <S.Text variant="body" size="md" weight="semibold" truncate>
            {title}
          </S.Text>
          <S.Text variant="caption" tone="muted" size="xs">
            {subtitle}
          </S.Text>
        </S.Stack>
        <Icon name="arrow-right" size={14} />
      </S.Stack>
    </S.Card>
  );
}

export function WelcomeView({
  connections,
  connectedIds,
  connectingId,
  theme,
  compact = false,
  t,
  onNewConnection,
  onOpenSqliteFile,
  onLaunchSampleSqlite,
  onOpenSyntheticGraph,
  onImportConnections,
  onExportConnections,
  onConnect,
  onEdit,
}: WelcomeViewProps) {
  return (
    <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0, surface: 'background' }}>
      <S.Stack
        direction="col"
        gap={20}
        layout={{ maxWidth: 960, width: '100%', px: compact ? 16 : 28, py: 24 }}
      >
        <S.Stack direction="col" gap={6}>
          <S.Stack direction="row" align="center" gap={10}>
            <S.Box surface="primary-soft" radius="md" layout={{ p: 7, flexShrink: 0 }}>
              <Icon name="database" size={18} />
            </S.Box>
            <S.Text variant="h1" size="xl" weight="bold">
              {t('Database Workbench')}
            </S.Text>
          </S.Stack>
          <S.Text variant="body" tone="muted" size="sm">
            {t(
              'Connect to PostgreSQL, MySQL, SQL Server, SQLite, Neo4j, ClickHouse, Redis, MongoDB, Elasticsearch, Qdrant, InfluxDB, Trino, and etcd directly inside Netcatty.',
            )}
          </S.Text>
        </S.Stack>

        <S.Grid columns={compact ? 1 : onOpenSyntheticGraph ? 2 : 3} gap={10}>
          <QuickActionCard
            icon="plus"
            title={t('New Connection')}
            subtitle={t('Configure supported database engines with TLS & SSH tunnels')}
            primary
            onClick={onNewConnection}
          />
          <QuickActionCard
            icon="folder"
            title={t('Open Local SQLite File')}
            subtitle={t('Inspect and edit any .db / .sqlite file locally')}
            onClick={onOpenSqliteFile}
          />
          <QuickActionCard
            icon="sparkles"
            title={t('Launch Sample SQLite')}
            subtitle={t('Explore pre-seeded customers, products, and orders')}
            onClick={onLaunchSampleSqlite}
          />
          {onOpenSyntheticGraph && (
            <QuickActionCard
              icon="sparkles"
              title={t('Open Synthetic Graph')}
              subtitle={t('Explore an in-memory property graph fixture without a live server')}
              onClick={onOpenSyntheticGraph}
            />
          )}
        </S.Grid>

        <S.Stack direction="col" gap={10}>
          <SectionHeader
            title={t('Saved Connections')}
            count={connections.length}
            actions={
              <>
                {onImportConnections && (
                  <S.Button variant="ghost" size="xs" onClick={onImportConnections}>
                    {t('Import JSON / DBeaver')}
                  </S.Button>
                )}
                {onExportConnections && connections.length > 0 && (
                  <S.Button variant="ghost" size="xs" onClick={onExportConnections}>
                    {t('Export Connections')}
                  </S.Button>
                )}
              </>
            }
          />

          {connections.length === 0 ? (
            <S.Card padding={16} tone="muted">
              <EmptyBox
                icon="unplug"
                title={t('No connections yet')}
                description={t('Create a connection or open a local SQLite database to start querying.')}
              />
            </S.Card>
          ) : (
            <S.Grid columns={compact ? 1 : 2} gap={10}>
              {connections.map((conn) => {
                const profile = driverById(conn.engine);
                const isOnline = connectedIds.has(conn.id);
                const isConnecting = connectingId === conn.id;
                const endpoint =
                  conn.engine === 'sqlite'
                    ? conn.sqliteFileName || (conn.sqliteMode === 'demo' ? 'Sample DB' : 'In-Memory')
                    : `${conn.host || '127.0.0.1'}:${conn.port}${conn.database ? ` / ${conn.database}` : ''}`;
                return (
                  <S.Card
                    key={conn.id}
                    padding={12}
                    interactive={!isConnecting}
                    selected={isOnline}
                    tone={isOnline ? 'success' : 'default'}
                    onClick={() => {
                      if (!isConnecting) onConnect(conn);
                    }}
                  >
                    <S.Stack direction="row" align="start" gap={10}>
                      <S.Box surface="subtle" radius="md" layout={{ p: 6, flexShrink: 0 }}>
                        <EngineIcon engine={conn.engine} theme={theme} size={26} />
                      </S.Box>
                      <S.Stack direction="col" gap={4} layout={{ flex: 1, minWidth: 0 }}>
                        <S.Stack direction="row" align="center" gap={6}>
                          <EnvColorDot color={conn.color} />
                          <S.Text variant="body" size="md" weight="semibold" truncate layout={{ flex: 1 }}>
                            {conn.name}
                          </S.Text>
                          {isOnline && (
                            <S.Badge tone="success" variant="soft" size="xs">
                              {t('Connected')}
                            </S.Badge>
                          )}
                          {isConnecting && (
                            <S.Badge tone="primary" variant="soft" size="xs">
                              {t('Connecting...')}
                            </S.Badge>
                          )}
                        </S.Stack>
                        <S.Text variant="mono" tone="muted" size="xs" truncate>
                          {endpoint}
                        </S.Text>
                        <S.Stack direction="row" align="center" gap={4} wrap>
                          <S.Badge tone="muted" variant="soft" size="xs">
                            {profile?.label ?? conn.engine}
                          </S.Badge>
                          {conn.group && (
                            <S.Badge tone="default" variant="outline" size="xs">
                              {conn.group}
                            </S.Badge>
                          )}
                          {conn.readOnly && (
                            <S.Badge tone="warning" variant="soft" size="xs">
                              {t('Read-Only')}
                            </S.Badge>
                          )}
                          {conn.sshTunnel.enabled && (
                            <S.Badge tone="primary" variant="soft" size="xs">
                              {`SSH${conn.sshTunnel.hostLabel ? `: ${conn.sshTunnel.hostLabel}` : ''}`}
                            </S.Badge>
                          )}
                          <Spacer />
                          <S.Button
                            variant="ghost"
                            size="xs"
                            title={t('Edit')}
                            onClick={() => onEdit(conn)}
                          >
                            <Icon name="settings" size={13} />
                          </S.Button>
                        </S.Stack>
                      </S.Stack>
                    </S.Stack>
                  </S.Card>
                );
              })}
            </S.Grid>
          )}
        </S.Stack>
      </S.Stack>
    </S.ScrollArea>
  );
}
