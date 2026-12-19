import * as S from '@netcatty/plugin-sdk/semantic';
import { Spacer } from './ui/semanticKit';
import React, { useState } from 'react';
import {RedisWorkbench} from './RedisWorkbench';
import {SshHostDatabasePanel} from './SshHostDatabasePanel';
import {PACKAGED_REDIS_ENDPOINTS} from './redisDeclarations';
import type {SelectedVaultHost} from './useVaultHosts';
import type { PluginContext } from '@netcatty/plugin-sdk';
import type { Message, Translate } from './i18n';
import { useVaultHosts, type VaultHostNotice } from './useVaultHosts';
const notices: Record<Exclude<VaultHostNotice, null>, Message> = {
  cancelled: 'Host selection cancelled.',
  'selection-failed': 'Host selection failed. Choose hosts again to retry.',
  expired: 'Host selection expired. Choose hosts again.',
  requested: 'SSH connection requested; authentication and connection status remain in Netcatty.',
  'connect-cancelled': 'SSH connection request cancelled.',
  'connect-failed': 'SSH connection request failed. Choose hosts again to retry.',
};
const PAGE_SIZE = 8;
export function VaultHosts({context,t}: {context: PluginContext; t: Translate}) {
  const vm = useVaultHosts(context); const [requestedPage, setPage] = useState(0);
  const [showRedis,setShowRedis]=useState(false);const [redisHost,setRedisHost]=useState<SelectedVaultHost|undefined>();
  const [dbHost,setDbHost]=useState<SelectedVaultHost|undefined>();
  const pages = Math.max(1, Math.ceil(vm.hosts.length / PAGE_SIZE)); const page = Math.min(requestedPage,pages-1);
  if (dbHost) {
    return (
      <S.Stack direction="col" gap={10}>
        <S.Button variant="secondary" size="xs" onClick={()=>setDbHost(undefined)}>
          {t('Back to host connections')}
        </S.Button>
        <SshHostDatabasePanel context={context} selectedHost={dbHost} t={t}/>
      </S.Stack>
    );
  }
  if (showRedis) {
    return (
      <S.Stack direction="col" gap={10}>
        <S.Button variant="secondary" size="xs" onClick={()=>{setShowRedis(false);setRedisHost(undefined);}}>
          {t('Back to host connections')}
        </S.Button>
        <RedisWorkbench context={context} declaredEndpoints={PACKAGED_REDIS_ENDPOINTS} selectedHost={redisHost}/>
      </S.Stack>
    );
  }
  return (
    <S.Stack direction="col" gap={10}>
      <S.Stack direction="row" align="center" gap={6} wrap>
        <S.Text variant="h2" size="md" weight="semibold">{t('Host connections')}</S.Text>
        <Spacer />
        <S.Button variant="secondary" size="xs" disabled={!vm.enabled || vm.busy} onClick={() => { setPage(0); void vm.select(t('Choose saved hosts')); }}>
          {t('Choose saved hosts')}
        </S.Button>
        <S.Button variant="secondary" size="xs" disabled={vm.busy || !vm.hosts.length} onClick={() => vm.clear()}>
          {t('Clear selected hosts')}
        </S.Button>
        <S.Button variant="secondary" size="xs" onClick={()=>{setRedisHost(undefined);setShowRedis(true);}}>
          {t('Redis workbench')}
        </S.Button>
      </S.Stack>
      <S.Text variant="caption" tone="muted" size="xs">{t('Opens the host SSH connection, not a database connection.')}</S.Text>
      {!vm.enabled ? (
        <S.Text variant="caption" tone="warning" size="xs">{t('Host selection unavailable.')}</S.Text>
      ) : !vm.hosts.length && !vm.busy ? (
        <S.Text variant="caption" tone="muted" size="sm">{t('No hosts selected.')}</S.Text>
      ) : null}
      <S.Stack direction="col" gap={6}>
        {vm.hosts.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(host => (
          <S.Card key={host.target.handle} padding={8}>
            <S.Stack direction="row" align="center" gap={8} wrap>
              <S.Stack direction="col" gap={2} layout={{ flex: 1, minWidth: 0 }}>
                <S.Text variant="body" size="sm" weight="semibold" truncate>
                  {host.metadata.label.slice(0,128)}
                </S.Text>
                <S.Text variant="caption" tone="muted" size="xs">
                  {`${t('Hostname')}: ${host.metadata.hostname.slice(0,253)} · ${t('Username')}: ${host.metadata.username.slice(0,128)} · ${t('Port')}: ${host.metadata.port ?? 22}`}
                </S.Text>
                <S.Text variant="caption" tone="muted" size="xs">
                  {`${host.metadata.protocol.slice(0,32)}${host.metadata.group ? ` / ${host.metadata.group.slice(0,128)}` : ''}`}
                </S.Text>
              </S.Stack>
              <S.Stack direction="row" align="center" gap={6} wrap>
                <S.Button variant="secondary" size="xs" disabled={vm.busy || host.metadata.protocol !== 'ssh'} onClick={() => void vm.connect(host)}>
                  {t('Open host SSH connection')}
                </S.Button>
                <S.Button variant="secondary" size="xs" disabled={vm.busy || host.metadata.protocol !== 'ssh'} onClick={()=>setDbHost(host)}>
                  {t('Connect DB via SSH')}
                </S.Button>
                <S.Button variant="secondary" size="xs" disabled={vm.busy} onClick={()=>{setRedisHost(host);setShowRedis(true);}}>
                  {t('Inspect Redis')}
                </S.Button>
              </S.Stack>
            </S.Stack>
          </S.Card>
        ))}
      </S.Stack>
      {vm.hosts.length > PAGE_SIZE && (
        <S.Stack direction="row" align="center" gap={6}>
          <S.Button variant="secondary" size="xs" disabled={page === 0 || vm.busy} onClick={() => setPage(page - 1)}>
            {t('Previous')}
          </S.Button>
          <S.Text variant="caption" tone="muted" size="xs">{`${page+1} / ${pages}`}</S.Text>
          <S.Button variant="secondary" size="xs" disabled={page+1 >= pages || vm.busy} onClick={() => setPage(page+1)}>
            {t('Next')}
          </S.Button>
        </S.Stack>
      )}
      {(vm.busy || vm.notice) && (
        <S.Text variant="caption" tone="muted" size="xs">
          {vm.busy ? t('Request pending in Netcatty.') : vm.notice ? t(notices[vm.notice]) : ''}
        </S.Text>
      )}
      <S.Text variant="caption" tone="muted" size="xs">{t('No database probing or connection has been performed.')}</S.Text>
    </S.Stack>
  );
}
