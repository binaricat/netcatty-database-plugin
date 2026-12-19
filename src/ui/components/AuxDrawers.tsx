/**
 * Harmonious `DrawerShell`-based docked right drawers (SDK v2 — never destroying active tabs):
 * - AI SQL Assistant (`context.ai` via `DraftStream`, supports 1-click Fix with AI pre-fill)
 * - Query History & Saved Snippets
 * - Cell & Row Inspector (Monaco JSON/text editor)
 * - SQL Preview / Diff (read-only Monaco + Commit CTA)
 * - Destructive SQL Confirmation Drawer (P0-2)
 * - SQL Parameter Binding Prompt Drawer (P0-6)
 * - Import Data Wizard (CSV / JSON / SQL / XLSX via `ui.openFile` + column mapping)
 * - Create Table Designer (Columns with Default/Unique/AutoInc/Comment + Foreign Keys)
 * - Create MongoDB Collection Drawer
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { PluginContext } from '@netcatty/plugin-sdk';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../Icon';
import { DraftStream, extractSqlDraft } from '../../domain';
import { dialectSupportsAutoIncrement } from '../../drivers/sqlDialect';
import type {
  CellValue,
  CreateColumnSpec,
  MongoDriver,
  RelationalDriver,
  SqlDialect,
} from '../../drivers/types';
import {
  autoMapImportColumns,
  bindSqlParameters,
  importCsv,
  importJson,
  importSqlScript,
  importXlsx,
  type ImportedTableData,
} from '../../sql/index';
import {
  CodeBlock,
  DrawerShell,
  EmptyBox,
  FormField,
  SectionHeader,
  Spacer,
  StatusBanner,
} from '../semanticKit';
import { engineToMonacoLanguage, engineToSqlDialect, schemaCacheKey } from '../sessionManager';
import { executeTableImport } from '../tableImport';
import type {
  ActiveSession,
  AiDrawerOptions,
  ConfirmSqlTarget,
  CreateTableTarget,
  ImportWizardTarget,
  InspectorTarget,
  QueryHistoryEntry,
  SavedSnippet,
  SqlParameterPromptTarget,
  SqlPreviewTarget,
} from '../types';

/* ============================================================================
 * 1. AI SQL Assistant Drawer
 * ============================================================================ */

