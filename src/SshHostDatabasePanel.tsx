import * as S from '@netcatty/plugin-sdk/semantic';
import { FormField, Spacer, StatusBanner } from './ui/semanticKit';
import React, { useEffect, useState } from 'react';
import type { PluginContext } from '@netcatty/plugin-sdk';
import type { SelectedSshHost } from './hostStreamEndpoint';
import type { SshHostSqlEngine } from './sshHostSqlSession';
import { useSshHostDatabase } from './useSshHostDatabase';
import type { Translate } from './i18n';

const DEFAULT_ENDPOINTS: Record<SshHostSqlEngine, string> = {
  postgres: 'tcp://127.0.0.1:5432',
  mysql: 'tcp://127.0.0.1:3306',
};

export function SshHostDatabasePanel({
  context,
  selectedHost,
  t,
}: {
  context: PluginContext;
  selectedHost: SelectedSshHost;
  t: Translate;
}) {
  const vm = useSshHostDatabase(context, selectedHost);
  const [engine, setEngine] = useState<SshHostSqlEngine>('postgres');
  const [endpoint, setEndpoint] = useState(DEFAULT_ENDPOINTS.postgres);
  const [database, setDatabase] = useState('postgres');
  const [schema, setSchema] = useState('public');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  useEffect(() => {
    setUsername('');
    setPassword('');
  }, [selectedHost]);

  const handleEngineChange = (next: SshHostSqlEngine) => {
    setEngine(next);
    setEndpoint(DEFAULT_ENDPOINTS[next]);
    if (next === 'postgres') {
      if (!database || database === 'mysql') setDatabase('postgres');
      setSchema('public');
    } else {
      if (database === 'postgres') setDatabase('');
      setSchema('');
    }
  };

  const connected = vm.status === 'connected';
  const connect = () => {
    const currentPassword = password;
    const currentUsername = username.trim();
    setPassword('');
    void vm.controller.connect({
      engine,
      endpoint,
      database: database.trim(),
      schema: engine === 'postgres' ? (schema.trim() || 'public') : database.trim(),
      username: currentUsername,
      password: currentPassword,
    });
  };

  if (!vm.hostStreamsEnabled) {
    return (
      <S.Stack direction="col" gap={10}>
        <S.Stack direction="row" align="center" gap={8}>
          <S.Text variant="h2" size="md" weight="semibold">{t('SSH host database')}</S.Text>
          <S.Badge tone="muted" variant="soft" size="xs">{t('Unavailable')}</S.Badge>
        </S.Stack>
        <StatusBanner
          tone="warning"
          message={t('This Netcatty host has not enabled network.host-byte-streams. Upgrade Netcatty or enable host byte streams to connect databases over SSH.')}
        />
      </S.Stack>
    );
  }

  return (
    <S.Stack direction="col" gap={10}>
      <S.Stack direction="row" align="center" gap={8} wrap>
        <S.Text variant="h2" size="md" weight="semibold">
          {`${t('SSH host database')} · ${selectedHost.metadata.label.slice(0, 128)}`}
        </S.Text>
        <S.Badge tone={connected ? 'success' : 'muted'} variant="soft" size="xs">
          {vm.status === 'connected'
            ? t('Connected · SSH stream / read only')
            : vm.status === 'connecting'
              ? t('Connecting…')
              : vm.status === 'closed'
                ? t('Connection closed')
                : t('Not connected')}
        </S.Badge>
        <Spacer />
        <S.Button
          variant="secondary"
          size="xs"
          disabled={vm.status === 'disconnected'}
          onClick={() => vm.controller.disconnect()}
        >
          {vm.status === 'connecting' ? t('Cancel connection') : t('Disconnect')}
        </S.Button>
      </S.Stack>

      <S.Text variant="caption" tone="muted" size="xs">
        {t('Connects through the selected Netcatty SSH host using bounded host byte streams. Netcatty confirms every destination; SSH credentials stay in Netcatty.')}
      </S.Text>

      <S.Stack direction="row" align="end" gap={8} wrap>
        <FormField label={t('Engine')} width={200}>
          <S.Select
            size="sm"
            value={engine}
            disabled={connected || vm.busy}
            options={[
              { value: 'postgres', label: 'PostgreSQL (SCRAM-SHA-256)' },
              { value: 'mysql', label: 'MySQL / MariaDB' },
            ]}
            onChange={(value) => handleEngineChange(value as SshHostSqlEngine)}
          />
        </FormField>
        <FormField label={t('Destination on SSH host')} flex={1}>
          <S.Input
            size="sm"
            placeholder={DEFAULT_ENDPOINTS[engine]}
            value={endpoint}
            disabled={connected || vm.busy}
            onChange={(value) => setEndpoint(value.slice(0, 512))}
          />
        </FormField>
        <FormField label={t('Database')} width={150}>
          <S.Input
            size="sm"
            value={database}
            disabled={connected || vm.busy}
            onChange={(value) => setDatabase(value.slice(0, 128))}
          />
        </FormField>
        {engine === 'postgres' && (
          <FormField label={t('Schema')} width={130}>
            <S.Input
              size="sm"
              value={schema}
              disabled={connected || vm.busy}
              onChange={(value) => setSchema(value.slice(0, 128))}
            />
          </FormField>
        )}
        <FormField label={t('Username')} width={140}>
          <S.Input
            size="sm"
            value={username}
            disabled={connected || vm.busy}
            onChange={(value) => setUsername(value.slice(0, 128))}
          />
        </FormField>
        <FormField label={t('Password')} width={140}>
          <S.Input
            size="sm"
            type="password"
            value={password}
            disabled={connected || vm.busy}
            onChange={(value) => setPassword(value.slice(0, 1024))}
          />
        </FormField>
        <S.Button
          variant="primary"
          size="sm"
          disabled={connected || vm.busy || !endpoint.trim() || !database.trim() || !username.trim()}
          onClick={connect}
        >
          {t('Connect DB via SSH')}
        </S.Button>
      </S.Stack>

      <S.Text variant="caption" tone="muted" size="xs">
        {t('Database credentials are used for this session only and are never saved. All queries run inside bounded read-only transactions.')}
      </S.Text>
      {vm.error && (
        <StatusBanner
          tone="danger"
          message={t('Database operation: {code}. No automatic retry.', { code: vm.error })}
        />
      )}

      {connected && (
        <S.Stack direction="col" gap={10}>
          <S.Stack direction="row" align="center" gap={6} wrap>
            <S.Button
              variant="secondary"
              size="xs"
              disabled={vm.busy}
              onClick={() => void vm.controller.listTables(engine === 'postgres' ? schema : database)}
            >
              {t('List tables')}
            </S.Button>
            {vm.selectedTable && (
              <S.Button
                variant="primary"
                size="xs"
                disabled={vm.busy || !vm.columns.length}
                onClick={() => void vm.controller.readSelectedTable(50)}
              >
                {t('Read rows (read-only)')}
              </S.Button>
            )}
          </S.Stack>

          <S.Grid columns={2} gap={10}>
            <S.Card padding={8}>
              <S.Stack direction="col" gap={4}>
                <S.Text variant="body" size="sm" weight="semibold">{t('Tables')}</S.Text>
                {vm.tables.map((item) => (
                  <S.Button
                    key={item.name}
                    variant={vm.selectedTable === item.name ? 'primary' : 'secondary'}
                    size="xs"
                    active={vm.selectedTable === item.name}
                    disabled={vm.busy}
                    onClick={() => void vm.controller.selectTable(item.name)}
                  >
                    {`${item.name} (${item.kind})`}
                  </S.Button>
                ))}
                {!vm.tables.length && (
                  <S.Text variant="caption" tone="muted" size="xs">
                    {t('Click List tables to inspect visible tables.')}
                  </S.Text>
                )}
              </S.Stack>
            </S.Card>

            <S.Card padding={8}>
              <S.Stack direction="col" gap={8}>
                <S.Text variant="body" size="sm" weight="semibold">
                  {vm.selectedTable ? `${vm.schema}.${vm.selectedTable}` : t('Table preview')}
                </S.Text>
                {vm.selectedTable && vm.columns.length > 0 && (
                  <S.ScrollArea axis="both" layout={{ surface: 'card', border: 'all', radius: 'md' }}>
                    <S.Table
                      compact
                      striped
                      columns={[
                        { key: 'name', label: t('Column') },
                        { key: 'dataType', label: t('Type') },
                        { key: 'nullable', label: t('Nullable') },
                      ]}
                      rows={vm.columns.map((col) => ({
                        name: col.name,
                        dataType: col.dataType,
                        nullable: col.nullable ? t('Yes') : t('No'),
                      }))}
                    />
                  </S.ScrollArea>
                )}
                {vm.selectedTable && vm.result && (
                  <S.ScrollArea axis="both" layout={{ surface: 'card', border: 'all', radius: 'md' }}>
                    <S.Table
                      compact
                      striped
                      columns={vm.result.columns.map((col, idx) => ({ key: `c${idx}`, label: col }))}
                      rows={vm.result.rows.map((row) =>
                        Object.fromEntries(
                          row.map((cell, cIdx) => [
                            `c${cIdx}`,
                            cell === null ? 'NULL' : String(cell).replaceAll('\0', '\\0'),
                          ])
                        )
                      )}
                    />
                  </S.ScrollArea>
                )}
              </S.Stack>
            </S.Card>
          </S.Grid>
        </S.Stack>
      )}
    </S.Stack>
  );
}
