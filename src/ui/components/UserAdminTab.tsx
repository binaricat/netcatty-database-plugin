/**
 * Database User & Role Administration Tab (PostgreSQL, MySQL/MariaDB, SQL Server).
 * Lazy-loaded via React.lazy. No inline SVG/Canvas.
 * Features: Users/Roles list, Grants viewer, Create/Alter/Lock/Drop/Grant-Revoke with Monaco SQL Preview.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { PluginWorkbenchShortcut } from '@netcatty/plugin-sdk/semantic';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '../../Icon';
import type { DatabaseUserSummary, RelationalDriver } from '../../drivers/types';
import {
  buildAlterUserSql,
  buildCreateUserSql,
  buildDropUserSql,
  buildGrantSql,
  buildRevokeSql,
  buildShowGrantsSql,
  parseDatabaseUsers,
  parseUserGrants,
  privilegesForDialectScope,
  resolveUserAdminProfile,
  type UserPrivilegeScope,
} from '../../sql/userAdmin';
import { FormField, SectionHeader, Spacer, StatusBanner, Toolbar } from '../semanticKit';
import { engineToMonacoLanguage, isRelationalDriver } from '../sessionManager';
import type { ActiveSession } from '../types';

export interface UserAdminTabProps {
  session: ActiveSession;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onOpenSqlInQuery?: (sql: string, title?: string) => void;
  onNotify?: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

function userKey(u: DatabaseUserSummary): string {
  return u.host ? `${u.name}@${u.host}` : u.name;
}

export function UserAdminTab({
  session,
  t,
  onOpenSqlInQuery,
  onNotify,
  onShortcut,
}: UserAdminTabProps) {
  const profile = useMemo(
    () => resolveUserAdminProfile(session.connection.engine),
    [session.connection.engine],
  );
  const monacoLang = engineToMonacoLanguage(session.connection.engine);
  const readOnly = Boolean(session.connection.readOnly);

  const [users, setUsers] = useState<DatabaseUserSummary[]>([]);
  const [filter, setFilter] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [grants, setGrants] = useState<string[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [loadingGrants, setLoadingGrants] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [mode, setMode] = useState<'grants' | 'create' | 'alter' | 'privileges'>('grants');

  // Create form state
  const [newName, setNewName] = useState('');
  const [newHost, setNewHost] = useState('%');
  const [newPassword, setNewPassword] = useState('');
  const [newCanLogin, setNewCanLogin] = useState(true);
  const [newSuperuser, setNewSuperuser] = useState(false);
  const [newCreateDb, setNewCreateDb] = useState(false);
  const [newCreateRole, setNewCreateRole] = useState(false);

  // Alter form state
  const [alterPassword, setAlterPassword] = useState('');
  const [alterNewHost, setAlterNewHost] = useState('');
  const [alterLocked, setAlterLocked] = useState<boolean>(false);
  const [alterCanLogin, setAlterCanLogin] = useState<boolean>(true);
  const [alterCreateDb, setAlterCreateDb] = useState<boolean>(false);

  // Grant/Revoke form state
  const [privAction, setPrivAction] = useState<'grant' | 'revoke'>('grant');
  const [privScope, setPrivScope] = useState<UserPrivilegeScope>('database');
  const [privDatabase, setPrivDatabase] = useState(session.activeDatabase || '');
  const [privSchema, setPrivSchema] = useState(session.activeSchema || 'public');
  const [privTable, setPrivTable] = useState('*');
  const [privRole, setPrivRole] = useState('');
  const [privSelected, setPrivSelected] = useState<string[]>(['SELECT']);
  const [privGrantOption, setPrivGrantOption] = useState(false);

  // Drop confirmation
  const [confirmDropSql, setConfirmDropSql] = useState<string | null>(null);

  const selectedUser = useMemo(
    () => users.find((u) => userKey(u) === selectedKey) ?? null,
    [users, selectedKey],
  );

  const loadUsers = useCallback(async () => {
    if (!profile || !isRelationalDriver(session.driver)) return;
    setLoadingUsers(true);
    setError(null);
    const drv = session.driver as RelationalDriver;
    try {
      let res;
      try {
        res = await drv.query(profile.listUsersSql, { maxRows: 1000 });
      } catch (primaryErr) {
        if (profile.fallbackListUsersSql) {
          res = await drv.query(profile.fallbackListUsersSql, { maxRows: 1000 });
        } else {
          throw primaryErr;
        }
      }
      const list = parseDatabaseUsers(profile.dialect, res.results[0]);
      setUsers(list);
      setSelectedKey((cur) => (cur && list.some((u) => userKey(u) === cur) ? cur : list[0] ? userKey(list[0]) : null));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingUsers(false);
    }
  }, [profile, session.driver]);

  const loadGrants = useCallback(
    async (target: DatabaseUserSummary) => {
      if (!profile || !isRelationalDriver(session.driver)) return;
      setLoadingGrants(true);
      const drv = session.driver as RelationalDriver;
      try {
        const sql = buildShowGrantsSql(profile.dialect, target.name, target.host);
        const res = await drv.query(sql, { maxRows: 500 });
        setGrants(parseUserGrants(res.results[0]));
      } catch (err) {
        setGrants([`-- Unable to read grants: ${err instanceof Error ? err.message : String(err)}`]);
      } finally {
        setLoadingGrants(false);
      }
    },
    [profile, session.driver],
  );

  useEffect(() => {
    setUsers([]);
    setSelectedKey(null);
    setGrants([]);
    setConfirmDropSql(null);
    if (profile) {
      setPrivScope(profile.scopes[0]);
      void loadUsers();
    }
  }, [profile, session.connectionId, loadUsers]);

  useEffect(() => {
    if (!selectedUser) {
      setGrants([]);
      return;
    }
    setAlterNewHost(selectedUser.host || '%');
    setAlterLocked(Boolean(selectedUser.locked));
    setAlterCanLogin(selectedUser.canLogin !== false);
    setAlterCreateDb(Boolean(selectedUser.canCreateDb));
    setAlterPassword('');
    setConfirmDropSql(null);
    void loadGrants(selectedUser);
  }, [selectedUser, loadGrants]);

  const availablePrivileges = useMemo(
    () => (profile ? privilegesForDialectScope(profile.dialect, privScope) : []),
    [profile, privScope],
  );

  useEffect(() => {
    if (availablePrivileges.length > 0) {
      setPrivSelected((cur) => {
        const kept = cur.filter((p) => availablePrivileges.includes(p));
        return kept.length > 0 ? kept : [availablePrivileges[0]];
      });
    }
  }, [availablePrivileges]);

  const previewSql = useMemo(() => {
    if (!profile) return '';
    try {
      if (confirmDropSql) return confirmDropSql;
      if (mode === 'create') {
        if (!newName.trim()) return '-- Enter a user/role name to preview CREATE SQL.';
        return buildCreateUserSql(profile.dialect, {
          name: newName,
          host: newHost,
          password: newPassword,
          canLogin: newCanLogin,
          isSuperuser: newSuperuser,
          canCreateDb: newCreateDb,
          canCreateRole: newCreateRole,
          defaultDatabase: session.activeDatabase,
        });
      }
      if (mode === 'alter' && selectedUser) {
        const stmts = buildAlterUserSql(profile.dialect, {
          name: selectedUser.name,
          host: selectedUser.host,
          password: alterPassword || undefined,
          newHost: profile.supportsHost && alterNewHost !== (selectedUser.host || '%') ? alterNewHost : undefined,
          locked: profile.supportsLock && alterLocked !== Boolean(selectedUser.locked) ? alterLocked : undefined,
          canLogin: profile.supportsRoleAttributes && alterCanLogin !== (selectedUser.canLogin !== false) ? alterCanLogin : undefined,
          canCreateDb: profile.supportsRoleAttributes && alterCreateDb !== Boolean(selectedUser.canCreateDb) ? alterCreateDb : undefined,
        });
        return stmts.length > 0 ? stmts.join('\n') : '-- Adjust password, lock, or role attributes to generate ALTER SQL.';
      }
      if (mode === 'privileges' && selectedUser) {
        const input = {
          userName: selectedUser.name,
          userHost: selectedUser.host,
          scope: privScope,
          privileges: privSelected,
          database: privDatabase || session.activeDatabase,
          schema: privSchema || session.activeSchema || 'public',
          table: privTable,
          roleName: privRole,
          withGrantOption: privGrantOption,
        };
        return privAction === 'grant'
          ? buildGrantSql(profile.dialect, input)
          : buildRevokeSql(profile.dialect, input);
      }
      return '';
    } catch (err) {
      return `-- ${err instanceof Error ? err.message : String(err)}`;
    }
  }, [
    alterCanLogin,
    alterCreateDb,
    alterLocked,
    alterNewHost,
    alterPassword,
    confirmDropSql,
    mode,
    newCanLogin,
    newCreateDb,
    newCreateRole,
    newHost,
    newName,
    newPassword,
    newSuperuser,
    privAction,
    privDatabase,
    privGrantOption,
    privRole,
    privSchema,
    privScope,
    privSelected,
    privTable,
    profile,
    selectedUser,
    session.activeDatabase,
    session.activeSchema,
  ]);

  const executePreviewSql = useCallback(async () => {
    const sql = previewSql.trim();
    if (!sql || sql.startsWith('--') || !isRelationalDriver(session.driver)) return;
    if (readOnly) {
      onNotify?.('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    setExecuting(true);
    setError(null);
    try {
      await (session.driver as RelationalDriver).query(sql, { maxRows: 50 });
      onNotify?.('success', t('User administration SQL executed.'));
      setConfirmDropSql(null);
      if (mode === 'create') {
        setNewName('');
        setNewPassword('');
        setMode('grants');
      } else if (mode === 'alter') {
        setAlterPassword('');
      }
      await loadUsers();
      if (selectedUser && !confirmDropSql) {
        await loadGrants(selectedUser);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      onNotify?.('error', msg);
    } finally {
      setExecuting(false);
    }
  }, [confirmDropSql, loadGrants, loadUsers, mode, onNotify, previewSql, readOnly, selectedUser, session.driver, t]);

  const filteredUsers = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return users;
    return users.filter(
      (u) => u.name.toLowerCase().includes(q) || (u.host ?? '').toLowerCase().includes(q),
    );
  }, [users, filter]);

  const scopeOptions = useMemo(
    () => (profile ? profile.scopes.map((sc) => ({ value: sc, label: sc.toUpperCase() })) : []),
    [profile],
  );

  if (!profile) {
    return (
      <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background', p: 24 }}>
        <S.Card padding={16} layout={{ maxWidth: 540 }}>
          <S.Stack direction="col" gap={8}>
            <S.Stack direction="row" align="center" gap={8}>
              <Icon name="shield" size={16} />
              <S.Text variant="h3" size="md" weight="semibold">
                {t('User & Role Administration')}
              </S.Text>
            </S.Stack>
            <S.Text variant="body" tone="muted" size="sm">
              {t('User and role administration is supported for PostgreSQL, MySQL, MariaDB, TiDB, OceanBase, and SQL Server.')}
            </S.Text>
          </S.Stack>
        </S.Card>
      </S.Stack>
    );
  }

  return (
    <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}>
      {/* Toolbar */}
      <Toolbar>
        <S.Text variant="h3" size="sm" weight="semibold">
          {t('Users & Roles')}
        </S.Text>
        <S.Badge tone="muted" variant="soft" size="xs">
          {profile.dialect}
        </S.Badge>
        {readOnly && (
          <S.Badge tone="warning" variant="soft" size="xs">
            {t('Read-Only')}
          </S.Badge>
        )}
        <Spacer />
        <S.Button
          variant="primary"
          size="xs"
          disabled={readOnly}
          onClick={() => {
            setConfirmDropSql(null);
            setMode('create');
          }}
        >
          {`+ ${t('New User / Role')}`}
        </S.Button>
        <S.Button
          variant="secondary"
          size="xs"
          disabled={loadingUsers}
          onClick={() => void loadUsers()}
        >
          <Icon name={loadingUsers ? 'loader' : 'refresh'} size={12} />
          {t('Refresh')}
        </S.Button>
      </Toolbar>

      {error && (
        <S.Box layout={{ px: 12, pt: 8, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={error} />
        </S.Box>
      )}

      <S.Stack direction="row" layout={{ flex: 1, minHeight: 0 }}>
        {/* Left Sidebar: Principal List */}
        <S.Stack
          direction="col"
          layout={{
            width: 260,
            flexShrink: 0,
            border: 'right',
            surface: 'subtle',
            minHeight: 0,
          }}
        >
          <S.Box border="bottom" layout={{ p: 10, flexShrink: 0 }}>
            <S.Input
              type="search"
              size="xs"
              placeholder={t('Filter users / roles...')}
              value={filter}
              onChange={setFilter}
              layout={{ width: '100%' }}
            />
          </S.Box>

          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={4} layout={{ p: 6 }}>
              {filteredUsers.map((u) => {
                const k = userKey(u);
                const active = k === selectedKey;
                const meta = [
                  u.canLogin === false ? 'NOLOGIN' : 'LOGIN',
                  u.authPlugin || '',
                ]
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <S.Card
                    key={k}
                    padding={8}
                    interactive
                    selected={active}
                    onClick={() => {
                      setSelectedKey(k);
                      setConfirmDropSql(null);
                      if (mode === 'create') setMode('grants');
                    }}
                  >
                    <S.Stack direction="col" gap={3}>
                      <S.Stack direction="row" align="center" gap={6}>
                        <S.Text
                          variant="mono"
                          size="xs"
                          weight={active ? 'semibold' : 'medium'}
                          truncate
                          layout={{ flex: 1, minWidth: 0 }}
                        >
                          {k}
                        </S.Text>
                        {u.isSuperuser && (
                          <S.Badge tone="warning" variant="soft" size="xs">
                            SU
                          </S.Badge>
                        )}
                        {u.locked && (
                          <S.Badge tone="danger" variant="soft" size="xs">
                            LOCKED
                          </S.Badge>
                        )}
                      </S.Stack>
                      <S.Text variant="mono" tone="muted" size="xs" truncate>
                        {meta}
                      </S.Text>
                    </S.Stack>
                  </S.Card>
                );
              })}

              {filteredUsers.length === 0 && (
                <S.Stack direction="row" align="center" justify="center" layout={{ p: 16 }}>
                  <S.Text variant="caption" tone="muted" size="xs">
                    {loadingUsers ? t('Loading...') : t('No users found.')}
                  </S.Text>
                </S.Stack>
              )}
            </S.Stack>
          </S.ScrollArea>
        </S.Stack>

        {/* Right Detail Panel */}
        <S.Stack direction="col" layout={{ flex: 1, minWidth: 0, minHeight: 0 }}>
          <Toolbar subtle={false}>
            <S.Tabs
              variant="pill"
              value={mode}
              items={[
                { id: 'grants', label: t('Grants') },
                { id: 'privileges', label: t('Grant / Revoke'), disabled: !selectedUser },
                { id: 'alter', label: t('Edit / Lock'), disabled: !selectedUser },
                { id: 'create', label: t('Create') },
              ]}
              onChange={(id) => {
                setConfirmDropSql(null);
                setMode(id as 'grants' | 'create' | 'alter' | 'privileges');
              }}
            />
            <Spacer />
            {selectedUser && mode !== 'create' && (
              <S.Button
                variant="destructive"
                size="xs"
                disabled={readOnly}
                onClick={() =>
                  setConfirmDropSql(buildDropUserSql(profile.dialect, selectedUser.name, selectedUser.host))
                }
              >
                {t('Drop User')}
              </S.Button>
            )}
          </Toolbar>

          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={12} layout={{ p: 14 }}>
              {/* GRANTS VIEW */}
              {mode === 'grants' && selectedUser && (
                <S.Card padding={12}>
                  <S.Stack direction="col" gap={10}>
                    <S.Stack direction="row" align="center" gap={8} wrap>
                      <S.Text variant="mono" size="md" weight="semibold">
                        {userKey(selectedUser)}
                      </S.Text>
                      {selectedUser.isSuperuser && (
                        <S.Badge tone="warning" variant="soft" size="xs">
                          SUPERUSER
                        </S.Badge>
                      )}
                      {selectedUser.canCreateDb && (
                        <S.Badge tone="muted" variant="soft" size="xs">
                          CREATEDB
                        </S.Badge>
                      )}
                      {selectedUser.canCreateRole && (
                        <S.Badge tone="muted" variant="soft" size="xs">
                          CREATEROLE
                        </S.Badge>
                      )}
                      {selectedUser.locked && (
                        <S.Badge tone="danger" variant="soft" size="xs">
                          LOCKED
                        </S.Badge>
                      )}
                      {selectedUser.roles && selectedUser.roles.length > 0 && (
                        <S.Text variant="mono" tone="muted" size="xs">
                          {`Roles: ${selectedUser.roles.join(', ')}`}
                        </S.Text>
                      )}
                    </S.Stack>

                    {loadingGrants ? (
                      <S.Text variant="caption" tone="muted" size="sm">
                        {t('Loading grants...')}
                      </S.Text>
                    ) : (
                      <S.Stack direction="col" gap={6}>
                        {grants.map((line, i) => (
                          <S.Box
                            key={i}
                            surface="subtle"
                            border="all"
                            radius="none"
                            layout={{ px: 10, py: 6 }}
                          >
                            <S.Text variant="mono" size="xs" selectable>
                              {line}
                            </S.Text>
                          </S.Box>
                        ))}
                        {grants.length === 0 && (
                          <S.Text variant="caption" tone="muted" size="sm">
                            {t('No explicit grants returned.')}
                          </S.Text>
                        )}
                      </S.Stack>
                    )}
                  </S.Stack>
                </S.Card>
              )}

              {/* CREATE FORM */}
              {mode === 'create' && (
                <S.Card padding={12}>
                  <S.Stack direction="col" gap={12}>
                    <S.Grid columns={profile.supportsHost ? 3 : 2} gap={10}>
                      <FormField label={t('Username / Role')}>
                        <S.Input
                          size="sm"
                          value={newName}
                          placeholder="app_reader"
                          onChange={setNewName}
                        />
                      </FormField>
                      {profile.supportsHost && (
                        <FormField label={t('Host')}>
                          <S.Input
                            size="sm"
                            value={newHost}
                            placeholder="%"
                            onChange={setNewHost}
                          />
                        </FormField>
                      )}
                      <FormField label={t('Password')}>
                        <S.Input
                          type="password"
                          size="sm"
                          value={newPassword}
                          placeholder="••••••••"
                          onChange={setNewPassword}
                        />
                      </FormField>
                    </S.Grid>

                    {profile.supportsRoleAttributes && (
                      <S.Stack direction="row" align="center" gap={14} wrap>
                        <S.Checkbox checked={newCanLogin} label="LOGIN" onChange={setNewCanLogin} />
                        <S.Checkbox checked={newCreateDb} label="CREATEDB" onChange={setNewCreateDb} />
                        <S.Checkbox checked={newCreateRole} label="CREATEROLE" onChange={setNewCreateRole} />
                        <S.Checkbox checked={newSuperuser} label="SUPERUSER" onChange={setNewSuperuser} />
                      </S.Stack>
                    )}
                  </S.Stack>
                </S.Card>
              )}

              {/* ALTER FORM */}
              {mode === 'alter' && selectedUser && (
                <S.Card padding={12}>
                  <S.Stack direction="col" gap={12}>
                    <S.Grid columns={profile.supportsHost ? 2 : 1} gap={10}>
                      <FormField label={t('New Password (optional)')}>
                        <S.Input
                          type="password"
                          size="sm"
                          value={alterPassword}
                          placeholder="Leave blank to keep"
                          onChange={setAlterPassword}
                        />
                      </FormField>
                      {profile.supportsHost && (
                        <FormField label={t('Rename Host')}>
                          <S.Input
                            size="sm"
                            value={alterNewHost}
                            onChange={setAlterNewHost}
                          />
                        </FormField>
                      )}
                    </S.Grid>

                    <S.Stack direction="row" align="center" gap={14} wrap>
                      {profile.supportsLock && (
                        <S.Checkbox
                          checked={alterLocked}
                          label={t('Account Locked / Disabled')}
                          onChange={setAlterLocked}
                        />
                      )}
                      {profile.supportsRoleAttributes && (
                        <>
                          <S.Checkbox checked={alterCanLogin} label="LOGIN" onChange={setAlterCanLogin} />
                          <S.Checkbox checked={alterCreateDb} label="CREATEDB" onChange={setAlterCreateDb} />
                        </>
                      )}
                    </S.Stack>
                  </S.Stack>
                </S.Card>
              )}

              {/* GRANT / REVOKE FORM */}
              {mode === 'privileges' && selectedUser && (
                <S.Card padding={12}>
                  <S.Stack direction="col" gap={10}>
                    <S.Stack direction="row" align="center" gap={8} wrap>
                      <S.Tabs
                        variant="pill"
                        value={privAction}
                        items={[
                          { id: 'grant', label: 'GRANT' },
                          { id: 'revoke', label: 'REVOKE' },
                        ]}
                        onChange={(id) => setPrivAction(id as 'grant' | 'revoke')}
                      />
                      <S.Select
                        size="sm"
                        value={privScope}
                        options={scopeOptions}
                        onChange={(val) => setPrivScope(val as UserPrivilegeScope)}
                      />
                      {privScope === 'database' && (
                        <S.Input
                          size="sm"
                          value={privDatabase}
                          placeholder="Database (* for all)"
                          onChange={setPrivDatabase}
                          layout={{ width: 170 }}
                        />
                      )}
                      {(privScope === 'schema' || privScope === 'table') && profile.dialect !== 'mysql' && (
                        <S.Input
                          size="sm"
                          value={privSchema}
                          placeholder="Schema (e.g. public)"
                          onChange={setPrivSchema}
                          layout={{ width: 160 }}
                        />
                      )}
                      {privScope === 'table' && profile.dialect === 'mysql' && (
                        <S.Input
                          size="sm"
                          value={privDatabase}
                          placeholder="Database"
                          onChange={setPrivDatabase}
                          layout={{ width: 160 }}
                        />
                      )}
                      {privScope === 'table' && (
                        <S.Input
                          size="sm"
                          value={privTable}
                          placeholder="Table (* for all)"
                          onChange={setPrivTable}
                          layout={{ width: 160 }}
                        />
                      )}
                      {privScope === 'role' && (
                        <S.Input
                          size="sm"
                          value={privRole}
                          placeholder="Role name"
                          onChange={setPrivRole}
                          layout={{ width: 170 }}
                        />
                      )}
                      {privAction === 'grant' && (
                        <S.Checkbox
                          checked={privGrantOption}
                          label="WITH GRANT / ADMIN OPTION"
                          onChange={setPrivGrantOption}
                        />
                      )}
                    </S.Stack>

                    {availablePrivileges.length > 0 && (
                      <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
                        <S.Stack direction="row" align="center" gap={6} wrap>
                          {availablePrivileges.map((priv) => {
                            const checked = privSelected.includes(priv);
                            return (
                              <S.Box
                                key={priv}
                                surface={checked ? 'card' : 'transparent'}
                                border="all"
                                radius="none"
                                layout={{ px: 8, py: 4 }}
                              >
                                <S.Checkbox
                                  checked={checked}
                                  label={priv}
                                  onChange={() =>
                                    setPrivSelected((cur) =>
                                      cur.includes(priv) ? cur.filter((p) => p !== priv) : [...cur, priv],
                                    )
                                  }
                                />
                              </S.Box>
                            );
                          })}
                        </S.Stack>
                      </S.Box>
                    )}
                  </S.Stack>
                </S.Card>
              )}

              {/* SQL Preview & Execute */}
              {(mode !== 'grants' || confirmDropSql) && (
                <S.Card padding={12}>
                  <S.Stack direction="col" gap={8}>
                    <SectionHeader
                      title={confirmDropSql ? t('Confirm Drop User SQL') : t('SQL Preview')}
                      actions={
                        <>
                          {confirmDropSql && (
                            <S.Button variant="ghost" size="xs" onClick={() => setConfirmDropSql(null)}>
                              {t('Cancel')}
                            </S.Button>
                          )}
                          {onOpenSqlInQuery && previewSql && !previewSql.startsWith('--') && (
                            <S.Button
                              variant="ghost"
                              size="xs"
                              onClick={() => onOpenSqlInQuery(previewSql, 'User Admin SQL')}
                            >
                              {t('Open in Query')}
                            </S.Button>
                          )}
                          <S.Button
                            variant={confirmDropSql ? 'destructive' : 'primary'}
                            size="xs"
                            disabled={executing || readOnly || !previewSql || previewSql.startsWith('--')}
                            onClick={() => void executePreviewSql()}
                          >
                            <Icon name={executing ? 'loader' : 'play'} size={12} />
                            {confirmDropSql ? t('Execute Drop') : t('Execute SQL')}
                          </S.Button>
                        </>
                      }
                    />
                    <S.Box border="all" radius="none" overflow="hidden" layout={{ height: 130 }}>
                      <S.CodeEditor
                        value={previewSql}
                        language={monacoLang}
                        readOnly
                        lineNumbers="off"
                        wordWrap="on"
                        height={130}
                        onShortcut={onShortcut}
                      />
                    </S.Box>
                  </S.Stack>
                </S.Card>
              )}
            </S.Stack>
          </S.ScrollArea>
        </S.Stack>
      </S.Stack>
    </S.Stack>
  );
}

export default UserAdminTab;