export function AiAssistantDrawer({
  context,
  session,
  currentSql,
  options,
  t,
  onInsertSql,
  onClose,
}: {
  context: PluginContext;
  session: ActiveSession | undefined;
  currentSql: string;
  options?: AiDrawerOptions;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onInsertSql: (sql: string) => void;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<'generate' | 'explain' | 'optimize' | 'fix'>(
    options?.initialMode ?? 'generate',
  );
  const [prompt, setPrompt] = useState(options?.initialPrompt ?? '');
  const [output, setOutput] = useState('');
  const [modelName, setModelName] = useState('');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const streamRef = useRef<DraftStream | null>(null);

  useEffect(() => {
    if (options?.initialMode) setMode(options.initialMode);
    if (options?.initialPrompt !== undefined) setPrompt(options.initialPrompt);
  }, [options?.initialMode, options?.initialPrompt]);

  const schemaSummary = useMemo(() => {
    if (!session) return 'No active connection.';
    const cache = session.objectsBySchema[schemaCacheKey(session.activeDatabase, session.activeSchema)];
    if (!cache) return `Database: ${session.activeDatabase}`;
    const lines = cache.tables.slice(0, 30).map((tbl) => {
      const cols = cache.structures[tbl.name]?.columns
        .map((c) => `${c.name}:${c.dataType}${c.isPrimaryKey ? '[PK]' : ''}`)
        .join(', ');
      return cols ? `- ${tbl.name} (${cols})` : `- ${tbl.name}`;
    });
    return `Engine: ${session.connection.engine}\nDatabase: ${session.activeDatabase}\nSchema: ${session.activeSchema}\nTables:\n${lines.join('\n')}`;
  }, [session]);

  const handleRun = async () => {
    if (!context.ai) {
      setError('Host AI capability is unavailable.');
      return;
    }
    setRunning(true);
    setError(null);
    setOutput('');
    if (!streamRef.current) streamRef.current = new DraftStream(context.ai);

    const instructions: Record<typeof mode, string> = {
      generate: 'Generate a clean, accurate SQL query for the user request using the schema below. Return the SQL inside a ```sql code block.',
      explain: 'Explain what the SQL query below does step-by-step and note any performance considerations.',
      optimize: 'Optimize the SQL query below for performance and clarity. Return the improved query in a ```sql code block.',
      fix: 'Identify and fix syntax or schema errors in the SQL query below. Return the corrected query in a ```sql code block.',
    };

    const fullPrompt = [
      instructions[mode],
      '',
      'Schema Context:',
      schemaSummary,
      currentSql.trim() ? `\nCurrent Editor SQL:\n\`\`\`sql\n${currentSql.slice(0, 4000)}\n\`\`\`` : '',
      prompt.trim() ? `\nUser Request:\n${prompt.trim()}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    try {
      await streamRef.current.run(
        fullPrompt,
        (text) => setOutput(text),
        (model) => setModelName(model),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleStop = () => {
    void streamRef.current?.stop();
    setRunning(false);
  };

  const extractedSql = useMemo(() => {
    if (!output.trim()) return null;
    const fenced = /```(?:sql|pgsql|mysql)?\s*\n([\s\S]*?)```/i.exec(output);
    if (fenced?.[1]?.trim()) return fenced[1].trim();
    return extractSqlDraft(output, mode === 'explain' ? 'explain' : 'generate');
  }, [output, mode]);

  return (
    <DrawerShell
      title={t('AI SQL Assistant')}
      subtitle={
        modelName ||
        (session
          ? `${session.connection.name} · ${session.activeSchema || session.activeDatabase}`
          : 'Schema-aware SQL drafting')
      }
      icon="sparkles"
      width={480}
      onClose={onClose}
      closeLabel={t('Close')}
    >
      <S.Tabs
        variant="pill"
        value={mode}
        items={[
          { id: 'generate', label: t('Generate') },
          { id: 'explain', label: t('Explain') },
          { id: 'optimize', label: t('Optimize') },
          { id: 'fix', label: t('Fix Error') },
        ]}
        onChange={(id) => setMode(id as typeof mode)}
      />

      <S.Stack
        direction="col"
        gap={8}
        layout={{ p: 10, surface: 'subtle', border: 'all', radius: 'none' }}
      >
        <S.Textarea
          rows={4}
          placeholder={
            mode === 'generate'
              ? 'Describe the query you need, e.g. Top 10 customers by total order amount in the last 30 days...'
              : 'Additional instructions (optional), e.g. Focus on index usage or explain error message...'
          }
          value={prompt}
          onChange={(val) => setPrompt(val)}
        />
        <S.Stack direction="row" align="center" gap={6} wrap>
          {extractedSql && (
            <S.Button variant="secondary" size="sm" onClick={() => onInsertSql(extractedSql)}>
              <Icon name="arrow-right" size={13} />
              {t('Insert into Editor')}
            </S.Button>
          )}
          <Spacer />
          {running && (
            <S.Button variant="secondary" size="sm" onClick={handleStop}>
              {t('Stop')}
            </S.Button>
          )}
          <S.Button variant="primary" size="sm" icon="sparkles" disabled={running} loading={running} onClick={() => void handleRun()}>
            {running ? t('Generating...') : t('Run Assistant')}
          </S.Button>
        </S.Stack>
      </S.Stack>

      {error && <StatusBanner tone="danger" icon="alert-circle" message={error} />}

      {output && <CodeBlock code={output} maxHeight={380} />}
    </DrawerShell>
  );
}

/* ============================================================================
 * 2. Query History & Saved Snippets Drawer
 * ============================================================================ */

export function HistorySnippetsDrawer({
  initialTab,
  history,
  snippets,
  currentSql,
  currentDialect,
  t,
  onInsertSql,
  onOpenNewQuery,
  onSaveSnippet,
  onDeleteSnippet,
  onClearHistory,
  onClose,
}: {
  initialTab: 'history' | 'snippets';
  history: QueryHistoryEntry[];
  snippets: SavedSnippet[];
  currentSql: string;
  currentDialect: SqlDialect;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onInsertSql: (sql: string) => void;
  onOpenNewQuery: (sql: string) => void;
  onSaveSnippet: (title: string, sql: string, tags: string[]) => void;
  onDeleteSnippet: (id: string) => void;
  onClearHistory: () => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'history' | 'snippets'>(initialTab);
  const [search, setSearch] = useState('');
  const [snipTitle, setSnipTitle] = useState('');
  const [snipTags, setSnipTags] = useState('');
  const [snipSql, setSnipSql] = useState(currentSql);

  const q = search.trim().toLowerCase();
  const filteredHistory = useMemo(
    () =>
      history.filter(
        (h) => !q || h.sql.toLowerCase().includes(q) || h.connectionName.toLowerCase().includes(q),
      ),
    [history, q],
  );
  const filteredSnippets = useMemo(
    () =>
      snippets.filter(
        (s) =>
          !q ||
          s.title.toLowerCase().includes(q) ||
          s.sql.toLowerCase().includes(q) ||
          s.tags.some((tag) => tag.toLowerCase().includes(q)),
      ),
    [snippets, q],
  );

  const handleSaveNewSnippet = () => {
    if (!snipTitle.trim() || !snipSql.trim()) return;
    const tags = snipTags.split(',').map((s) => s.trim()).filter(Boolean);
    onSaveSnippet(snipTitle.trim(), snipSql.trim(), tags);
    setSnipTitle('');
    setSnipTags('');
  };

  return (
    <DrawerShell
      title={t('Query History & Snippets')}
      subtitle={`${history.length} executed · ${snippets.length} saved`}
      icon="book-open"
      width={480}
      onClose={onClose}
      closeLabel={t('Close')}
    >
      <S.Stack direction="row" align="center" gap={8}>
        <S.Tabs
          variant="pill"
          value={tab}
          items={[
            { id: 'history', label: t('History'), badge: history.length },
            { id: 'snippets', label: t('Snippets'), badge: snippets.length },
          ]}
          onChange={(id) => setTab(id as 'history' | 'snippets')}
        />
        <Spacer />
        {tab === 'history' && history.length > 0 && (
          <S.Button variant="ghost" size="xs" onClick={onClearHistory}>
            {t('Clear')}
          </S.Button>
        )}
      </S.Stack>

      <S.Input
        type="search"
        size="sm"
        placeholder="Search SQL..."
        value={search}
        onChange={(val) => setSearch(val)}
        layout={{ width: '100%' }}
      />

      {tab === 'snippets' && (
        <S.Stack
          direction="col"
          gap={8}
          layout={{ p: 10, surface: 'subtle', border: 'all', radius: 'none' }}
        >
          <S.Text variant="h3" size="sm" weight="semibold">
            {`Save New Snippet (${currentDialect})`}
          </S.Text>
          <S.Grid columns={2} gap={8}>
            <S.Input
              size="xs"
              placeholder="Snippet title"
              value={snipTitle}
              onChange={(val) => setSnipTitle(val)}
              onSubmit={handleSaveNewSnippet}
            />
            <S.Input
              size="xs"
              placeholder="tags, comma-separated"
              value={snipTags}
              onChange={(val) => setSnipTags(val)}
              onSubmit={handleSaveNewSnippet}
            />
          </S.Grid>
          <S.Textarea
            rows={3}
            placeholder="SELECT ..."
            value={snipSql}
            onChange={(val) => setSnipSql(val)}
          />
          <S.Stack direction="row" justify="end">
            <S.Button
              variant="primary"
              size="sm"
              disabled={!snipTitle.trim() || !snipSql.trim()}
              onClick={handleSaveNewSnippet}
            >
              Save Snippet
            </S.Button>
          </S.Stack>
        </S.Stack>
      )}

      <S.Stack direction="col" gap={8}>
        {tab === 'history' ? (
          filteredHistory.length === 0 ? (
            <EmptyBox icon="history" title={t('No results')} />
          ) : (
            filteredHistory.map((item) => (
              <S.Card key={item.id} padding={10}>
                <S.Stack direction="col" gap={8}>
                  <S.Stack direction="row" align="center" gap={6} wrap>
                    <S.Badge tone={item.success ? 'success' : 'danger'} variant="soft" size="xs">
                      {item.success ? 'OK' : 'ERR'}
                    </S.Badge>
                    <S.Text variant="caption" tone="muted" size="xs">
                      {item.connectionName}
                    </S.Text>
                    <S.Text variant="mono" tone="muted" size="xs">
                      {`${item.executionMs} ms · ${item.rowCount} rows`}
                    </S.Text>
                    <Spacer />
                    <S.Text variant="caption" tone="muted" size="xs">
                      {new Date(item.executedAt).toLocaleTimeString()}
                    </S.Text>
                  </S.Stack>
                  <CodeBlock code={item.sql.slice(0, 240)} maxHeight={120} />
                  <S.Stack direction="row" align="center" gap={6}>
                    <S.Button variant="secondary" size="xs" onClick={() => onInsertSql(item.sql)}>
                      {t('Insert into Editor')}
                    </S.Button>
                    <S.Button variant="ghost" size="xs" onClick={() => onOpenNewQuery(item.sql)}>
                      {t('New Query')}
                    </S.Button>
                  </S.Stack>
                </S.Stack>
              </S.Card>
            ))
          )
        ) : filteredSnippets.length === 0 ? (
          <EmptyBox icon="book-open" title="No saved snippets yet." />
        ) : (
          filteredSnippets.map((snip) => (
            <S.Card key={snip.id} padding={10}>
              <S.Stack direction="col" gap={8}>
                <S.Stack direction="row" align="center" gap={6} wrap>
                  <S.Text variant="body" size="sm" weight="semibold">
                    {snip.title}
                  </S.Text>
                  {snip.tags.map((tag) => (
                    <S.Badge key={tag} tone="muted" variant="soft" size="xs">
                      {tag}
                    </S.Badge>
                  ))}
                  <Spacer />
                  <S.Button variant="destructive" size="xs" onClick={() => onDeleteSnippet(snip.id)}>
                    {t('Delete')}
                  </S.Button>
                </S.Stack>
                <CodeBlock code={snip.sql.slice(0, 260)} maxHeight={120} />
                <S.Stack direction="row" align="center" gap={6}>
                  <S.Button variant="secondary" size="xs" onClick={() => onInsertSql(snip.sql)}>
                    {t('Insert into Editor')}
                  </S.Button>
                  <S.Button variant="ghost" size="xs" onClick={() => onOpenNewQuery(snip.sql)}>
                    {t('New Query')}
                  </S.Button>
                </S.Stack>
              </S.Stack>
            </S.Card>
          ))
        )}
      </S.Stack>
    </DrawerShell>
  );
}

/* ============================================================================
 * 3. Cell & Row Inspector Drawer
 * ============================================================================ */

export function CellInspectorDrawer({
  target,
  t,
  onSaveCell,
  onCopy,
  onClose,
}: {
  target: InspectorTarget;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onSaveCell?: (rowIndex: number, colName: string, value: string, isNull: boolean) => void;
  onCopy: (text: string, label: string) => void;
  onClose: () => void;
}) {
  const [viewMode, setViewMode] = useState<'cell' | 'hex' | 'row'>('cell');
  const initialCellText = useMemo(() => {
    if (target.value === null || target.value === undefined) return '';
    if (target.value instanceof Uint8Array) {
      return '0x' + Array.from(target.value, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    if (typeof target.value === 'object') return JSON.stringify(target.value, null, 2);
    const s = String(target.value);
    if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
      try {
        return JSON.stringify(JSON.parse(s), null, 2);
      } catch {
        return s;
      }
    }
    return s;
  }, [target.value]);

  const [draft, setDraft] = useState(initialCellText);
  const [isNull, setIsNull] = useState(target.value === null || target.value === undefined);
  const rowJson = useMemo(() => JSON.stringify(target.rowObject, null, 2), [target.rowObject]);
  const isJson =
    typeof target.value === 'object' ||
    (draft.trim().startsWith('{') && draft.trim().endsWith('}')) ||
    (draft.trim().startsWith('[') && draft.trim().endsWith(']'));

  const hexDump = useMemo(() => {
    const bytes =
      target.value instanceof Uint8Array
        ? target.value
        : new TextEncoder().encode(isNull ? '' : draft);
    if (bytes.length === 0) return '(empty — 0 bytes)';
    const lines: string[] = [];
    const maxBytes = Math.min(bytes.length, 4096);
    for (let off = 0; off < maxBytes; off += 16) {
      const slice = bytes.subarray(off, Math.min(off + 16, maxBytes));
      const hex = Array.from(slice, (b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47, ' ');
      const ascii = Array.from(slice, (b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.')).join('');
      lines.push(`${off.toString(16).padStart(8, '0')}  ${hex}  |${ascii}|`);
    }
    if (bytes.length > maxBytes) lines.push(`... (${bytes.length - maxBytes} more bytes)`);
    return lines.join('\n');
  }, [target.value, draft, isNull]);

  return (
    <DrawerShell
      title={t('Cell & Row Inspector')}
      subtitle={`Row #${target.rowIndex + 1} · ${target.colName}`}
      icon="eye"
      width={500}
      onClose={onClose}
      closeLabel={t('Close')}
      footer={
        viewMode === 'cell' && target.editable && onSaveCell ? (
          <S.Stack direction="row" align="center" gap={8} layout={{ width: '100%' }}>
            <S.Checkbox
              checked={isNull}
              label="NULL"
              onChange={(checked) => setIsNull(checked)}
            />
            <Spacer />
            <S.Button variant="secondary" size="sm" onClick={onClose}>
              {t('Cancel')}
            </S.Button>
            <S.Button
              variant="primary"
              size="sm"
              onClick={() => {
                onSaveCell(target.rowIndex, target.colName, draft, isNull);
                onClose();
              }}
            >
              Apply to Cell
            </S.Button>
          </S.Stack>
        ) : undefined
      }
    >
      <S.Stack direction="row" align="center" gap={8}>
        <S.Tabs
          variant="pill"
          value={viewMode}
          items={[
            { id: 'cell', label: 'Cell Value' },
            { id: 'hex', label: 'Hex / Binary' },
            { id: 'row', label: 'Full Row JSON' },
          ]}
          onChange={(id) => setViewMode(id as 'cell' | 'hex' | 'row')}
        />
        <Spacer />
        <S.Button
          variant="ghost"
          size="xs"
          onClick={() =>
            onCopy(
              viewMode === 'cell' ? (isNull ? 'NULL' : draft) : viewMode === 'hex' ? hexDump : rowJson,
              target.colName,
            )
          }
        >
          {t('Copy')}
        </S.Button>
      </S.Stack>

      <S.Box border="all" radius="none" overflow="hidden" layout={{ flex: 1, minHeight: 360 }}>
        {viewMode === 'cell' ? (
          <S.CodeEditor
            value={isNull ? '' : draft}
            language={isJson ? 'json' : 'plaintext'}
            readOnly={!target.editable}
            wordWrap="on"
            placeholder={isNull ? 'NULL' : undefined}
            height={380}
            onChange={({ value }) => {
              setIsNull(false);
              setDraft(value);
            }}
          />
        ) : viewMode === 'hex' ? (
          <S.CodeEditor value={hexDump} language="plaintext" readOnly wordWrap="off" height={380} />
        ) : (
          <S.CodeEditor value={rowJson} language="json" readOnly wordWrap="on" height={380} />
        )}
      </S.Box>
    </DrawerShell>
  );
}

/* ============================================================================
 * 4. SQL Preview / Diff Drawer
 * ============================================================================ */

export function SqlPreviewDrawer({
  target,
  t,
  onCopy,
  onClose,
}: {
  target: SqlPreviewTarget;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onCopy: (text: string, label: string) => void;
  onClose: () => void;
}) {
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lang = target.dialect === 'postgres' ? 'pgsql' : target.dialect === 'mysql' ? 'mysql' : 'sql';

  return (
    <DrawerShell
      title={target.title}
      subtitle={target.subtitle}
      icon="file-code"
      width={500}
      onClose={onClose}
      closeLabel={t('Close')}
      footer={
        <S.Stack direction="row" align="center" gap={8} layout={{ width: '100%' }}>
          <S.Button variant="secondary" size="sm" onClick={() => onCopy(target.sql, target.title)}>
            {`${t('Copy')} SQL`}
          </S.Button>
          <Spacer />
          <S.Button variant="ghost" size="sm" onClick={onClose}>
            {t('Close')}
          </S.Button>
          {target.onConfirm && (
            <S.Button
              variant={target.danger ? 'destructive' : 'primary'}
              size="sm"
              disabled={applying}
              onClick={async () => {
                setApplying(true);
                setError(null);
                try {
                  await target.onConfirm!();
                  onClose();
                } catch (err) {
                  setError(err instanceof Error ? err.message : String(err));
                } finally {
                  setApplying(false);
                }
              }}
            >
              <Icon name={applying ? 'loader' : 'check'} size={13} />
              {target.confirmLabel || t('Commit')}
            </S.Button>
          )}
        </S.Stack>
      }
    >
      {error && <StatusBanner tone="danger" icon="alert-circle" message={error} />}
      <S.Box border="all" radius="none" overflow="hidden" layout={{ flex: 1, minHeight: 380 }}>
        <S.CodeEditor value={target.sql} language={lang} readOnly wordWrap="on" height={400} />
      </S.Box>
    </DrawerShell>
  );
}

/* ============================================================================
 * 5. Destructive SQL Confirmation Drawer (P0-2)
 * ============================================================================ */

export function ConfirmSqlDrawer({
  target,
  t,
  onClose,
}: {
  target: ConfirmSqlTarget;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onClose: () => void;
}) {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lang = target.dialect === 'postgres' ? 'pgsql' : target.dialect === 'mysql' ? 'mysql' : 'sql';

  return (
    <DrawerShell
      title={t('Destructive SQL Warning')}
      subtitle={target.title}
      icon="alert-circle"
      width={500}
      onClose={onClose}
      closeLabel={t('Close')}
      footer={
        <S.Stack direction="row" align="center" gap={8} layout={{ width: '100%' }}>
          <Spacer />
          <S.Button variant="secondary" size="sm" onClick={onClose}>
            {t('Cancel')}
          </S.Button>
          <S.Button
            variant="destructive"
            size="sm"
            disabled={running}
            onClick={async () => {
              setRunning(true);
              setError(null);
              try {
                await target.onConfirm();
                onClose();
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              } finally {
                setRunning(false);
              }
            }}
          >
            <Icon name={running ? 'loader' : 'play'} size={13} />
            {t('Execute Anyway')}
          </S.Button>
        </S.Stack>
      }
    >
      <StatusBanner
        tone="danger"
        icon="alert-circle"
        title={t('This statement may modify or delete large amounts of data.')}
        message={
          <S.Stack direction="col" gap={3}>
            {target.assessment.destructiveReasons.map((reason, idx) => (
              <S.Text key={idx} variant="caption" tone="danger" size="xs">
                {`• ${reason}`}
              </S.Text>
            ))}
          </S.Stack>
        }
      />

      {error && <StatusBanner tone="danger" icon="alert-circle" message={error} />}

      <S.Box border="all" radius="none" overflow="hidden" layout={{ flex: 1, minHeight: 320 }}>
        <S.CodeEditor value={target.sql} language={lang} readOnly wordWrap="on" height={340} />
      </S.Box>
    </DrawerShell>
  );
}

/* ============================================================================
 * 6. SQL Parameter Binding Drawer (P0-6)
 * ============================================================================ */

function parseParamValue(raw: string, isNull: boolean): CellValue {
  if (isNull) return null;
  const trimmed = raw.trim();
  if (/^(?:true|false)$/i.test(trimmed)) return trimmed.toLowerCase() === 'true';
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n))) return n;
  }
  return raw;
}

