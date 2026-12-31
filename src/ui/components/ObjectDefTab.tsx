/**
 * Dedicated Object Definition, Editable Source & Routine Execution Tab (Full Workbench Parity):
 * - Displays & edits Views, Materialized Views, Functions, Procedures, Triggers,
 *   Sequences, MySQL Events, Custom Types, Extensions, and Synonyms in Monaco.
 * - Save & Compile edited DDL (with read-only guard).
 * - Execute Routine panel parsing IN/OUT/INOUT params for PG / MySQL / MSSQL.
 * - Sequence Alter/Restart, Materialized View Refresh, Trigger & Event Enable/Disable.
 * - Object Dependencies bar.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { PluginWorkbenchShortcut } from '@netcatty/plugin-sdk/semantic';
import React, { useMemo, useState } from 'react';
import { Icon } from '../../Icon';
import {
  buildMysqlEventToggleSql,
  buildRefreshMaterializedViewSql,
  buildRoutineExecutionSql,
  buildSequenceAlterSql,
  buildTriggerToggleSql,
  canGenerateRoutineExecutionSql,
  parseRoutineParameters,
} from '../../sql/routineSql';
import { CodeBlock, Spacer, StatusBanner, Toolbar } from '../semanticKit';
import { engineToMonacoLanguage, engineToSqlDialect } from '../sessionManager';
import type { ActiveSession, ObjectDefTabState } from '../types';

export interface ObjectDefTabProps {
  tab: ObjectDefTabState;
  session: ActiveSession;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onOpenInQuery: (sql: string) => void;
  onRunInQuery?: (sql: string, title?: string) => void;
  onCopyDdl: (sql: string) => void;
  onOpenViewData?: () => void;
  onExecuteSql?: (sql: string, title?: string) => Promise<void>;
  onUpdateTab?: (patch: Partial<ObjectDefTabState>) => void;
  onShortcut?: (shortcut: PluginWorkbenchShortcut) => void;
}

export function ObjectDefTab({
  tab,
  session,
  t,
  onOpenInQuery,
  onRunInQuery,
  onCopyDdl,
  onOpenViewData,
  onExecuteSql,
  onUpdateTab,
  onShortcut,
}: ObjectDefTabProps) {
  const readOnly = Boolean(session.connection.readOnly);
  const language = engineToMonacoLanguage(session.connection.engine);
  const dialect = engineToSqlDialect(session.connection.engine);
  const kindBadge = tab.objectKind.replaceAll('_', ' ').toUpperCase();

  const [editing, setEditing] = useState(false);
  const [draftDdl, setDraftDdl] = useState(tab.definition);
  const [saving, setSaving] = useState(false);
  const [showExecPanel, setShowExecPanel] = useState(false);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [seqRestartVal, setSeqRestartVal] = useState('');
  const [seqIncVal, setSeqIncVal] = useState('');
  const [showDeps, setShowDeps] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const isRoutine = tab.objectKind === 'function' || tab.objectKind === 'procedure';
  const routineKind = tab.objectKind === 'procedure' ? 'procedure' : 'function';
  const isViewLike = tab.objectKind === 'view' || tab.objectKind === 'materialized_view';
  const strippedDefHead = tab.definition.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '').trim();
  const isRoutineDdl =
    /^(?:CREATE|ALTER)\s+(?:(?:OR\s+(?:REPLACE|ALTER)|DEFINER\s*=\s*\S+|TEMP(?:ORARY)?|TRANSIENT|SECURE|EXTERNAL|AGGREGATE|TABLE|SCALAR)\s+)*(?:FUNCTION|PROCEDURE|PROC)\b/i.test(
      strippedDefHead,
    );
  const isBodyOnlyDef =
    (isViewLike && !/^(?:CREATE|ALTER)\b/i.test(strippedDefHead)) ||
    (isRoutine && !isRoutineDdl);
  const canEditSource = !readOnly && !isBodyOnlyDef;
  const parsedParams = useMemo(
    () => (isRoutine && (session.family !== 'http_sql' || tab.arguments !== undefined)
      ? parseRoutineParameters(tab.arguments, dialect, session.connection.engine)
      : []),
    [isRoutine, session.family, session.connection.engine, tab.arguments, dialect],
  );
  const canExecuteRoutine = isRoutine && canGenerateRoutineExecutionSql({
    family: session.family,
    engine: session.connection.engine,
    kind: routineKind,
    argumentsText: tab.arguments,
    returnType: tab.returnType,
    params: parsedParams,
  });

  const generatedCallSql = useMemo(() => {
    if (!canExecuteRoutine) return '';
    return buildRoutineExecutionSql({
      dialect,
      engine: session.connection.engine,
      db: tab.database,
      schema: tab.schema,
      name: tab.name,
      kind: routineKind,
      returnType: tab.returnType,
      params: parsedParams,
      values: paramValues,
    });
  }, [canExecuteRoutine, dialect, session.connection.engine, tab.database, tab.schema, tab.name, routineKind, tab.returnType, parsedParams, paramValues]);

  const runActionSql = async (sql: string, label: string) => {
    if (!onExecuteSql) {
      onOpenInQuery(sql);
      return false;
    }
    setSaving(true);
    setStatusMsg(null);
    try {
      await onExecuteSql(sql, label);
      setStatusMsg(`${label}: OK`);
      return true;
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveCompile = async () => {
    if (!canEditSource || !draftDdl.trim()) return;
    if (!await runActionSql(draftDdl, `${t('Save & Compile')} ${tab.name}`)) return;
    onUpdateTab?.({ definition: draftDdl, dirty: false });
    setEditing(false);
  };

  const deps = tab.dependencies ?? [];

  return (
    <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}>
      <Toolbar wrap>
        <S.Stack direction="row" align="center" gap={6} wrap>
          <S.Badge tone="primary" variant="soft" size="xs">
            {kindBadge}
          </S.Badge>
          <S.Text variant="mono" size="sm" weight="semibold">
            {`${tab.schema ? `${tab.schema}.` : ''}${tab.name}`}
          </S.Text>
          {tab.tableName && (
            <S.Badge tone="muted" variant="soft" size="xs">
              {`ON ${tab.tableName}`}
            </S.Badge>
          )}
          {tab.language && (
            <S.Badge tone="muted" variant="soft" size="xs">
              {tab.language}
            </S.Badge>
          )}
          {tab.returnType && (
            <S.Badge tone="muted" variant="soft" size="xs">
              {`-> ${tab.returnType}`}
            </S.Badge>
          )}
          {tab.timing && tab.event && (
            <S.Badge tone="muted" variant="soft" size="xs">
              {`${tab.timing} ${tab.event}`}
            </S.Badge>
          )}
          {tab.enabled === false && (
            <S.Badge tone="warning" variant="soft" size="xs">
              {t('Disabled')}
            </S.Badge>
          )}
        </S.Stack>

        <Spacer />

        <S.Stack direction="row" align="center" gap={6} wrap>
          {isViewLike && onOpenViewData && (
            <S.Button variant="secondary" size="sm" onClick={onOpenViewData}>
              <Icon name="table" size={13} />
              {t('Open Data')}
            </S.Button>
          )}
          {tab.objectKind === 'materialized_view' && !readOnly && (
            <S.Button
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={() =>
                void runActionSql(
                  buildRefreshMaterializedViewSql({
                    dialect,
                    db: tab.database,
                    schema: tab.schema,
                    name: tab.name,
                  }),
                  t('Refresh Materialized View'),
                )
              }
            >
              <Icon name="refresh" size={13} />
              {t('Refresh MV')}
            </S.Button>
          )}
          {canExecuteRoutine && (
            <S.Button
              variant={showExecPanel ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => setShowExecPanel((v) => !v)}
            >
              <Icon name="play" size={13} />
              {t('Execute')}
            </S.Button>
          )}
          {tab.objectKind === 'trigger' && tab.tableName && !readOnly && (dialect === 'postgres' || dialect === 'mssql') && (
            <S.Button
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={() => {
                const nextEnable = tab.enabled === false;
                void runActionSql(
                  buildTriggerToggleSql({
                    dialect,
                    db: tab.database,
                    schema: tab.schema,
                    tableName: tab.tableName!,
                    triggerName: tab.name,
                    enable: nextEnable,
                  }),
                  nextEnable ? t('Enable Trigger') : t('Disable Trigger'),
                ).then((applied) => { if (applied) onUpdateTab?.({ enabled: nextEnable }); });
              }}
            >
              {tab.enabled === false ? t('Enable Trigger') : t('Disable Trigger')}
            </S.Button>
          )}
          {tab.objectKind === 'event' && !readOnly && dialect === 'mysql' && (
            <S.Button
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={() => {
                const nextEnable = tab.enabled === false;
                void runActionSql(
                  buildMysqlEventToggleSql(tab.database, tab.name, nextEnable),
                  nextEnable ? t('Enable Event') : t('Disable Event'),
                ).then((applied) => { if (applied) onUpdateTab?.({ enabled: nextEnable }); });
              }}
            >
              {tab.enabled === false ? t('Enable Event') : t('Disable Event')}
            </S.Button>
          )}
          {canEditSource && !editing && (
            <S.Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setDraftDdl(tab.definition);
                setEditing(true);
              }}
            >
              {t('Edit Source')}
            </S.Button>
          )}
          {canEditSource && editing && (
            <>
              <S.Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setDraftDdl(tab.definition);
                  setEditing(false);
                }}
              >
                {t('Cancel')}
              </S.Button>
              <S.Button
                variant="primary"
                size="sm"
                disabled={saving}
                loading={saving}
                onClick={() => void handleSaveCompile()}
              >
                {t('Save & Compile')}
              </S.Button>
            </>
          )}
          <S.Button
            variant="ghost"
            size="sm"
            onClick={() => onCopyDdl(editing ? draftDdl : tab.definition)}
          >
            {t('Copy DDL')}
          </S.Button>
          <S.Button
            variant="secondary"
            size="sm"
            onClick={() => onOpenInQuery(editing ? draftDdl : tab.definition)}
          >
            <Icon name="file-code" size={13} />
            {t('Open in Query')}
          </S.Button>
        </S.Stack>
      </Toolbar>

      {statusMsg && (
        <S.Box layout={{ px: 12, pt: 8, flexShrink: 0 }}>
          <StatusBanner tone="default" message={statusMsg} />
        </S.Box>
      )}

      {/* Routine Execution Parameter Form */}
      {canExecuteRoutine && showExecPanel && (
        <S.Stack
          direction="col"
          gap={10}
          layout={{
            p: 12,
            flexShrink: 0,
            surface: 'subtle',
            border: 'bottom',
          }}
        >
          <S.Stack direction="row" align="center" gap={8}>
            <S.Text variant="h3" size="sm" weight="semibold">
              {`${t('Execute')} ${tab.objectKind === 'procedure' ? t('Procedure') : t('Function')}: ${tab.name}`}
            </S.Text>
            <Spacer />
            <S.Button
              variant="secondary"
              size="sm"
              onClick={() => onOpenInQuery(generatedCallSql)}
            >
              {t('Open in Query')}
            </S.Button>
            <S.Button
              variant="primary"
              size="sm"
              disabled={saving}
              loading={saving}
              onClick={() => {
                if (onRunInQuery) {
                  onRunInQuery(generatedCallSql, `${t('Execute')} ${tab.name}`);
                } else {
                  void runActionSql(generatedCallSql, `${t('Execute')} ${tab.name}`);
                }
              }}
            >
              {`▶ ${t('Run')}`}
            </S.Button>
          </S.Stack>
          {parsedParams.length > 0 ? (
            <S.Grid columns={3} gap={8}>
              {parsedParams.map((p) => (
                <S.Stack key={p.name} direction="col" gap={4}>
                  <S.Stack direction="row" align="center" gap={5}>
                    <S.Badge tone="primary" variant="soft" size="xs">
                      {p.mode}
                    </S.Badge>
                    <S.Text variant="mono" size="xs" weight="medium">
                      {p.name}
                    </S.Text>
                    <S.Text variant="mono" size="xs" tone="muted" truncate>
                      {p.dataType}
                    </S.Text>
                  </S.Stack>
                  <S.Input
                    size="xs"
                    disabled={p.mode === 'OUT'}
                    placeholder={p.mode === 'OUT' ? '(OUTPUT)' : (p.defaultValue ?? 'NULL')}
                    value={paramValues[p.name] ?? ''}
                    onChange={(val) => {
                      setParamValues((prev) => ({ ...prev, [p.name]: val }));
                    }}
                  />
                </S.Stack>
              ))}
            </S.Grid>
          ) : (
            <S.Text variant="mono" size="xs" tone="muted">
              {t('No parameters')}
            </S.Text>
          )}
          <CodeBlock code={generatedCallSql} maxHeight={120} />
        </S.Stack>
      )}

      {/* Sequence Quick Alter / Restart Strip */}
      {tab.objectKind === 'sequence' && !readOnly && (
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
          <S.Text variant="caption" tone="muted" weight="semibold" size="xs">
            {t('Alter Sequence')}
          </S.Text>
          <S.Input
            size="xs"
            placeholder="RESTART WITH (e.g. 100)"
            value={seqRestartVal}
            onChange={(val) => setSeqRestartVal(val)}
            layout={{ width: 200 }}
          />
          <S.Input
            size="xs"
            placeholder="INCREMENT BY (e.g. 1)"
            value={seqIncVal}
            onChange={(val) => setSeqIncVal(val)}
            layout={{ width: 180 }}
          />
          <S.Button
            variant="secondary"
            size="sm"
            disabled={saving}
            onClick={() =>
              void runActionSql(
                buildSequenceAlterSql({
                  dialect,
                  db: tab.database,
                  schema: tab.schema,
                  name: tab.name,
                  restartWith: seqRestartVal || undefined,
                  increment: seqIncVal || undefined,
                }),
                t('Alter Sequence'),
              )
            }
          >
            {t('Apply')}
          </S.Button>
        </S.Stack>
      )}

      <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
        <S.CodeEditor
          value={
            editing
              ? draftDdl
              : tab.definition || `-- Definition not available for ${tab.objectKind} ${tab.name}`
          }
          language={language}
          readOnly={!editing}
          wordWrap="on"
          layout={{ flex: 1, minHeight: 240 }}
          onChange={editing ? ({ value }) => setDraftDdl(value) : undefined}
          onShortcut={onShortcut ? ({ shortcut }) => onShortcut(shortcut) : undefined}
        />
      </S.Stack>

      {/* Collapsible Object Dependencies */}
      {showDeps && deps.length > 0 && (
        <S.Stack
          direction="col"
          gap={6}
          layout={{
            px: 12,
            py: 8,
            flexShrink: 0,
            surface: 'subtle',
            border: 'top',
          }}
        >
          <S.Text variant="caption" weight="semibold" size="xs">
            {t('Dependencies')}
          </S.Text>
          <S.Stack direction="row" gap={6} wrap>
            {deps.map((d, idx) => (
              <S.Badge key={`${d.schema}.${d.name}:${idx}`} tone="muted" variant="soft" size="xs">
                {`${d.direction === 'referenced_by' ? '<-' : '->'} ${d.kind}: ${d.schema}.${d.name}`}
              </S.Badge>
            ))}
          </S.Stack>
        </S.Stack>
      )}

      <S.Stack
        direction="row"
        align="center"
        gap={10}
        layout={{
          px: 12,
          py: 6,
          flexShrink: 0,
          surface: 'subtle',
          border: 'top',
        }}
      >
        <S.Text variant="mono" size="xs" tone="muted">
          {`${tab.database}${tab.schema ? ` / ${tab.schema}` : ''}`}
        </S.Text>
        {tab.arguments && (
          <S.Text variant="mono" size="xs" tone="muted" truncate>
            {`(${tab.arguments})`}
          </S.Text>
        )}
        {deps.length > 0 && (
          <S.Button
            variant="ghost"
            size="xs"
            active={showDeps}
            onClick={() => setShowDeps((v) => !v)}
          >
            {`${t('Dependencies')} (${deps.length})`}
          </S.Button>
        )}
        <Spacer />
        <S.Badge tone={editing ? 'primary' : 'muted'} variant="soft" size="xs">
          {editing ? t('Editing') : t('Read-Only')}
        </S.Badge>
      </S.Stack>
    </S.Stack>
  );
}
