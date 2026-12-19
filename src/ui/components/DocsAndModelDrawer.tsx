/**
 * Data Dictionary Exporter (Markdown / HTML / DBML) & Model Code Generator (7 Languages) Drawer.
 * Lazy-loaded via React.lazy. Pure Semantic v2 primitives.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '../../Icon';
import type { RelationalDriver, TableStructure } from '../../drivers/types';
import {
  MODEL_CODE_FORMATS,
  exportDataDictionaryDbml,
  exportDataDictionaryHtml,
  exportDataDictionaryMarkdown,
  generateModelCode,
  type ModelCodeFormat,
} from '../../sql/dataDictionary';
import { DrawerShell, FormField, Spacer, StatusBanner } from '../semanticKit';
import { isRelationalDriver, schemaCacheKey } from '../sessionManager';
import type { ActiveSession } from '../types';

export interface DocsAndModelDrawerProps {
  session: ActiveSession;
  initialTab?: 'dictionary' | 'model';
  initialTable?: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onSaveExportFile?: (opts: {
    title: string;
    defaultName: string;
    extension: string;
    filterName: string;
    data: string;
    encoding?: 'utf8' | 'base64';
  }) => Promise<void>;
  onNotify?: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
  onClose: () => void;
}

export function DocsAndModelDrawer({
  session,
  initialTab = 'dictionary',
  initialTable,
  t,
  onSaveExportFile,
  onNotify,
  onClose,
}: DocsAndModelDrawerProps) {
  const db = session.activeDatabase;
  const schema = session.activeSchema || session.schemas[0]?.name || 'main';
  const cache = session.objectsBySchema[schemaCacheKey(db, schema)];

  const [activeTab, setActiveTab] = useState<'dictionary' | 'model'>(initialTab);
  const [dictFormat, setDictFormat] = useState<'markdown' | 'html' | 'dbml'>('markdown');
  const [modelFormat, setModelFormat] = useState<ModelCodeFormat>('typescript');
  const [selectedTable, setSelectedTable] = useState(initialTable || '');
  const [includeComments, setIncludeComments] = useState(true);
  const [camelCaseFields, setCamelCaseFields] = useState(false);

  const [structures, setStructures] = useState<TableStructure[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadSchemaStructures = useCallback(async () => {
    if (!isRelationalDriver(session.driver)) return;
    setLoading(true);
    setError(null);
    const drv = session.driver as RelationalDriver;
    try {
      const tableList = cache?.tables.length ? cache.tables : await drv.listTables(db, schema);
      const cachedMap = cache?.structures ?? {};
      const loaded: TableStructure[] = [];
      for (const tb of tableList.slice(0, 60)) {
        const existing = cachedMap[tb.name];
        if (existing) {
          loaded.push(existing);
        } else {
          try {
            const st = await drv.getTableStructure(db, schema, tb.name);
            loaded.push(st);
          } catch {
            // Skip unreadable table
          }
        }
      }
      setStructures(loaded);
      setSelectedTable((cur) => {
        if (cur && loaded.some((s) => s.table === cur)) return cur;
        if (initialTable && loaded.some((s) => s.table === initialTable)) return initialTable;
        return loaded[0]?.table ?? '';
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [cache, db, initialTable, schema, session.driver]);

  useEffect(() => {
    void loadSchemaStructures();
  }, [loadSchemaStructures]);

  const dictionaryOutput = useMemo(() => {
    if (structures.length === 0) return '';
    const input = {
      projectName: session.connection.name || db || 'database',
      engine: session.connection.engine,
      database: db || 'main',
      schema,
      tables: structures,
      views: cache?.views ?? [],
      routines: cache?.routines ?? [],
    };
    if (dictFormat === 'html') return exportDataDictionaryHtml(input);
    if (dictFormat === 'dbml') return exportDataDictionaryDbml(input);
    return exportDataDictionaryMarkdown(input);
  }, [cache?.routines, cache?.views, db, dictFormat, schema, session.connection.engine, session.connection.name, structures]);

  const selectedStruct = useMemo(
    () => structures.find((s) => s.table === selectedTable) ?? structures[0] ?? null,
    [selectedTable, structures],
  );

  const generatedModel = useMemo(() => {
    if (!selectedStruct) return null;
    return generateModelCode(selectedStruct, modelFormat, {
      includeComments,
      camelCaseFields,
    });
  }, [camelCaseFields, includeComments, modelFormat, selectedStruct]);

  const activeCode = activeTab === 'dictionary' ? dictionaryOutput : generatedModel?.code ?? '';

  const handleCopy = async () => {
    if (!activeCode) return;
    try {
      await navigator.clipboard.writeText(activeCode);
      onNotify?.('success', t('Copied to clipboard.'));
    } catch {
      onNotify?.('warning', t('Clipboard write unavailable in this context.'));
    }
  };

  const handleDownload = async () => {
    if (!activeCode || !onSaveExportFile) return;
    if (activeTab === 'dictionary') {
      const ext = dictFormat === 'markdown' ? 'md' : dictFormat;
      const slug = (db || schema || 'schema').replace(/[^a-zA-Z0-9_-]+/g, '_');
      await onSaveExportFile({
        title: t('Export Data Dictionary'),
        defaultName: `${slug}_dictionary.${ext}`,
        extension: ext,
        filterName: `${dictFormat.toUpperCase()} File`,
        data: activeCode,
        encoding: 'utf8',
      });
    } else if (generatedModel) {
      await onSaveExportFile({
        title: t('Save Model Code'),
        defaultName: generatedModel.fileName,
        extension: generatedModel.extension,
        filterName: `${generatedModel.extension.toUpperCase()} File`,
        data: activeCode,
        encoding: 'utf8',
      });
    }
  };

  return (
    <DrawerShell
      title={t('Data Dictionary & Model Generator')}
      subtitle={`${db}${schema ? `.${schema}` : ''} · ${structures.length} tables`}
      icon="book-open"
      width={580}
      onClose={onClose}
      closeLabel={t('Close')}
      footer={
        <S.Stack direction="row" align="center" gap={8} layout={{ width: '100%' }}>
          <S.Button variant="secondary" size="sm" disabled={!activeCode} onClick={() => void handleCopy()}>
            <Icon name="file-code" size={13} />
            {t('Copy')}
          </S.Button>
          <Spacer />
          {onSaveExportFile && (
            <S.Button variant="primary" size="sm" disabled={!activeCode} onClick={() => void handleDownload()}>
              {activeTab === 'dictionary'
                ? `${t('Export')} .${dictFormat === 'markdown' ? 'md' : dictFormat}`
                : `${t('Save')} ${generatedModel?.fileName || ''}`}
            </S.Button>
          )}
        </S.Stack>
      }
    >
      {/* Mode Switcher */}
      <S.Stack direction="row" align="center" gap={8}>
        <S.Tabs
          variant="pill"
          value={activeTab}
          items={[
            { id: 'dictionary', label: t('Data Dictionary') },
            { id: 'model', label: t('Model Code (7 Langs)') },
          ]}
          onChange={(id) => setActiveTab(id as 'dictionary' | 'model')}
        />
        <Spacer />
        <S.Button variant="ghost" size="xs" disabled={loading} onClick={() => void loadSchemaStructures()}>
          <Icon name={loading ? 'loader' : 'refresh'} size={13} />
          {t('Reload')}
        </S.Button>
      </S.Stack>

      {error && <StatusBanner tone="danger" icon="alert-circle" message={error} />}

      {/* Controls per Tab */}
      {activeTab === 'dictionary' ? (
        <S.Stack direction="row" align="center" gap={8}>
          <S.Text variant="caption" tone="muted" weight="medium" size="xs">
            {t('Format')}
          </S.Text>
          <S.Tabs
            variant="pill"
            value={dictFormat}
            items={[
              { id: 'markdown', label: 'Markdown' },
              { id: 'html', label: 'HTML' },
              { id: 'dbml', label: 'DBML' },
            ]}
            onChange={(id) => setDictFormat(id as 'markdown' | 'html' | 'dbml')}
          />
        </S.Stack>
      ) : (
        <S.Stack direction="col" gap={8}>
          <S.Grid columns={2} gap={8}>
            <FormField label={t('Table')}>
              <S.Select
                size="sm"
                value={selectedTable}
                options={structures.map((st) => ({ value: st.table, label: st.table }))}
                onChange={(val) => setSelectedTable(val)}
              />
            </FormField>
            <FormField label={t('Target Language')}>
              <S.Select
                size="sm"
                value={modelFormat}
                options={MODEL_CODE_FORMATS.map((f) => ({ value: f.id, label: f.label }))}
                onChange={(val) => setModelFormat(val as ModelCodeFormat)}
              />
            </FormField>
          </S.Grid>
          <S.Stack direction="row" align="center" gap={14} wrap>
            <S.Checkbox
              checked={includeComments}
              label={t('Include comments')}
              onChange={(checked) => setIncludeComments(checked)}
            />
            <S.Checkbox
              checked={camelCaseFields}
              label={t('camelCase fields')}
              onChange={(checked) => setCamelCaseFields(checked)}
            />
          </S.Stack>
        </S.Stack>
      )}

      {/* Code Preview */}
      <S.Box border="all" radius="none" overflow="hidden" layout={{ flex: 1, minHeight: 340 }}>
        <S.CodeEditor
          value={loading ? '// Loading schema metadata...' : activeCode || '// No tables available in this schema.'}
          language="plaintext"
          readOnly
          wordWrap="on"
          height={360}
        />
      </S.Box>
    </DrawerShell>
  );
}

export default DocsAndModelDrawer;