export function SqlParameterDrawer({
  target,
  t,
  onClose,
}: {
  target: SqlParameterPromptTarget;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onClose: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const p of target.parameters) {
      init[p.name] = target.initialValues[p.name] ?? '';
    }
    return init;
  });
  const [nullFlags, setNullFlags] = useState<Record<string, boolean>>({});
  const [running, setRunning] = useState(false);

  const boundSql = useMemo(() => {
    const typed: Record<string, CellValue> = {};
    for (const p of target.parameters) {
      typed[p.name] = parseParamValue(values[p.name] ?? '', Boolean(nullFlags[p.name]));
    }
    return bindSqlParameters(target.sql, typed, target.dialect);
  }, [target.sql, target.parameters, target.dialect, values, nullFlags]);

  const lang = target.dialect === 'postgres' ? 'pgsql' : target.dialect === 'mysql' ? 'mysql' : 'sql';

  return (
    <DrawerShell
      title={t('Bind SQL Parameters')}
      subtitle={`${target.parameters.length} parameter(s) detected`}
      icon="file-code"
      width={500}
      onClose={onClose}
      closeLabel={t('Close')}
      footer={
        <S.Stack direction="row" align="center" gap={8} layout={{ width: '100%' }}>
          <Spacer />
          <S.Button variant="ghost" size="sm" onClick={onClose}>
            {t('Cancel')}
          </S.Button>
          <S.Button
            variant="primary"
            size="sm"
            disabled={running}
            loading={running}
            onClick={async () => {
              setRunning(true);
              try {
                await target.onExecute(boundSql, values);
                onClose();
              } finally {
                setRunning(false);
              }
            }}
          >
            {`▶ ${t('Run with Parameters')}`}
          </S.Button>
        </S.Stack>
      }
    >
      <S.Stack
        direction="col"
        gap={8}
        layout={{ p: 10, surface: 'subtle', border: 'all', radius: 'none' }}
      >
        {target.parameters.map((param) => (
          <S.Stack key={param.name} direction="row" align="center" gap={8}>
            <S.Badge tone="primary" variant="soft" size="xs">
              {param.raw}
            </S.Badge>
            <S.Input
              size="xs"
              disabled={Boolean(nullFlags[param.name])}
              placeholder={nullFlags[param.name] ? 'NULL' : `Value for ${param.name}`}
              value={values[param.name] ?? ''}
              onChange={(val) => setValues((prev) => ({ ...prev, [param.name]: val }))}
              layout={{ flex: 1, minWidth: 0 }}
            />
            <S.Checkbox
              checked={Boolean(nullFlags[param.name])}
              label="NULL"
              onChange={(checked) => setNullFlags((prev) => ({ ...prev, [param.name]: checked }))}
            />
          </S.Stack>
        ))}
      </S.Stack>

      <S.Box border="all" radius="none" overflow="hidden">
        <S.CodeEditor value={boundSql} language={lang} readOnly height={160} wordWrap="on" />
      </S.Box>
    </DrawerShell>
  );
}

