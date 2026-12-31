import * as S from '@netcatty/plugin-sdk/semantic';
import { CodeBlock, FormField, StatusBanner } from './ui/semanticKit';
import React, { useState } from 'react';
import { AgentAssistant } from './AgentAssistant';
import { PluginContext } from '@netcatty/plugin-sdk';
import type { DatabaseSchemaResult } from './databaseTypes';
import { tasks } from './domain';
import type { Translate } from './i18n';
import { useSqlAssistant } from './useSqlAssistant';

export function SqlAssistant({ context, schema, sql, label, engine, dialect, disabled, insert, t }: {
  context: PluginContext; schema: DatabaseSchemaResult | null; sql: string; label: string; engine?: string; dialect?: string;
  disabled: boolean; insert: (draft: string) => void; t: Translate;
}) {
  const [mode,setMode] = useState<'draft'|'agent'>('draft');
  const ai = useSqlAssistant(context, schema, sql, label, engine, dialect);
  const status = !ai.enabled || ai.failure ? t('Unavailable') : ai.busy ? t('Generating unexecuted draft...') : ai.stopped ? t('Stopped - draft remains unexecuted.') : t('Host model - checked when you run assistance.');
  return (
    <S.Stack direction="col" gap={10}>
      <FormField label={t('AI mode')}>
        <S.Select
          size="sm"
          value={mode}
          options={[
            { value: 'draft', label: t('SQL draft assistant') },
            { value: 'agent', label: t('Agent conversation') },
          ]}
          onChange={value => {
            ai.stop();
            setMode(value as typeof mode);
          }}
        />
      </FormField>
      {mode === 'agent' ? (
        <AgentAssistant context={context} schema={schema} sql={sql} label={label} engine={engine} dialect={dialect} disabled={disabled} insert={insert} t={t} />
      ) : (
        <S.Stack direction="col" gap={8}>
          <S.Button variant="secondary" size="xs" disabled={ai.busy || (!ai.conversation.length && !ai.hasLastRequest)} onClick={ai.reset}>
            {t('New AI conversation')}
          </S.Button>
          <S.Text variant="caption" tone="muted" size="xs">{t('Recent turns stay in this panel only and are sent with follow-up requests.')}</S.Text>
          <S.Text variant="caption" tone="muted" size="xs">{status + (ai.model ? ` ${t('Host model')}: ${ai.model}` : '')}</S.Text>
          {!ai.enabled ? (
            <StatusBanner tone="warning" message={t('Host AI is unavailable on this host.')} />
          ) : (
            <S.Stack direction="col" gap={8}>
              <S.Text variant="caption" tone="muted" size="xs">{t('Shares connected schema metadata, connection label, current editor SQL and your request with the host model. No result rows. Do not include secrets.')}</S.Text>
              <FormField label={t('SQL assistance task')}>
                <S.Select
                  size="sm"
                  value={ai.task}
                  disabled={ai.busy}
                  options={tasks.map((task) => ({ value: task, label: t(task) }))}
                  onChange={(value) => {
                    const task = tasks.find(task => task === value);
                    if (task) ai.setTask(task);
                  }}
                />
              </FormField>
              <FormField label={t('Your request')}>
                <S.Textarea rows={4} value={ai.request} disabled={ai.busy} onChange={(value) => ai.setRequest(value.slice(0, 1500))} />
              </FormField>
              <S.Stack direction="row" align="center" gap={6} wrap>
                <S.Button variant="primary" size="xs" disabled={disabled || ai.busy || !schema?.tables.length} onClick={() => void ai.run()}>
                  {t('Run assistance')}
                </S.Button>
                <S.Button variant="secondary" size="xs" disabled={!ai.busy} onClick={ai.stop}>
                  {t('Stop')}
                </S.Button>
                {ai.hasLastRequest && (
                  <>
                    <S.Button variant="secondary" size="xs" disabled={disabled || ai.busy} onClick={() => void ai.retryLast()}>
                      {t('Retry last request')}
                    </S.Button>
                    <S.Button variant="secondary" size="xs" disabled={ai.busy} onClick={ai.editLast}>
                      {t('Edit last request')}
                    </S.Button>
                  </>
                )}
              </S.Stack>
              {ai.hasLastRequest && (
                <S.Stack direction="col" gap={4}>
                  {ai.lastRequest && (
                    <S.Text variant="caption" size="xs">
                      {`${t(ai.lastRequest.task)}: ${ai.lastRequest.request.slice(0, 240)}${ai.lastRequest.request.length > 240 ? '…' : ''}`}
                    </S.Text>
                  )}
                  <S.Text variant="caption" tone="muted" size="xs">
                    {t('Retry reuses the original SQL and schema, which may differ from the current editor. Edit restores the request without sending; Run assistance uses current context.')}
                  </S.Text>
                </S.Stack>
              )}
              {ai.failure && <StatusBanner tone="danger" message={t(ai.failure)} />}
            </S.Stack>
          )}
          <S.Text variant="caption" tone="muted" size="xs">
            {`${t('Unexecuted AI draft')}. ${t('Insertion replaces editor text only. Review SQL and parameters before Run read query or Review write. Nothing executes automatically.')}`}
          </S.Text>
          <CodeBlock code={ai.draft || t('No draft generated.')} maxHeight={200} />
          {ai.draft && !ai.insertableSql && (
            <S.Text variant="caption" tone="muted" size="xs">{t('No unambiguous SQL block to insert. Explanation remains a draft.')}</S.Text>
          )}
          <S.Button
            variant="primary"
            size="xs"
            disabled={disabled || ai.busy || ai.stopped || Boolean(ai.failure) || !ai.insertableSql}
            onClick={() => { if (ai.insertableSql) insert(ai.insertableSql); }}
          >
            {t('Insert draft into editor')}
          </S.Button>
        </S.Stack>
      )}
    </S.Stack>
  );
}
