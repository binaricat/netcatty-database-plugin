/**
 * Schema Diff, SQL Dump, SQL Restore & Cross-Connection Data Transfer Tab (v0.3.0):
 * - Mode 1 (`diff`): Cross-connection Source/Target comparison, selectable structured diff tree (`diffResult.items`),
 *   filtered migration SQL in Monaco, and 1-click Apply Selected to Target (guarded by Read-Only).
 * - Mode 2 (`dump`): Per-table checkboxes, Schema+Data or Schema-Only SQL dump + Save `.sql`.
 * - Mode 3 (`restore`): Pick `.sql` file via `ui.openFile`, live progress bar, continue-on-error toggle, error report.
 * - Mode 4 (`transfer`): Cross-connection table-to-table structure + data copy with dialect translation & progress bar.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { PluginWorkbenchShortcut } from '@netcatty/plugin-sdk/semantic';
import React, { useMemo } from 'react';
import { joinSqlScriptStatements } from '../../drivers/sqlDialect';
import { Icon } from '../../Icon';
import { Spacer, StatusBanner, Toolbar } from '../semanticKit';
import { engineToMonacoLanguage, isRelationalDriver, schemaCacheKey } from '../sessionManager';
import type { ActiveSession, SchemaDiffTabState, SchemaDiffTargetScope } from '../types';

export function buildSchemaDiffScope(
  tab: Pick<
    SchemaDiffTabState,
    'leftConnectionId' | 'leftDatabase' | 'leftSchema' | 'rightConnectionId' | 'rightDatabase' | 'rightSchema'
  >,
  leftFallbackDb = '',
  rightFallbackDb = '',
): SchemaDiffTargetScope {
  return {
    leftConnectionId: tab.leftConnectionId,
    leftDatabase: tab.leftDatabase || leftFallbackDb,
    leftSchema: tab.leftSchema,
    rightConnectionId: tab.rightConnectionId,
    rightDatabase: tab.rightDatabase || rightFallbackDb,
    rightSchema: tab.rightSchema,
  };
}

export function isSchemaDiffPlanFresh(
  tab: Pick<
    SchemaDiffTabState,
    'diffResult' | 'diffScope' | 'leftConnectionId' | 'leftDatabase' | 'leftSchema' | 'rightConnectionId' | 'rightDatabase' | 'rightSchema'
  >,
  leftFallbackDb = '',
  rightFallbackDb = '',
): boolean {
  if (!tab.diffResult || !tab.diffScope) return false;
  const current = buildSchemaDiffScope(tab, leftFallbackDb, rightFallbackDb);
  return (
    tab.diffScope.leftConnectionId === current.leftConnectionId &&
    tab.diffScope.leftDatabase === current.leftDatabase &&
    tab.diffScope.leftSchema === current.leftSchema &&
    tab.diffScope.rightConnectionId === current.rightConnectionId &&
    tab.diffScope.rightDatabase === current.rightDatabase &&
    tab.diffScope.rightSchema === current.rightSchema
  );
}

export function invalidateSchemaDiffPatch(
  patch: Partial<SchemaDiffTabState>,
): Partial<SchemaDiffTabState> {
  return {
    ...patch,
    diffResult: null,
    diffScope: null,
    selectedItemIds: [],
    error: undefined,
  };
}

export interface SchemaDiffTabProps {
  tab: SchemaDiffTabState;
  session: ActiveSession;
  sessions: Record<string, ActiveSession>;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdateTab: (patch: Partial<SchemaDiffTabState>) => void;
  onRunDiff: () => void;
  onApplySelectedDiff: (statements: string[]) => void;
  onRunDump: () => void;
  onPickRestoreFile: () => void;
  onRunRestore: () => void;
  onRunTransfer: () => void;
  onSaveSql: (sql: string, defaultName: string) => void;
  onOpenInQuery: (sql: string, targetConnectionId?: string) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

export function SchemaDiffTab({
  tab,
  session,
  sessions,
  t,
  onUpdateTab,
  onRunDiff,
  onApplySelectedDiff,
  onRunDump,
  onPickRestoreFile,
  onRunRestore,
  onRunTransfer,
  onSaveSql,
  onOpenInQuery,
  onShortcut,
}: SchemaDiffTabProps) {
  const relationalSessions = useMemo(
    () => Object.values(sessions).filter((s) => isRelationalDriver(s.driver)),
    [sessions],
  );

  const leftSession = sessions[tab.leftConnectionId] ?? session;
  const rightSession = sessions[tab.rightConnectionId] ?? session;

  const leftSchemaOptions = leftSession.schemas.length > 0
    ? leftSession.schemas.map((s) => s.name)
    : [leftSession.activeSchema || 'main'];
  const rightSchemaOptions = rightSession.schemas.length > 0
    ? rightSession.schemas.map((s) => s.name)
    : [rightSession.activeSchema || 'main'];

  const leftTables = useMemo(() => {
    const cache = leftSession.objectsBySchema[schemaCacheKey(tab.leftDatabase || leftSession.activeDatabase, tab.leftSchema)];
    return (cache?.tables ?? []).map((tbl) => tbl.name);
  }, [leftSession, tab.leftDatabase, tab.leftSchema]);

  const lang = engineToMonacoLanguage(rightSession.connection.engine);
  const targetReadOnly = Boolean(rightSession.connection.readOnly);
  const sessionReadOnly = Boolean(session.connection.readOnly);
  const diffPlanFresh = isSchemaDiffPlanFresh(tab, leftSession.activeDatabase, rightSession.activeDatabase);
  const dumpTruncated = Boolean(tab.dumpSql && /^-- WARNING: SQL dump data is TRUNCATED/m.test(tab.dumpSql));
  const sameTransferTarget =
    leftSession.connectionId === rightSession.connectionId &&
    (tab.leftDatabase || leftSession.activeDatabase) === (tab.rightDatabase || rightSession.activeDatabase) &&
    tab.leftSchema === tab.rightSchema;

  const selectedDiffStatements = useMemo(() => {
    if (!tab.diffResult) return [] as string[];
    const items = tab.diffResult.items ?? [];
    if (items.length === 0) return tab.diffResult.migrationStatements;
    const selectedSet = new Set(tab.selectedItemIds);
    return items.filter((item) => selectedSet.has(item.id)).flatMap((item) => item.sql);
  }, [tab.diffResult, tab.selectedItemIds]);

  const diffPreviewSql = useMemo(() => {
    if (!tab.diffResult) return '';
    const selectedSet = new Set(tab.selectedItemIds);
    const manualNotes = (tab.diffResult.items ?? [])
      .filter((item) => selectedSet.has(item.id) && item.requiresManualRebuild)
      .map((item) => `-- Manual rebuild required for ${item.table}: ${item.summary}${item.manualNote ? ` — ${item.manualNote}` : ''}`);
    const sqlScript = joinSqlScriptStatements(selectedDiffStatements, tab.diffResult.dialect, '\n\n');
    const blocks = [...(sqlScript ? [sqlScript] : []), ...manualNotes];
    if (blocks.length === 0) return '-- No migration statements selected';
    return blocks.join('\n\n');
  }, [tab.diffResult, tab.selectedItemIds, selectedDiffStatements]);

  const toggleDiffItem = (id: string) => {
    const next = new Set(tab.selectedItemIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onUpdateTab({ selectedItemIds: Array.from(next) });
  };

  const toggleTableSelection = (field: 'dumpTables' | 'transferTables', name: string) => {
    const cur = new Set(tab[field]);
    if (cur.has(name)) cur.delete(name);
    else cur.add(name);
    onUpdateTab({ [field]: Array.from(cur) } as Partial<SchemaDiffTabState>);
  };

  const diffConnectionOptions = useMemo(
    () => relationalSessions.map((s) => ({ value: s.connectionId, label: s.connection.name })),
    [relationalSessions],
  );

  const transferConnectionOptions = useMemo(
    () => relationalSessions.map((s) => ({ value: s.connectionId, label: `${s.connection.name} (${s.family})` })),
    [relationalSessions],
  );

  const leftSchemaSelectOptions = useMemo(
    () => leftSchemaOptions.map((s) => ({ value: s, label: s })),
    [leftSchemaOptions],
  );

  const rightSchemaSelectOptions = useMemo(
    () => rightSchemaOptions.map((s) => ({ value: s, label: s })),
    [rightSchemaOptions],
  );

  const restorePct = tab.restoreProgress && tab.restoreProgress.total > 0
    ? Math.round((tab.restoreProgress.completed / tab.restoreProgress.total) * 100)
    : 0;

  const transferPct = tab.transferProgress && tab.transferProgress.totalTables > 0
    ? Math.round(
        ((tab.transferProgress.tableIndex + (tab.transferProgress.stage === 'done' ? 1 : 0.5)) /
          tab.transferProgress.totalTables) *
          100,
      )
    : 0;

  return (
    <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}>
      {/* Mode Switcher Bar */}
      <Toolbar>
        <S.Tabs
          variant="pill"
          value={tab.mode}
          items={[
            { id: 'diff', label: t('Schema Diff') },
            { id: 'dump', label: t('SQL Dump') },
            { id: 'restore', label: t('SQL Restore') },
            { id: 'transfer', label: t('Data Transfer') },
          ]}
          onChange={(id) => onUpdateTab({ mode: id as SchemaDiffTabState['mode'], error: undefined })}
        />

        <Spacer />

        {tab.mode === 'diff' && diffPreviewSql && (
          <S.Stack direction="row" align="center" gap={6}>
            <S.Button
              variant="ghost"
              size="sm"
              disabled={!diffPlanFresh}
              onClick={() => onOpenInQuery(diffPreviewSql, tab.diffScope?.rightConnectionId ?? rightSession.connectionId)}
            >
              {t('Open in Query')}
            </S.Button>
            <S.Button
              variant="secondary"
              size="sm"
              onClick={() => onSaveSql(diffPreviewSql, `migration_${tab.leftSchema}_to_${tab.rightSchema}.sql`)}
            >
              {t('Save .sql')}
            </S.Button>
            <S.Button
              variant="primary"
              size="sm"
              disabled={tab.loading || targetReadOnly || !diffPlanFresh || selectedDiffStatements.length === 0}
              loading={tab.loading}
              title={
                !diffPlanFresh
                  ? t('Source or target changed; re-run Compare Schemas first')
                  : targetReadOnly
                    ? t('Read-Only Mode')
                    : undefined
              }
              onClick={() => onApplySelectedDiff(selectedDiffStatements)}
            >
              {`${t('Apply Selected')} (${selectedDiffStatements.length})`}
            </S.Button>
          </S.Stack>
        )}

        {tab.mode === 'dump' && tab.dumpSql && (
          <S.Stack direction="row" align="center" gap={6}>
            <S.Button
              variant="ghost"
              size="sm"
              onClick={() => onOpenInQuery(tab.dumpSql, leftSession.connectionId)}
            >
              {t('Open in Query')}
            </S.Button>
            <S.Button
              variant="secondary"
              size="sm"
              onClick={() => onSaveSql(tab.dumpSql, `${tab.leftDatabase || 'schema'}_${tab.leftSchema}.sql`)}
            >
              {t('Save .sql')}
            </S.Button>
          </S.Stack>
        )}
      </Toolbar>

      {tab.error && (
        <S.Box layout={{ px: 12, pt: 8, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={tab.error} />
        </S.Box>
      )}

      {/* MODE 1: SCHEMA DIFF */}
      {tab.mode === 'diff' && (
        <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
          <Toolbar subtle={false}>
            <S.Text variant="caption" tone="muted" weight="medium" size="xs">
              {t('Source')}
            </S.Text>
            <S.Select
              size="sm"
              value={leftSession.connectionId}
              options={diffConnectionOptions}
              onChange={(val) => {
                const nextSess = sessions[val];
                if (!nextSess) return;
                onUpdateTab(
                  invalidateSchemaDiffPatch({
                    leftConnectionId: nextSess.connectionId,
                    leftDatabase: nextSess.activeDatabase,
                    leftSchema: nextSess.activeSchema || nextSess.schemas[0]?.name || 'main',
                  }),
                );
              }}
            />
            <S.Select
              size="sm"
              value={tab.leftSchema}
              options={leftSchemaSelectOptions}
              onChange={(val) => onUpdateTab(invalidateSchemaDiffPatch({ leftSchema: val }))}
            />

            <Icon name="arrow-right" size={13} />

            <S.Text variant="caption" tone="muted" weight="medium" size="xs">
              {t('Target')}
            </S.Text>
            <S.Select
              size="sm"
              value={rightSession.connectionId}
              options={diffConnectionOptions}
              onChange={(val) => {
                const nextSess = sessions[val];
                if (!nextSess) return;
                onUpdateTab(
                  invalidateSchemaDiffPatch({
                    rightConnectionId: nextSess.connectionId,
                    rightDatabase: nextSess.activeDatabase,
                    rightSchema: nextSess.activeSchema || nextSess.schemas[0]?.name || 'main',
                  }),
                );
              }}
            />
            <S.Select
              size="sm"
              value={tab.rightSchema}
              options={rightSchemaSelectOptions}
              onChange={(val) => onUpdateTab(invalidateSchemaDiffPatch({ rightSchema: val }))}
            />

            <S.Button
              variant="primary"
              size="sm"
              disabled={tab.loading}
              loading={tab.loading}
              onClick={onRunDiff}
            >
              {`▶ ${t('Compare Schemas')}`}
            </S.Button>
          </Toolbar>

          {tab.diffResult && (
            <S.Stack
              direction="row"
              align="center"
              gap={8}
              wrap
              layout={{ px: 12, py: 6, flexShrink: 0, surface: 'subtle', border: 'bottom' }}
            >
              <S.Badge tone="success" variant="soft" size="xs">
                {`+${tab.diffResult.addedTables.length} added`}
              </S.Badge>
              <S.Badge tone="warning" variant="soft" size="xs">
                {`~${tab.diffResult.modifiedTables.length} modified`}
              </S.Badge>
              <S.Badge tone="danger" variant="soft" size="xs">
                {`-${tab.diffResult.droppedTables.length} dropped`}
              </S.Badge>
              <S.Text variant="mono" tone="muted" size="xs">
                {`${tab.diffResult.items.length} changes`}
              </S.Text>
              <Spacer />
              {tab.diffResult.items.length > 0 && (
                <S.Stack direction="row" align="center" gap={4}>
                  <S.Button
                    variant="ghost"
                    size="xs"
                    onClick={() => onUpdateTab({ selectedItemIds: tab.diffResult!.items.map((i) => i.id) })}
                  >
                    {t('Select All')}
                  </S.Button>
                  <S.Button
                    variant="ghost"
                    size="xs"
                    onClick={() => onUpdateTab({ selectedItemIds: [] })}
                  >
                    {t('Select None')}
                  </S.Button>
                </S.Stack>
              )}
            </S.Stack>
          )}

          {tab.diffResult && tab.diffResult.items.length > 0 && (
            <S.ScrollArea
              axis="y"
              layout={{ maxHeight: 200, flexShrink: 0, border: 'bottom', surface: 'background' }}
            >
              <S.Stack direction="col" gap={2} layout={{ p: 8 }}>
                {tab.diffResult.items.map((item) => {
                  const checked = tab.selectedItemIds.includes(item.id);
                  const badgeTone =
                    item.action === 'add'
                      ? 'success'
                      : item.action === 'drop'
                        ? 'danger'
                        : 'warning';
                  return (
                    <S.Stack
                      key={item.id}
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{
                        px: 8,
                        py: 5,
                        radius: 'none',
                        surface: checked ? 'subtle' : 'transparent',
                      }}
                    >
                      <S.Checkbox
                        checked={checked}
                        onChange={() => toggleDiffItem(item.id)}
                      />
                      <S.Badge tone={badgeTone} variant="soft" size="xs">
                        {item.action.toUpperCase()}
                      </S.Badge>
                      <S.Badge tone="muted" variant="outline" size="xs">
                        {item.kind}
                      </S.Badge>
                      {item.requiresManualRebuild && (
                        <S.Badge tone="warning" variant="soft" size="xs">
                          manual rebuild
                        </S.Badge>
                      )}
                      <S.Text variant="mono" size="xs" truncate layout={{ flex: 1, minWidth: 0 }}>
                        {item.summary}
                      </S.Text>
                    </S.Stack>
                  );
                })}
              </S.Stack>
            </S.ScrollArea>
          )}

          <S.Box layout={{ flex: 1, minHeight: 200 }}>
            <S.CodeEditor
              value={diffPreviewSql || '-- Choose Source & Target schemas and click Compare Schemas.'}
              language={lang}
              readOnly
              wordWrap="on"
              layout={{ flex: 1, height: '100%', minHeight: 200 }}
              onShortcut={onShortcut}
            />
          </S.Box>
        </S.Stack>
      )}

      {/* MODE 2: SQL DUMP */}
      {tab.mode === 'dump' && (
        <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
          <Toolbar subtle={false}>
            <S.Checkbox
              checked={tab.includeData}
              label={t('Include INSERT data')}
              onChange={(checked) => onUpdateTab({ includeData: checked })}
            />
            <S.Button
              variant="ghost"
              size="xs"
              onClick={() => onUpdateTab({ dumpTables: [...leftTables] })}
            >
              {t('Select All')}
            </S.Button>
            <S.Button
              variant="ghost"
              size="xs"
              onClick={() => onUpdateTab({ dumpTables: [] })}
            >
              {t('Select None')}
            </S.Button>
            <Spacer />
            <S.Button
              variant="primary"
              size="sm"
              disabled={tab.loading}
              loading={tab.loading}
              onClick={onRunDump}
            >
              {t('Generate Dump SQL')}
            </S.Button>
          </Toolbar>

          {leftTables.length > 0 && (
            <S.ScrollArea axis="y" layout={{ maxHeight: 130, flexShrink: 0, border: 'bottom', surface: 'subtle' }}>
              <S.Stack direction="row" align="center" gap={6} wrap layout={{ p: 10 }}>
                {leftTables.map((tbl) => {
                  const checked = tab.dumpTables.length === 0 || tab.dumpTables.includes(tbl);
                  return (
                    <S.Box
                      key={tbl}
                      surface={checked ? 'card' : 'transparent'}
                      border="all"
                      radius="none"
                      layout={{ px: 8, py: 4 }}
                    >
                      <S.Checkbox
                        checked={checked}
                        label={tbl}
                        onChange={() => {
                          if (tab.dumpTables.length === 0) {
                            onUpdateTab({ dumpTables: leftTables.filter((n) => n !== tbl) });
                          } else {
                            toggleTableSelection('dumpTables', tbl);
                          }
                        }}
                      />
                    </S.Box>
                  );
                })}
              </S.Stack>
            </S.ScrollArea>
          )}

          {dumpTruncated && (
            <S.Box layout={{ px: 12, pt: 8, flexShrink: 0 }}>
              <StatusBanner
                tone="warning"
                icon="alert-circle"
                message={t('SQL dump reached the row limit for one or more tables; see WARNING comments at the top of the dump.')}
              />
            </S.Box>
          )}

          <S.Box layout={{ flex: 1, minHeight: 200 }}>
            <S.CodeEditor
              value={tab.dumpSql || '-- Click Generate Dump SQL to export CREATE TABLE & INSERT statements.'}
              language={lang}
              readOnly
              wordWrap="on"
              layout={{ flex: 1, height: '100%', minHeight: 200 }}
              onShortcut={onShortcut}
            />
          </S.Box>
        </S.Stack>
      )}

      {/* MODE 3: SQL RESTORE */}
      {tab.mode === 'restore' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={12} layout={{ p: 16, maxWidth: 820 }}>
            <S.Card padding={14}>
              <S.Stack direction="col" gap={12}>
                <S.Stack direction="row" align="center" gap={8}>
                  <S.Text variant="h3" size="md" weight="semibold">
                    {`${t('SQL Restore')} → ${session.connection.name}`}
                  </S.Text>
                  {sessionReadOnly && (
                    <S.Badge tone="warning" variant="soft" size="xs">
                      {t('Read-Only')}
                    </S.Badge>
                  )}
                </S.Stack>

                <S.Stack
                  direction="row"
                  align="center"
                  gap={10}
                  layout={{ px: 10, py: 8, surface: 'subtle', border: 'all', radius: 'none' }}
                >
                  <S.Text variant="mono" size="sm" tone={tab.restoreFileName ? 'default' : 'muted'} truncate layout={{ flex: 1, minWidth: 0 }}>
                    {tab.restoreFileName || 'Choose a .sql dump file to restore'}
                  </S.Text>
                  <S.Button variant="secondary" size="sm" onClick={onPickRestoreFile}>
                    <Icon name="folder" size={13} />
                    {t('Choose SQL File...')}
                  </S.Button>
                </S.Stack>

                <S.Stack direction="row" align="center" gap={10}>
                  <S.Checkbox
                    checked={tab.restoreContinueOnError}
                    label={t('Continue on error')}
                    onChange={(checked) => onUpdateTab({ restoreContinueOnError: checked })}
                  />
                  <Spacer />
                  <S.Button
                    variant="primary"
                    size="sm"
                    disabled={tab.loading || sessionReadOnly || !tab.restoreSql.trim()}
                    loading={tab.loading}
                    onClick={onRunRestore}
                  >
                    {`▶ ${t('Run Restore')}`}
                  </S.Button>
                </S.Stack>

                {tab.restoreProgress && (
                  <S.Stack direction="col" gap={6} layout={{ pt: 4 }}>
                    <S.Stack direction="row" align="center" justify="between" gap={8}>
                      <S.Text variant="mono" size="xs">
                        {`${tab.restoreProgress.completed} / ${tab.restoreProgress.total} statements`}
                      </S.Text>
                      <S.Text variant="mono" size="xs" tone="muted">
                        {`OK ${tab.restoreProgress.succeeded} · ERR ${tab.restoreProgress.failed}`}
                      </S.Text>
                    </S.Stack>
                    <S.Box surface="muted" radius="full" overflow="hidden" layout={{ height: 6, width: '100%' }}>
                      <S.Box surface="primary" radius="full" layout={{ height: 6, width: `${restorePct}%` }} />
                    </S.Box>
                  </S.Stack>
                )}

                {tab.restoreResult && (
                  <S.Box surface="subtle" border="all" radius="none" layout={{ p: 12 }}>
                    <S.Stack direction="col" gap={8}>
                      <S.Stack direction="row" align="center" gap={8} wrap>
                        <S.Badge tone="success" variant="soft" size="xs">
                          {`Succeeded: ${tab.restoreResult.succeeded}`}
                        </S.Badge>
                        <S.Badge
                          tone={tab.restoreResult.failed > 0 ? 'danger' : 'muted'}
                          variant="soft"
                          size="xs"
                        >
                          {`Failed: ${tab.restoreResult.failed}`}
                        </S.Badge>
                        <S.Text variant="mono" tone="muted" size="xs">
                          {`${tab.restoreResult.executionMs} ms`}
                        </S.Text>
                      </S.Stack>

                      {tab.restoreResult.errors.length > 0 && (
                        <S.Stack direction="col" gap={4}>
                          {tab.restoreResult.errors.map((err, i) => (
                            <S.Box
                              key={i}
                              surface="danger-soft"
                              border="all"
                              radius="none"
                              layout={{ px: 8, py: 5 }}
                            >
                              <S.Text variant="mono" size="xs" tone="danger" selectable>
                                {`#${err.index + 1}: ${err.message}`}
                              </S.Text>
                            </S.Box>
                          ))}
                        </S.Stack>
                      )}
                    </S.Stack>
                  </S.Box>
                )}
              </S.Stack>
            </S.Card>
          </S.Stack>
        </S.ScrollArea>
      )}

      {/* MODE 4: CROSS-CONNECTION DATA TRANSFER */}
      {tab.mode === 'transfer' && (
        <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
          <S.Stack direction="col" gap={12} layout={{ p: 16, maxWidth: 960 }}>
            <S.Card padding={14}>
              <S.Stack direction="col" gap={12}>
                <S.Stack direction="row" align="center" gap={8} wrap>
                  <S.Text variant="caption" tone="muted" weight="medium" size="xs">
                    {t('Source')}
                  </S.Text>
                  <S.Select
                    size="sm"
                    value={leftSession.connectionId}
                    options={transferConnectionOptions}
                    onChange={(val) => {
                      const nextSess = sessions[val];
                      if (!nextSess) return;
                      onUpdateTab({
                        leftConnectionId: nextSess.connectionId,
                        leftDatabase: nextSess.activeDatabase,
                        leftSchema: nextSess.activeSchema || nextSess.schemas[0]?.name || 'main',
                        transferTables: [],
                      });
                    }}
                  />
                  <Icon name="arrow-right" size={13} />
                  <S.Text variant="caption" tone="muted" weight="medium" size="xs">
                    {t('Target')}
                  </S.Text>
                  <S.Select
                    size="sm"
                    value={rightSession.connectionId}
                    options={transferConnectionOptions}
                    onChange={(val) => {
                      const nextSess = sessions[val];
                      if (!nextSess) return;
                      onUpdateTab({
                        rightConnectionId: nextSess.connectionId,
                        rightDatabase: nextSess.activeDatabase,
                        rightSchema: nextSess.activeSchema || nextSess.schemas[0]?.name || 'main',
                      });
                    }}
                  />
                  {targetReadOnly && (
                    <S.Badge tone="warning" variant="soft" size="xs">
                      {t('Read-Only')}
                    </S.Badge>
                  )}
                </S.Stack>

                <S.Stack direction="row" align="center" gap={12} wrap>
                  <S.Checkbox
                    checked={tab.transferCreateTables}
                    label={t('Create target tables')}
                    onChange={(checked) => onUpdateTab({ transferCreateTables: checked })}
                  />
                  <S.Checkbox
                    checked={tab.transferDropIfExists}
                    label={t('Drop if exists')}
                    onChange={(checked) => onUpdateTab({ transferDropIfExists: checked })}
                  />
                  <S.Checkbox
                    checked={tab.transferIncludeData}
                    label={t('Include data')}
                    onChange={(checked) => onUpdateTab({ transferIncludeData: checked })}
                  />
                  <Spacer />
                  <S.Button
                    variant="ghost"
                    size="xs"
                    onClick={() => onUpdateTab({ transferTables: [...leftTables] })}
                  >
                    {t('Select All')}
                  </S.Button>
                  <S.Button
                    variant="primary"
                    size="sm"
                    disabled={tab.loading || targetReadOnly || sameTransferTarget || tab.transferTables.length === 0}
                    loading={tab.loading}
                    title={
                      sameTransferTarget
                        ? t('Source and target point to the same connection and schema; choose a different target.')
                        : undefined
                    }
                    onClick={onRunTransfer}
                  >
                    {`▶ ${t('Start Transfer')} (${tab.transferTables.length})`}
                  </S.Button>
                </S.Stack>

                {sameTransferTarget && (
                  <StatusBanner
                    tone="warning"
                    icon="alert-circle"
                    message={t('Source and target point to the same connection and schema; choose a different target to avoid overwriting source tables.')}
                  />
                )}

                <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
                  {leftTables.length > 0 ? (
                    <S.Stack direction="row" align="center" gap={6} wrap>
                      {leftTables.map((tbl) => {
                        const checked = tab.transferTables.includes(tbl);
                        return (
                          <S.Box
                            key={tbl}
                            surface={checked ? 'card' : 'transparent'}
                            border="all"
                            radius="none"
                            layout={{ px: 8, py: 4 }}
                          >
                            <S.Checkbox
                              checked={checked}
                              label={tbl}
                              onChange={() => toggleTableSelection('transferTables', tbl)}
                            />
                          </S.Box>
                        );
                      })}
                    </S.Stack>
                  ) : (
                    <S.Text variant="caption" tone="muted" size="sm">
                      Open the source schema in the Explorer to load its table list.
                    </S.Text>
                  )}
                </S.Box>

                {tab.transferProgress && (
                  <S.Stack direction="col" gap={6}>
                    <S.Stack direction="row" align="center" justify="between" gap={8}>
                      <S.Text variant="mono" size="xs">
                        {`Table ${tab.transferProgress.tableIndex + 1}/${tab.transferProgress.totalTables}: ${tab.transferProgress.table} (${tab.transferProgress.stage})`}
                      </S.Text>
                      <S.Text variant="mono" size="xs" tone="muted">
                        {`${tab.transferProgress.rowsCopied} rows`}
                      </S.Text>
                    </S.Stack>
                    <S.Box surface="muted" radius="full" overflow="hidden" layout={{ height: 6, width: '100%' }}>
                      <S.Box surface="primary" radius="full" layout={{ height: 6, width: `${transferPct}%` }} />
                    </S.Box>
                  </S.Stack>
                )}

                {tab.transferResult && (
                  <S.Box surface="card" border="all" radius="none" overflow="hidden">
                    <S.Table
                      compact
                      striped
                      columns={[
                        { key: 'table', label: 'Table' },
                        { key: 'rowsCopied', label: 'Rows Copied' },
                        { key: 'status', label: 'Status' },
                      ]}
                      rows={tab.transferResult.tables.map((r) => ({
                        table: r.table,
                        rowsCopied: r.rowsCopied,
                        status: r.error || r.warnings?.join('; ') || 'OK',
                      }))}
                    />
                  </S.Box>
                )}
              </S.Stack>
            </S.Card>
          </S.Stack>
        </S.ScrollArea>
      )}
    </S.Stack>
  );
}