/* ============================================================================
 * 7. Import Wizard Drawer (CSV / JSON / SQL / XLSX)
 * ============================================================================ */

export function ImportWizardDrawer({
  context,
  target,
  session,
  t,
  onImported,
  onClose,
}: {
  context: PluginContext;
  target: ImportWizardTarget;
  session: ActiveSession;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onImported: () => void;
  onClose: () => void;
}) {
  const [fileName, setFileName] = useState('');
  const [parsedTable, setParsedTable] = useState<ImportedTableData | null>(null);
  const [sqlStatements, setSqlStatements] = useState<string[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [colMapping, setColMapping] = useState<Record<string, string | null>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dialect = engineToSqlDialect(session.connection.engine);
  const targetCols = useMemo(
    () => (target.structure?.columns ?? []).map((c) => c.name),
    [target.structure],
  );

  const handlePickFile = async () => {
    setPicking(true);
    setError(null);
    try {
      const res = await context.ui.openFile({
        title: t('Import Data'),
        filters: [{ name: 'Data Files', extensions: ['csv', 'json', 'ndjson', 'sql', 'xlsx'] }],
        readAs: 'bytes',
      });
      if (res.cancelled) return;
      setParsedTable(null);
      setSqlStatements(null);
      setColMapping({});
      const bytes = res.data instanceof Uint8Array ? res.data : new Uint8Array(0);
      setFileName(res.name);
      const lower = res.name.toLowerCase();
      if (lower.endsWith('.xlsx')) {
        const parsed = await importXlsx(bytes, dialect);
        setParsedTable(parsed);
        setSqlStatements(null);
        setColMapping(autoMapImportColumns(parsed.columns, targetCols));
      } else {
        const text = new TextDecoder('utf-8').decode(bytes);
        if (lower.endsWith('.sql')) {
          const parsed = importSqlScript(text, dialect);
          setSqlStatements(parsed.statements);
          setParsedTable(null);
        } else if (lower.endsWith('.json') || lower.endsWith('.ndjson')) {
          const parsed = importJson(text, dialect);
          setParsedTable(parsed);
          setSqlStatements(null);
          setColMapping(autoMapImportColumns(parsed.columns, targetCols));
        } else {
          const parsed = importCsv(text, { dialect });
          setParsedTable(parsed);
          setSqlStatements(null);
          setColMapping(autoMapImportColumns(parsed.columns, targetCols));
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  };

  const handleExecuteImport = async () => {
    const driver = session.driver as RelationalDriver;
    setBusy(true);
    setError(null);
    try {
      if (session.connection.readOnly) throw new Error(t('Read-only connection: write operation blocked'));
      await executeTableImport(driver, target, parsedTable, colMapping, sqlStatements);
      onImported();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const targetColOptions = [
    { value: '', label: '(Skip column)' },
    ...targetCols.map((tc) => ({ value: tc, label: tc })),
  ];

  return (
    <DrawerShell
      title={t('Import Data')}
      subtitle={`Target: ${target.table}`}
      icon="folder"
      width={500}
      onClose={onClose}
      closeLabel={t('Close')}
      footer={
        <S.Stack direction="row" align="center" gap={8} layout={{ width: '100%' }}>
          <Spacer />
          <S.Button variant="ghost" size="sm" onClick={onClose}>
            {t('Cancel')}
          </S.Button>
          <S.Button
            variant="primary"
            size="sm"
            disabled={busy || picking || Boolean(session.connection.readOnly) || (!parsedTable && !sqlStatements)}
            loading={busy}
            onClick={() => void handleExecuteImport()}
          >
            {busy ? 'Importing...' : `Import ${parsedTable ? `${parsedTable.rows.length} Rows` : 'SQL'}`}
          </S.Button>
        </S.Stack>
      }
    >
      <S.Stack
        direction="row"
        align="center"
        gap={8}
        layout={{ px: 10, py: 8, surface: 'subtle', border: 'all', radius: 'none' }}
      >
        <S.Text variant="mono" size="xs" tone={fileName ? 'default' : 'muted'} truncate layout={{ flex: 1 }}>
          {fileName || 'Choose CSV, JSON, SQL, or XLSX file'}
        </S.Text>
        <S.Button variant="secondary" size="sm" disabled={busy || picking} onClick={() => void handlePickFile()}>
          <Icon name="folder" size={13} />
          Choose File...
        </S.Button>
      </S.Stack>

      {error && <StatusBanner tone="danger" icon="alert-circle" message={error} />}

      {sqlStatements && (
        <S.Stack
          direction="col"
          gap={8}
          layout={{ p: 10, surface: 'subtle', border: 'all', radius: 'none' }}
        >
          <S.Text variant="h3" size="sm" weight="semibold">
            {`${sqlStatements.length} SQL statements ready to execute`}
          </S.Text>
          <CodeBlock code={sqlStatements.slice(0, 5).join('\n')} maxHeight={180} />
        </S.Stack>
      )}

      {parsedTable && (
        <S.Stack
          direction="col"
          gap={8}
          layout={{ p: 10, surface: 'subtle', border: 'all', radius: 'none' }}
        >
          <S.Text variant="h3" size="sm" weight="semibold">
            {`Column Mapping (${parsedTable.rows.length} rows parsed)`}
          </S.Text>
          <S.Stack direction="col" gap={6}>
            {parsedTable.columns.map((srcCol) => (
              <S.Stack key={srcCol} direction="row" align="center" gap={8}>
                <S.Text variant="mono" size="xs" truncate layout={{ flex: 1 }}>
                  {srcCol}
                </S.Text>
                <S.Text variant="caption" tone="muted" size="xs">
                  →
                </S.Text>
                <S.Select
                  size="xs"
                  value={colMapping[srcCol] ?? ''}
                  options={targetColOptions}
                  onChange={(val) =>
                    setColMapping((prev) => ({
                      ...prev,
                      [srcCol]: val || null,
                    }))
                  }
                  layout={{ flex: 1 }}
                />
              </S.Stack>
            ))}
          </S.Stack>
        </S.Stack>
      )}
    </DrawerShell>
  );
}

/* ============================================================================
 * 8. Create Table Drawer (with Default, Unique, AutoInc, Comment, FKs)
 * ============================================================================ */

interface DraftFk {
  name: string;
  columns: string;
  referencedTable: string;
  referencedColumns: string;
  onDelete: string;
}

export function CreateTableDrawer({
  target,
  session,
  t,
  onCreated,
  onClose,
}: {
  target: CreateTableTarget;
  session: ActiveSession;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onCreated: (tableName: string) => void;
  onClose: () => void;
}) {
  const driver = session.driver as RelationalDriver;
  const dialect =
    (driver as RelationalDriver & { dialect?: SqlDialect }).dialect ??
    engineToSqlDialect(session.connection.engine);
  const supportsAutoIncrement = dialectSupportsAutoIncrement(dialect);
  const [tableName, setTableName] = useState('new_table');
  const [columns, setColumns] = useState<CreateColumnSpec[]>([
    {
      name: 'id',
      dataType: session.family === 'sqlite' ? 'INTEGER' : 'BIGINT',
      isPrimaryKey: true,
      isAutoIncrement: supportsAutoIncrement,
      nullable: false,
    },
    { name: 'name', dataType: session.family === 'sqlite' ? 'TEXT' : 'VARCHAR(255)', nullable: false },
  ]);
  const [foreignKeys, setForeignKeys] = useState<DraftFk[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const preview = useMemo(() => {
    if (!tableName.trim() || columns.length === 0) return { ddl: '', error: null };
    try {
      const validFks = foreignKeys
        .filter((f) => f.columns.trim() && f.referencedTable.trim() && f.referencedColumns.trim())
        .map((f) => ({
          name: f.name.trim() || undefined,
          columns: f.columns.split(',').map((s) => s.trim()).filter(Boolean),
          referencedTable: f.referencedTable.trim(),
          referencedColumns: f.referencedColumns.split(',').map((s) => s.trim()).filter(Boolean),
          onDelete: f.onDelete || undefined,
        }));
      const ddl = driver.generateCreateTableDdl(target.database, target.schema, {
        name: tableName.trim(),
        columns,
        foreignKeys: validFks.length > 0 ? validFks : undefined,
        ifNotExists: true,
      });
      return { ddl, error: null };
    } catch (err) {
      return { ddl: '', error: err instanceof Error ? err.message : String(err) };
    }
  }, [driver, target, tableName, columns, foreignKeys]);

  const previewDdl = preview.ddl;

  const handleCreate = async () => {
    if (!previewDdl) return;
    setBusy(true);
    setError(null);
    try {
      await driver.query(previewDdl);
      onCreated(tableName.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DrawerShell
      title={t('Create Table')}
      subtitle={`${target.database} / ${target.schema}`}
      icon="table"
      width={560}
      onClose={onClose}
      closeLabel={t('Close')}
      footer={
        <S.Stack direction="row" align="center" gap={8} layout={{ width: '100%' }}>
          <Spacer />
          <S.Button variant="ghost" size="sm" onClick={onClose}>
            {t('Cancel')}
          </S.Button>
          <S.Button
            variant="primary"
            size="sm"
            disabled={busy || !previewDdl}
            loading={busy}
            onClick={() => void handleCreate()}
          >
            {t('Create Table')}
          </S.Button>
        </S.Stack>
      }
    >
      <FormField label={t('Table Name')} required>
        <S.Input
          size="sm"
          value={tableName}
          onChange={(val) => setTableName(val)}
        />
      </FormField>

      {/* Columns Section */}
      <S.Stack
        direction="col"
        gap={8}
        layout={{ p: 10, surface: 'subtle', border: 'all', radius: 'none' }}
      >
        <SectionHeader
          title={t('Columns')}
          count={columns.length}
          actions={
            <S.Button
              variant="secondary"
              size="xs"
              onClick={() =>
                setColumns((prev) => [
                  ...prev,
                  { name: `col_${prev.length + 1}`, dataType: 'TEXT', nullable: true },
                ])
              }
            >
              <Icon name="plus" size={12} />
              {t('Add Column')}
            </S.Button>
          }
        />

        {columns.map((col, idx) => (
          <S.Stack
            key={idx}
            direction="col"
            gap={6}
            layout={{ p: 8, surface: 'card', border: 'all', radius: 'none' }}
          >
            <S.Stack direction="row" align="center" gap={6}>
              <S.Input
                size="xs"
                placeholder="name"
                value={col.name}
                onChange={(val) =>
                  setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, name: val } : c)))
                }
                layout={{ flex: 1.2, minWidth: 80 }}
              />
              <S.Input
                size="xs"
                placeholder="type"
                value={col.dataType}
                onChange={(val) =>
                  setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, dataType: val } : c)))
                }
                layout={{ flex: 1.2, minWidth: 80 }}
              />
              <S.Input
                size="xs"
                placeholder={t('Default')}
                value={col.defaultValue ?? ''}
                onChange={(val) =>
                  setColumns((prev) =>
                    prev.map((c, i) => (i === idx ? { ...c, defaultValue: val || null } : c)),
                  )
                }
                layout={{ flex: 1, minWidth: 70 }}
              />
              <S.Button
                variant="ghost"
                size="xs"
                title="Remove column"
                disabled={columns.length <= 1}
                onClick={() => setColumns((prev) => prev.filter((_, i) => i !== idx))}
              >
                <Icon name="x" size={13} />
              </S.Button>
            </S.Stack>
            <S.Stack direction="row" align="center" gap={10} wrap>
              <S.Checkbox
                checked={Boolean(col.isPrimaryKey)}
                label="PK"
                onChange={(checked) =>
                  setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, isPrimaryKey: checked } : c)))
                }
              />
              <S.Checkbox
                checked={col.nullable !== false}
                label="Null"
                onChange={(checked) =>
                  setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, nullable: checked } : c)))
                }
              />
              <S.Checkbox
                checked={Boolean(col.unique)}
                label={t('Unique')}
                onChange={(checked) =>
                  setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, unique: checked } : c)))
                }
              />
              <S.Checkbox
                checked={Boolean(col.isAutoIncrement)}
                disabled={!supportsAutoIncrement}
                label={t('Auto Inc')}
                onChange={(checked) =>
                  setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, isAutoIncrement: checked } : c)))
                }
              />
              <S.Input
                size="xs"
                placeholder={t('Comment')}
                value={col.comment ?? ''}
                onChange={(val) =>
                  setColumns((prev) =>
                    prev.map((c, i) => (i === idx ? { ...c, comment: val || undefined } : c)),
                  )
                }
                layout={{ flex: 1, minWidth: 100 }}
              />
            </S.Stack>
          </S.Stack>
        ))}
      </S.Stack>

      {/* Foreign Keys Section */}
      <S.Stack
        direction="col"
        gap={8}
        layout={{ p: 10, surface: 'subtle', border: 'all', radius: 'none' }}
      >
        <SectionHeader
          title={t('Foreign Keys')}
          count={foreignKeys.length}
          actions={
            <S.Button
              variant="secondary"
              size="xs"
              onClick={() =>
                setForeignKeys((prev) => [
                  ...prev,
                  { name: '', columns: '', referencedTable: '', referencedColumns: 'id', onDelete: 'NO ACTION' },
                ])
              }
            >
              <Icon name="plus" size={12} />
              {t('Add Foreign Key')}
            </S.Button>
          }
        />
        {foreignKeys.map((fk, idx) => (
          <S.Stack key={idx} direction="row" align="center" gap={6}>
            <S.Input
              size="xs"
              placeholder="col (e.g. user_id)"
              value={fk.columns}
              onChange={(val) =>
                setForeignKeys((prev) => prev.map((f, i) => (i === idx ? { ...f, columns: val } : f)))
              }
              layout={{ flex: 1.2, minWidth: 80 }}
            />
            <S.Input
              size="xs"
              placeholder="ref_table"
              value={fk.referencedTable}
              onChange={(val) =>
                setForeignKeys((prev) => prev.map((f, i) => (i === idx ? { ...f, referencedTable: val } : f)))
              }
              layout={{ flex: 1, minWidth: 80 }}
            />
            <S.Input
              size="xs"
              placeholder="ref_col"
              value={fk.referencedColumns}
              onChange={(val) =>
                setForeignKeys((prev) => prev.map((f, i) => (i === idx ? { ...f, referencedColumns: val } : f)))
              }
              layout={{ flex: 0.8, minWidth: 64 }}
            />
            <S.Button
              variant="ghost"
              size="xs"
              onClick={() => setForeignKeys((prev) => prev.filter((_, i) => i !== idx))}
            >
              <Icon name="x" size={13} />
            </S.Button>
          </S.Stack>
        ))}
      </S.Stack>

      <S.Box border="all" radius="none" overflow="hidden">
        <S.CodeEditor
          value={previewDdl}
          language={engineToMonacoLanguage(session.connection.engine)}
          readOnly
          height={160}
        />
      </S.Box>

      {(error || preview.error) && (
        <StatusBanner tone="danger" icon="alert-circle" message={error || preview.error} />
      )}
    </DrawerShell>
  );
}

