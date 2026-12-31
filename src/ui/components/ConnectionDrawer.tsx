/**
 * Sleek Database Connection Drawer (`AsidePanel` style, 440px wide) AND standalone modal support.
 * Features:
 * - Visual 76-Engine Picker Grid with category tabs + instant search + crisp DB brand icons
 * - URI / DSN Quick Import bar
 * - Full connection config + encrypted password (`context.secrets`)
 * - TLS / STARTTLS selector + Allow Self-Signed toggle
 * - Netcatty Vault SSH Tunnel selector (`context.vault.selectHosts`) + durable binding badge + Revoke
 * - SQLite local file picker (`context.ui.openFile`) + Sample SQLite option
 * - Live Test Connection (version + latency ms) + Save + Save & Connect
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import React, { useEffect, useMemo, useState } from 'react';
import type { PluginContext } from '@netcatty/plugin-sdk';
import { Icon } from '../../Icon';
import { driverById, drivers, type DriverId } from '../../driverRegistry';
import type { TestConnectionResult, TlsMode } from '../../drivers/types';
import { DrawerShell, FormField, Spacer, StatusBanner } from '../semanticKit';
import { makeDefaultConnection, testSavedConnection } from '../sessionManager';
import { SQLITE_FILE_FILTERS, deriveSqliteConnectionName, tryBindSqliteFileHandle } from '../sqliteFileStore';
import {
  isLiveSupportedEngine,
  type EnvColor,
  type SavedConnection,
} from '../types';
import { parseConnectionUri } from '../uriParser';
import { EngineIcon, EnvColorDot } from './EngineBadge';

type PickerCategory =
  | 'all'
  | 'relational'
  | 'graph'
  | 'nosql'
  | 'timeseries'
  | 'analytics'
  | 'domestic'
  | 'registry'
  | 'messaging'
  | 'local';

const ENV_COLORS: EnvColor[] = ['none', 'blue', 'emerald', 'amber', 'rose', 'purple'];
const PICKER_PAGE_SIZE = 24;

function matchesPickerCategory(engineId: DriverId, cat: PickerCategory): boolean {
  if (cat === 'all') return true;
  const d = driverById(engineId);
  if (cat === 'local') return d.category === 'lightweight';
  if (cat === 'nosql') return d.category === 'document';
  return d.category === cat;
}

export interface ConnectionDrawerProps {
  context: PluginContext;
  theme: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  editingConnection: SavedConnection | null;
  initialEngine?: DriverId;
  initialPassword?: string;
  standalone?: boolean;
  canConnect?: boolean;
  onClose: () => void;
  onSave: (
    conn: SavedConnection,
    password: string | undefined,
    connectNow: boolean,
    sqliteBytes?: Uint8Array,
  ) => Promise<void>;
}

export function ConnectionDrawer({
  context,
  theme,
  t,
  editingConnection,
  initialEngine,
  initialPassword,
  standalone = false,
  canConnect = true,
  onClose,
  onSave,
}: ConnectionDrawerProps) {
  const [step, setStep] = useState<'picker' | 'form'>(editingConnection ? 'form' : 'picker');
  const [category, setCategory] = useState<PickerCategory>('all');
  const [search, setSearch] = useState('');
  const [pickerPage, setPickerPage] = useState(0);

  const [draft, setDraft] = useState<SavedConnection>(() =>
    editingConnection
      ? { ...editingConnection, sshTunnel: { ...editingConnection.sshTunnel } }
      : makeDefaultConnection(initialEngine ?? 'postgres'),
  );
  const [password, setPassword] = useState<string>(initialPassword ?? '');
  const [passwordTouched, setPasswordTouched] = useState(false);
  const [uriInput, setUriInput] = useState('');
  const [uriError, setUriError] = useState<string | null>(null);
  const [sqliteBytes, setSqliteBytes] = useState<Uint8Array | undefined>(undefined);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (initialPassword !== undefined && !passwordTouched) {
      setPassword(initialPassword);
    }
  }, [initialPassword, passwordTouched]);

  const filteredEngines = useMemo(() => {
    const q = search.trim().toLowerCase();
    return drivers.filter((d) => {
      if (!matchesPickerCategory(d.id, category)) return false;
      if (!q) return true;
      return `${d.label} ${d.id} ${d.wireFamily}`.toLowerCase().includes(q);
    });
  }, [category, search]);

  const totalPickerPages = Math.max(1, Math.ceil(filteredEngines.length / PICKER_PAGE_SIZE));
  const safePickerPage = Math.min(pickerPage, totalPickerPages - 1);
  const pageStart = safePickerPage * PICKER_PAGE_SIZE;
  const visibleEngines = filteredEngines.slice(pageStart, pageStart + PICKER_PAGE_SIZE);

  const profile = driverById(draft.engine) as ReturnType<typeof driverById> | undefined;
  const selectedVariant = profile?.variants?.find((v) => v.id === draft.variant) ?? profile?.variants?.[0];
  const liveSupported = Boolean(profile) && isLiveSupportedEngine(draft.engine);
  const variantLiveSupported = liveSupported;
  const isSqlite = draft.engine === 'sqlite';
  const isRedis = draft.engine === 'redis';
  const isMongo = draft.engine === 'mongodb' || draft.engine === 'mongodb-legacy';
  const isNeo4j = draft.engine === 'neo4j';
  const isClickhouse = draft.engine === 'clickhouse';
  const hasApiKeyField = Boolean(profile?.fields.includes('apiKey'));
  const hasOrgField = Boolean(profile?.fields.includes('org'));
  const hasNamespaceField = Boolean(profile?.fields.includes('namespace'));
  const hasAccountIdField = Boolean(profile?.fields.includes('accountId'));
  const hasWarehouseIdField = Boolean(profile?.fields.includes('warehouseId'));
  const hasRegionField = Boolean(profile?.fields.includes('region'));
  const hasVhostField = Boolean(profile?.fields.includes('vhost'));
  const isNetworkEngine = !isSqlite;

  const selectEngine = (engineId: DriverId) => {
    const defaults = makeDefaultConnection(engineId);
    setDraft((prev) => ({
      ...defaults,
      id: editingConnection ? prev.id : defaults.id,
      group: prev.group,
      color: prev.color,
      createdAt: editingConnection ? prev.createdAt : defaults.createdAt,
    }));
    setTestResult(null);
    setFormError(null);
    setStep('form');
  };

  const handleParseUri = () => {
    setUriError(null);
    try {
      const parsed = parseConnectionUri(uriInput);
      const prof = driverById(parsed.engine);
      setDraft((prev) => ({
        ...prev,
        engine: parsed.engine,
        name: prev.name || `${prof.label} (${parsed.host || parsed.database})`,
        host: parsed.host,
        port: parsed.port,
        database: parsed.database || prev.database,
        username: parsed.username,
        tlsMode: parsed.tlsMode,
        redisDb: parsed.redisDb ?? prev.redisDb,
        authSource: parsed.authSource ?? prev.authSource,
        sqliteFileName: parsed.sqliteFileName ?? prev.sqliteFileName,
      }));
      if (parsed.password) {
        setPassword(parsed.password);
        setPasswordTouched(true);
      }
      setTestResult(null);
    } catch (err) {
      setUriError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickVaultHost = async () => {
    setFormError(null);
    try {
      const res = await context.vault.selectHosts({
        title: t('Pick Vault SSH Host'),
      });
      if (res.cancelled) return;
      const picked = res.hosts?.[0];
      if (!picked) return;
      setDraft((prev) => ({
        ...prev,
        sshTunnel: {
          enabled: true,
          hostLabel: picked.metadata.label || picked.metadata.hostname || 'SSH Host',
          target: picked.target,
          expectedRevision: picked.target.revision,
          hostBindingToken: undefined,
        },
      }));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevokeBinding = async () => {
    const token = draft.sshTunnel.hostBindingToken;
    if (token && typeof context.vault?.revokeHostBinding === 'function') {
      await context.vault.revokeHostBinding(token).catch(() => {});
    }
    setDraft((prev) => ({
      ...prev,
      sshTunnel: {
        ...prev.sshTunnel,
        hostBindingToken: undefined,
      },
    }));
  };

  const handlePickSqliteFile = async () => {
    setFormError(null);
    try {
      const res = await context.ui.openFile({
        title: t('Open Local SQLite File'),
        filters: SQLITE_FILE_FILTERS,
        readAs: 'bytes',
      });
      if (res.cancelled) return;
      const bytes = res.data instanceof Uint8Array ? res.data : new Uint8Array(0);
      const bindingToken = await tryBindSqliteFileHandle(context.ui, res.handleId);
      setSqliteBytes(bytes);
      setDraft((prev) => ({
        ...prev,
        sqliteMode: 'file',
        sqliteFileName: res.name,
        sqliteFileHandleId: res.handleId,
        sqliteFileBindingToken: bindingToken ?? prev.sqliteFileBindingToken,
        database: res.name,
        name:
          prev.name === 'Sample SQLite' || !prev.name
            ? deriveSqliteConnectionName(res.name)
            : prev.name,
      }));
      setTestResult(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setFormError(null);
    try {
      const effectivePw = passwordTouched ? password : password || undefined;
      const res = await testSavedConnection(context, draft, effectivePw, sqliteBytes, (token) => {
        setDraft((prev) => ({
          ...prev,
          sshTunnel: { ...prev.sshTunnel, hostBindingToken: token },
        }));
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        serverVersion: '',
        latencyMs: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (connectNow: boolean) => {
    if (!draft.name.trim()) {
      setFormError(t('Connection name is required.'));
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const nextConn: SavedConnection = {
        ...draft,
        name: draft.name.trim(),
        group: draft.group.trim(),
        host: draft.host.trim(),
        database: draft.database.trim(),
        schema: draft.schema.trim(),
        username: draft.username.trim(),
        hasPassword: passwordTouched ? password.length > 0 : draft.hasPassword,
        updatedAt: Date.now(),
      };
      await onSave(
        nextConn,
        passwordTouched ? password : undefined,
        connectNow,
        sqliteBytes,
      );
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const categories: Array<{ id: PickerCategory; label: string }> = [
    { id: 'all', label: t('All') },
    { id: 'relational', label: t('Relational') },
    { id: 'graph', label: t('Graph & AI') },
    { id: 'nosql', label: t('NoSQL & Search') },
    { id: 'timeseries', label: t('Time-Series') },
    { id: 'analytics', label: t('Analytics') },
    { id: 'domestic', label: t('Domestic') },
    { id: 'registry', label: t('Registry / KV') },
    { id: 'messaging', label: t('Messaging / MQ') },
    { id: 'local', label: t('Local / Edge') },
  ];

  const headerTitle =
    step === 'picker'
      ? t('Select Database Engine')
      : editingConnection
        ? t('Edit Connection')
        : t('New Connection');

  const headerSubtitle =
    step === 'picker'
      ? `${drivers.length} engines · Pure-TS wire protocols + Netcatty TLS & Vault SSH`
      : `${profile?.label ?? String(draft.engine)}${liveSupported ? '' : ' · Unsupported'}`;

  return (
    <DrawerShell
      title={headerTitle}
      subtitle={headerSubtitle}
      icon="database"
      width={step === 'picker' ? 540 : 440}
      standalone={standalone}
      onClose={standalone ? undefined : onClose}
      closeLabel={t('Close')}
      headerActions={
        step === 'form' && !editingConnection ? (
          <S.Button variant="ghost" size="xs" onClick={() => setStep('picker')}>
            {t('Back')}
          </S.Button>
        ) : undefined
      }
      footer={
        step === 'form' ? (
          <S.Stack direction="row" align="center" gap={8} layout={{ width: '100%' }}>
            <S.Button
              variant="secondary"
              size="sm"
              disabled={!variantLiveSupported || testing || saving}
              loading={testing}
              onClick={() => void handleTest()}
            >
              <Icon name={testing ? 'loader' : 'play'} size={13} />
              {testing ? t('Testing...') : t('Test Connection')}
            </S.Button>
            <Spacer />
            <S.Button
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={() => void handleSubmit(false)}
            >
              {t('Save')}
            </S.Button>
            <S.Button
              variant="primary"
              size="sm"
              disabled={!canConnect || !variantLiveSupported || saving}
              title={
                !canConnect
                  ? t('Open the Database workbench to connect. Saving is available here.')
                  : undefined
              }
              onClick={() => void handleSubmit(true)}
            >
              {t('Save & Connect')}
            </S.Button>
          </S.Stack>
        ) : undefined
      }
    >
      {step === 'picker' ? (
        <S.Stack key="picker" direction="col" gap={12}>
          <S.Input
            type="search"
            size="sm"
            placeholder={t('Search engines...')}
            value={search}
            layout={{ width: '100%' }}
            onChange={(val) => {
              setSearch(val);
              setPickerPage(0);
            }}
          />

          <S.Stack direction="row" align="center" gap={4} wrap>
            {categories.map((cat) => (
              <S.Button
                key={cat.id}
                variant="ghost"
                size="xs"
                active={category === cat.id}
                onClick={() => {
                  setCategory(cat.id);
                  setPickerPage(0);
                }}
              >
                {cat.label}
              </S.Button>
            ))}
          </S.Stack>

          <S.Grid columns={3} gap={8}>
            {visibleEngines.map((eng) => {
              const supported = isLiveSupportedEngine(eng.id);
              const selected = draft.engine === eng.id;
              return (
                <S.Card
                  key={eng.id}
                  padding={10}
                  interactive
                  selected={selected}
                  tone={supported ? 'default' : 'muted'}
                  onClick={() => selectEngine(eng.id)}
                >
                  <S.Stack direction="col" align="center" gap={6}>
                    <EngineIcon engine={eng.id} theme={theme} size={26} />
                    <S.Text variant="body" size="xs" weight="medium" truncate>
                      {eng.label}
                    </S.Text>
                    {!supported && (
                      <S.Badge tone="muted" variant="outline" size="xs">
                        {t('Catalog')}
                      </S.Badge>
                    )}
                  </S.Stack>
                </S.Card>
              );
            })}
          </S.Grid>

          {totalPickerPages > 1 && (
            <S.Stack direction="row" align="center" gap={8} layout={{ pt: 4 }}>
              <S.Text variant="mono" tone="muted" size="xs">
                {`${pageStart + 1}–${Math.min(pageStart + visibleEngines.length, filteredEngines.length)} / ${filteredEngines.length}`}
              </S.Text>
              <Spacer />
              <S.Button
                variant="ghost"
                size="xs"
                disabled={safePickerPage === 0}
                onClick={() => setPickerPage((p) => Math.max(0, p - 1))}
              >
                {t('Previous')}
              </S.Button>
              <S.Text variant="mono" tone="muted" size="xs">
                {`${safePickerPage + 1} / ${totalPickerPages}`}
              </S.Text>
              <S.Button
                variant="ghost"
                size="xs"
                disabled={safePickerPage >= totalPickerPages - 1}
                onClick={() => setPickerPage((p) => Math.min(totalPickerPages - 1, p + 1))}
              >
                {t('Next')}
              </S.Button>
            </S.Stack>
          )}
        </S.Stack>
      ) : (
        <S.Stack key="form" direction="col" gap={12}>
          {/* Selected Engine Banner */}
          <S.Box surface="subtle" border="all" radius="none" layout={{ px: 10, py: 8 }}>
            <S.Stack direction="row" align="center" gap={10}>
              <EngineIcon engine={draft.engine} theme={theme} size={26} />
              <S.Stack direction="col" gap={1} layout={{ flex: 1, minWidth: 0 }}>
                <S.Text variant="body" size="sm" weight="semibold" truncate>
                  {profile?.label ?? String(draft.engine)}
                </S.Text>
                <S.Text variant="caption" tone="muted" size="xs" truncate>
                  {variantLiveSupported && profile
                    ? isSqlite
                      ? 'Local SQLite 3 (sql.js)'
                      : `${(selectedVariant?.wireFamily ?? profile.wireFamily).toUpperCase()} wire protocol`
                    : 'Unsupported engine — no bundled wire driver'}
                </S.Text>
              </S.Stack>
              <S.Button variant="ghost" size="xs" onClick={() => setStep('picker')}>
                {t('Edit')}
              </S.Button>
            </S.Stack>
          </S.Box>

          {profile?.qualification === 'alias' && (
            <StatusBanner
              tone="warning"
              message={t('Vendor compatibility is unverified. Test this product variant before use.')}
            />
          )}

          {profile?.variants && profile.variants.length > 1 && (
            <FormField label={t('Protocol Variant')}>
              <S.Select
                size="sm"
                value={selectedVariant?.id ?? ''}
                options={profile.variants.map((v) => ({ value: v.id, label: v.label }))}
                onChange={(nextId) => {
                  const nextVar = profile.variants?.find((v) => v.id === nextId);
                  setDraft({
                    ...draft,
                    variant: nextId,
                    port: nextVar?.defaultPort || draft.port,
                  });
                  setTestResult(null);
                }}
              />
            </FormField>
          )}

          {/* URI / DSN Quick Import */}
          {isNetworkEngine && (
            <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
              <FormField label={t('Import from URI / DSN')} error={uriError ?? undefined}>
                <S.Stack direction="row" align="center" gap={6}>
                  <S.Input
                    type="text"
                    size="sm"
                    placeholder="postgres://user:pass@127.0.0.1:5432/mydb"
                    value={uriInput}
                    layout={{ flex: 1 }}
                    onChange={(val) => setUriInput(val)}
                    onSubmit={handleParseUri}
                  />
                  <S.Button variant="secondary" size="sm" onClick={handleParseUri}>
                    {t('Parse')}
                  </S.Button>
                </S.Stack>
              </FormField>
            </S.Box>
          )}

          {/* Basic Metadata */}
          <S.Grid columns={2} gap={8}>
            <FormField label={t('Name')} required>
              <S.Input
                type="text"
                size="sm"
                value={draft.name}
                onChange={(val) => setDraft({ ...draft, name: val })}
              />
            </FormField>
            <FormField label={t('Folder / Group')}>
              <S.Input
                type="text"
                size="sm"
                placeholder="Production / Local"
                value={draft.group}
                onChange={(val) => setDraft({ ...draft, group: val })}
              />
            </FormField>
          </S.Grid>

          <FormField label={t('Color Tag')}>
            <S.Stack direction="row" align="center" gap={6} wrap>
              {ENV_COLORS.map((c) => (
                <S.Button
                  key={c}
                  variant="outline"
                  size="xs"
                  active={draft.color === c}
                  onClick={() => setDraft({ ...draft, color: c })}
                >
                  {c !== 'none' && <EnvColorDot color={c} size={8} />}
                  {c}
                </S.Button>
              ))}
            </S.Stack>
          </FormField>

          {/* Read-Only / Safe Mode (P0-2) */}
          <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
            <S.Stack direction="col" gap={4}>
              <S.Stack direction="row" align="center" gap={6}>
                <S.Checkbox
                  checked={Boolean(draft.readOnly)}
                  label={t('Read-Only Mode')}
                  onChange={(checked) => setDraft({ ...draft, readOnly: checked })}
                />
                <Icon name="shield" size={13} />
              </S.Stack>
              <S.Text variant="caption" tone="muted" size="xs">
                {t('Block all INSERT, UPDATE, DELETE, DDL, and NoSQL write operations')}
              </S.Text>
            </S.Stack>
          </S.Box>

          {/* SQLite Source Picker */}
          {isSqlite && (
            <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
              <S.Stack direction="col" gap={8}>
                <FormField label={t('SQLite Source')}>
                  <S.Select
                    size="sm"
                    value={draft.sqliteMode}
                    options={[
                      { value: 'demo', label: t('Sample Shop Database (In-Memory)') },
                      { value: 'memory', label: t('Empty In-Memory Database') },
                      { value: 'file', label: t('Local .db / .sqlite File') },
                    ]}
                    onChange={(val) => {
                      const nextMode = val as SavedConnection['sqliteMode'];
                      if (nextMode !== 'file' && draft.sqliteFileBindingToken) {
                        void context.ui.revokeFileBinding?.(draft.sqliteFileBindingToken).catch(() => {});
                      }
                      setDraft({
                        ...draft,
                        sqliteMode: nextMode,
                        ...(nextMode !== 'file'
                          ? {
                              sqliteFileName: undefined,
                              sqliteFileHandleId: undefined,
                              sqliteFileBindingToken: undefined,
                            }
                          : {}),
                      });
                    }}
                  />
                </FormField>
                {draft.sqliteMode === 'file' && (
                  <S.Stack direction="row" align="center" gap={8}>
                    <S.Text variant="mono" size="xs" truncate layout={{ flex: 1 }}>
                      {draft.sqliteFileName || t('No file chosen')}
                    </S.Text>
                    <S.Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void handlePickSqliteFile()}
                    >
                      <Icon name="folder" size={13} />
                      {t('Choose SQLite File...')}
                    </S.Button>
                  </S.Stack>
                )}
              </S.Stack>
            </S.Box>
          )}

          {/* Network Endpoint Fields */}
          {isNetworkEngine && (
            <>
              <S.Stack direction="row" align="start" gap={8}>
                <FormField label={t('Host')} flex={3}>
                  <S.Input
                    type="text"
                    size="sm"
                    placeholder="127.0.0.1"
                    value={draft.host}
                    onChange={(val) => setDraft({ ...draft, host: val })}
                  />
                </FormField>
                <FormField label={t('Port')} width={110}>
                  <S.Input
                    type="number"
                    size="sm"
                    value={String(draft.port)}
                    onChange={(val) =>
                      setDraft({ ...draft, port: Number(val) || profile?.defaultPort || 0 })
                    }
                  />
                </FormField>
              </S.Stack>

              {!isRedis && (
                <S.Grid columns={2} gap={8}>
                  <FormField label={t('Database / Schema')}>
                    <S.Input
                      type="text"
                      size="sm"
                      placeholder={isMongo ? 'shop_demo' : 'postgres'}
                      value={draft.database}
                      onChange={(val) => setDraft({ ...draft, database: val })}
                    />
                  </FormField>
                  {isMongo && (
                    <FormField label={t('Auth Source')}>
                      <S.Input
                        type="text"
                        size="sm"
                        placeholder="admin"
                        value={draft.authSource}
                        onChange={(val) => setDraft({ ...draft, authSource: val })}
                      />
                    </FormField>
                  )}
                  {isClickhouse && (
                    <FormField label="HTTP Path">
                      <S.Input
                        type="text"
                        size="sm"
                        placeholder="/"
                        value={draft.httpPath}
                        onChange={(val) => setDraft({ ...draft, httpPath: val })}
                      />
                    </FormField>
                  )}
                  {isNeo4j && (
                    <FormField label={t('Protocol')}>
                      <S.Select
                        size="sm"
                        value={draft.protocol ?? 'bolt'}
                        options={[
                          { value: 'bolt', label: 'Bolt Binary (7687)' },
                          { value: 'http', label: 'HTTP Cypher API (7474)' },
                        ]}
                        onChange={(val) => {
                          const proto = val as 'bolt' | 'http';
                          setDraft({
                            ...draft,
                            protocol: proto,
                            port:
                              proto === 'http' && draft.port === 7687
                                ? 7474
                                : proto === 'bolt' && draft.port === 7474
                                  ? 7687
                                  : draft.port,
                          });
                        }}
                      />
                    </FormField>
                  )}
                  {hasOrgField && (
                    <FormField label={t('Organization')}>
                      <S.Input
                        type="text"
                        size="sm"
                        placeholder="my-org"
                        value={draft.org ?? ''}
                        onChange={(val) => setDraft({ ...draft, org: val })}
                      />
                    </FormField>
                  )}
                  {hasNamespaceField && (
                    <FormField label={t('Namespace')}>
                      <S.Input
                        type="text"
                        size="sm"
                        placeholder="public"
                        value={draft.namespace ?? ''}
                        onChange={(val) => setDraft({ ...draft, namespace: val })}
                      />
                    </FormField>
                  )}
                  {hasAccountIdField && (
                    <FormField label={t('Account / Project ID')}>
                      <S.Input
                        type="text"
                        size="sm"
                        placeholder="account-or-project-id"
                        value={draft.accountId ?? ''}
                        onChange={(val) => setDraft({ ...draft, accountId: val })}
                      />
                    </FormField>
                  )}
                  {hasWarehouseIdField && (
                    <FormField label={t('Warehouse ID')}>
                      <S.Input
                        type="text"
                        size="sm"
                        placeholder="warehouse-id"
                        value={draft.warehouseId ?? ''}
                        onChange={(val) => setDraft({ ...draft, warehouseId: val })}
                      />
                    </FormField>
                  )}
                  {hasRegionField && (
                    <FormField label={t('Region')}>
                      <S.Input
                        type="text"
                        size="sm"
                        placeholder="us-east-1"
                        value={draft.region ?? ''}
                        onChange={(val) => setDraft({ ...draft, region: val })}
                      />
                    </FormField>
                  )}
                  {hasVhostField && (
                    <FormField label={t('Virtual Host')}>
                      <S.Input
                        type="text"
                        size="sm"
                        placeholder="/"
                        value={draft.vhost ?? '/'}
                        onChange={(val) => setDraft({ ...draft, vhost: val })}
                      />
                    </FormField>
                  )}
                </S.Grid>
              )}

              {hasApiKeyField && (
                <FormField label={t('API Key / Token')}>
                  <S.Input
                    type="password"
                    size="sm"
                    placeholder="Optional bearer token or API key"
                    value={draft.apiKey ?? ''}
                    onChange={(val) => setDraft({ ...draft, apiKey: val })}
                  />
                </FormField>
              )}

              {isRedis && (
                <FormField label={t('Redis DB Index')}>
                  <S.Select
                    size="sm"
                    value={String(draft.redisDb)}
                    options={Array.from({ length: 16 }, (_, i) => ({
                      value: String(i),
                      label: `DB ${i}`,
                    }))}
                    onChange={(val) => setDraft({ ...draft, redisDb: Number(val) })}
                  />
                </FormField>
              )}

              <S.Grid columns={2} gap={8}>
                <FormField label={t('Username')}>
                  <S.Input
                    type="text"
                    size="sm"
                    placeholder={isRedis ? '(optional ACL user)' : 'netcatty'}
                    value={draft.username}
                    onChange={(val) => setDraft({ ...draft, username: val })}
                  />
                </FormField>
                <FormField label={t('Password')}>
                  <S.Input
                    type="password"
                    size="sm"
                    placeholder={draft.hasPassword && !passwordTouched ? '•••••••• (saved)' : ''}
                    value={password}
                    onChange={(val) => {
                      setPassword(val);
                      setPasswordTouched(true);
                    }}
                  />
                </FormField>
              </S.Grid>
              <S.Stack direction="row" align="center" gap={6}>
                <Icon name="shield" size={12} />
                <S.Text variant="caption" tone="muted" size="xs">
                  {t('Stored encrypted in Netcatty Secrets')}
                </S.Text>
              </S.Stack>

              {/* TLS / STARTTLS Section */}
              <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
                <S.Stack direction="col" gap={8}>
                  <FormField label={t('TLS / Encryption')}>
                    <S.Select
                      size="sm"
                      value={draft.tlsMode}
                      options={[
                        { value: 'disable', label: t('Off') },
                        { value: 'prefer', label: t('Prefer STARTTLS') },
                        { value: 'require', label: t('Require STARTTLS') },
                        { value: 'verify-full', label: t('Direct TLS') },
                      ]}
                      onChange={(val) => setDraft({ ...draft, tlsMode: val as TlsMode })}
                    />
                  </FormField>
                  {draft.tlsMode !== 'disable' && (
                    <S.Checkbox
                      checked={draft.allowSelfSigned}
                      label={t('Allow self-signed certificate (prompts for fingerprint approval)')}
                      onChange={(checked) => setDraft({ ...draft, allowSelfSigned: checked })}
                    />
                  )}
                </S.Stack>
              </S.Box>

              {/* Netcatty Vault SSH Tunnel Section */}
              <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
                <S.Stack direction="col" gap={8}>
                  <S.Checkbox
                    checked={draft.sshTunnel.enabled}
                    label={t('Netcatty Vault SSH Tunnel')}
                    onChange={(checked) =>
                      setDraft({
                        ...draft,
                        sshTunnel: { ...draft.sshTunnel, enabled: checked },
                      })
                    }
                  />
                  {draft.sshTunnel.enabled && (
                    <S.Stack direction="col" gap={8}>
                      {draft.sshTunnel.hostLabel && (
                        <S.Stack direction="row" align="center" gap={6} wrap>
                          <S.Badge tone="primary" variant="soft" size="sm">
                            {draft.sshTunnel.hostLabel}
                          </S.Badge>
                          {draft.sshTunnel.hostBindingToken && (
                            <S.Badge tone="success" variant="soft" size="xs">
                              {t('Durable tunnel bound')}
                            </S.Badge>
                          )}
                        </S.Stack>
                      )}
                      <S.Stack direction="row" align="center" gap={6}>
                        <S.Button
                          variant="secondary"
                          size="sm"
                          onClick={() => void handlePickVaultHost()}
                        >
                          <Icon name="server" size={13} />
                          {draft.sshTunnel.hostLabel ? t('Change Host') : t('Pick Vault SSH Host')}
                        </S.Button>
                        {draft.sshTunnel.hostBindingToken && (
                          <S.Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void handleRevokeBinding()}
                          >
                            {t('Revoke Binding')}
                          </S.Button>
                        )}
                      </S.Stack>
                    </S.Stack>
                  )}
                </S.Stack>
              </S.Box>
            </>
          )}

          {/* Test Result & Errors */}
          {testResult && (
            <StatusBanner
              tone={testResult.ok ? 'success' : 'danger'}
              icon={testResult.ok ? 'check' : 'alert-circle'}
              title={
                testResult.ok
                  ? `${testResult.serverVersion || profile?.label || String(draft.engine)} · ${testResult.latencyMs} ms${testResult.tlsActive ? ' · TLS' : ''}`
                  : t('Connection failed')
              }
              message={!testResult.ok ? testResult.error : undefined}
            />
          )}
          {formError && (
            <StatusBanner tone="danger" icon="alert-circle" message={formError} />
          )}
        </S.Stack>
      )}
    </DrawerShell>
  );
}