/* ============================================================================
 * 9. Create MongoDB Collection Drawer
 * ============================================================================ */

export function CreateCollectionDrawer({
  database,
  driver,
  t,
  onCreated,
  onClose,
}: {
  database: string;
  driver: MongoDriver;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onCreated: (name: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      await driver.createCollection(database, trimmed);
      onCreated(trimmed);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DrawerShell
      title={t('Create Collection')}
      subtitle={database}
      icon="folder"
      width={420}
      onClose={onClose}
      closeLabel={t('Close')}
      footer={
        <S.Stack direction="row" align="center" gap={8} layout={{ width: '100%' }}>
          <Spacer />
          <S.Button variant="ghost" size="sm" onClick={onClose}>
            {t('Cancel')}
          </S.Button>
          <S.Button
            variant="primary"
            size="sm"
            disabled={busy || !name.trim()}
            loading={busy}
            onClick={() => void handleSubmit()}
          >
            {t('Create')}
          </S.Button>
        </S.Stack>
      }
    >
      <FormField label={t('Collection Name')} required>
        <S.Input
          size="sm"
          placeholder="users"
          value={name}
          onChange={(val) => setName(val)}
          onSubmit={() => void handleSubmit()}
        />
      </FormField>

      {error && <StatusBanner tone="danger" icon="alert-circle" message={error} />}
    </DrawerShell>
  );
}
