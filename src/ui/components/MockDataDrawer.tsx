/**
 * Mock / Test Data Generator Right Drawer.
 * Lazy-loaded via React.lazy. Pure Semantic v2 UI.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '../../Icon';
import type { RelationalDriver, TableStructure } from '../../drivers/types';
import {
  MOCK_PRESET_OPTIONS,
  buildMockInsertStatements,
  generateMockRows,
  inferColumnMockRule,
  type ColumnMockRule,
  type MockPresetId,
} from '../../sql/mockGenerator';
import {
  engineToSqlDialect,
  isRelationalDriver,
  schemaCacheKey,
} from '../sessionManager';
import { DrawerShell, FormField, SectionHeader, Spacer, StatusBanner } from '../semanticKit';
import type { ActiveSession } from '../types';

export interface MockDataDrawerProps {
  session: ActiveSession;
  initialTable?: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onOpenSqlInQuery?: (sql: string, title?: string) => void;
  onNotify?: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
  onClose: () => void;
}

export function MockDataDrawer({
  session,
  initialTable,
  t,
  onOpenSqlInQuery,
  onNotify,
  onClose,
}: MockDataDrawerProps) {
  const dialect = engineToSqlDialect(session.connection.engine);
  const readOnly = Boolean(session.connection.readOnly);
  const db = session.activeDatabase;
  const schema = session.activeSchema || session.schemas[0]?.name || 'main';

  const [tables, setTables] = useState<string[]>([]);
  const [selectedTable, setSelectedTable] = useState(initialTable || '');
  const [structure, setStructure] = useState<TableStructure | null>(null);
  const [rules, setRules] = useState<ColumnMockRule[]>([]);
  const [rowCount, setRowCount] = useState(50);
  const [batchSize, setBatchSize] = useState(100);
  const [seed, setSeed] = useState(() => Math.floor(Date.now() % 100000));
  const [loading, setLoading] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isRelationalDriver(session.driver)) return;
    const cache = session.objectsBySchema[schemaCacheKey(db, schema)];
    if (cache && cache.tables.length > 0) {
      const names = cache.tables.map((tb) => tb.name);
      setTables(names);
      setSelectedTable((cur) => (cur && names.includes(cur) ? cur : initialTable && names.includes(initialTable) ? initialTable : names[0] ?? ''));
      return;
    }
    let cancelled = false;
    void (session.driver as RelationalDriver)
      .listTables(db, schema)
      .then((list) => {
        if (cancelled) return;
        const names = list.map((tb) => tb.name);
        setTables(names);
        setSelectedTable((cur) => (cur && names.includes(cur) ? cur : initialTable && names.includes(initialTable) ? initialTable : names[0] ?? ''));
      })
      .catch(() => {
        if (!cancelled) setTables([]);
      });
    return () => {
      cancelled = true;
    };
  }, [db, initialTable, schema, session.driver, session.objectsBySchema]);

  useEffect(() => {
    if (!selectedTable || !isRelationalDriver(session.driver)) {
      setStructure(null);
      setRules([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void (session.driver as RelationalDriver)
      .getTableStructure(db, schema, selectedTable)
      .then((st) => {
        if (cancelled) return;
        setStructure(st);
        setRules(st.columns.map(inferColumnMockRule));
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [db, schema, selectedTable, session.driver]);

  const updateRule = useCallback((colName: string, patch: Partial<ColumnMockRule>) => {
    setRules((cur) => cur.map((r) => (r.columnName === colName ? { ...r, ...patch } : r)));
  }, []);

  const previewData = useMemo(
    () => generateMockRows(rules, Math.min(8, Math.max(1, rowCount)), seed),
    [rules, rowCount, seed],
  );

  const buildFullStatements = useCallback(() => {
    const dataset = generateMockRows(rules, rowCount, seed);
    return buildMockInsertStatements({
      dialect,
      tableName: selectedTable,
      schema,
      columns: dataset.columns,
      rows: dataset.rows,
      batchSize,
    });
  }, [batchSize, dialect, rowCount, rules, schema, seed, selectedTable]);

  const handleOpenSql = () => {
    if (!selectedTable || !onOpenSqlInQuery) return;
    const stmts = buildFullStatements();
    if (stmts.length === 0) {
      onNotify?.('warning', t('No active columns configured for generation.'));
      return;
    }
    onOpenSqlInQuery(stmts.join('\n\n'), `Mock ${selectedTable} (${rowCount} rows)`);
  };

  const handleExecute = async () => {
    if (!selectedTable || !isRelationalDriver(session.driver)) return;
    if (readOnly) {
      onNotify?.('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    const stmts = buildFullStatements();
    if (stmts.length === 0) {
      onNotify?.('warning', t('No active columns configured for generation.'));
      return;
    }
    setExecuting(true);
    setError(null);
    try {
      const res = await (session.driver as RelationalDriver).applyBatchMutations(stmts);
      onNotify?.('success', `${t('Inserted mock rows into')} ${selectedTable}: ${rowCount} rows (${res.applied} batches)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      onNotify?.('error', msg);
    } finally {
      setExecuting(false);
    }
  };

  const tableOptions = useMemo(
    () => tables.map((tb) => ({ value: tb, label: tb })),
    [tables],
  );

  const presetOptions = useMemo(
    () => MOCK_PRESET_OPTIONS.map((opt) => ({ value: opt.id, label: opt.label })),
    [],
  );

  const previewColumns = useMemo(
    () => previewData.columns.map((c, idx) => ({ key: `c_${idx}`, label: c })),
    [previewData.columns],
  );

  const previewRows = useMemo(
    () =>
      previewData.rows.map((row) =>
        Object.fromEntries(row.map((cell, cIdx) => [`c_${cIdx}`, cell === null ? 'NULL' : String(cell)])),
      ),
    [previewData.rows],
  );

  return (
    <DrawerShell
      title={t('Mock Data Generator')}
      subtitle={`${session.connection.name} · ${db}`}
      icon="sparkles"
      width={560}
      onClose={onClose}
      closeLabel={t('Close')}
      footer={
        <S.Stack direction="row" align="center" gap={8} layout={{ width: '100%' }}>
          {onOpenSqlInQuery && (
            <S.Button
              variant="secondary"
              size="sm"
              disabled={!selectedTable || previewData.columns.length === 0}
              onClick={handleOpenSql}
            >
              <Icon name="file-code" size={13} />
              {t('Open INSERT SQL')}
            </S.Button>
          )}
          <Spacer />
          <S.Button
            variant="primary"
            size="sm"
            disabled={executing || readOnly || !selectedTable || previewData.columns.length === 0}
            loading={executing}
            onClick={() => void handleExecute()}
          >
            {`▶ ${t('Insert')} ${rowCount} ${t('Rows')}`}
          </S.Button>
        </S.Stack>
      }
    >
      {/* Target Table & Count Controls */}
      <S.Stack direction="row" align="end" gap={8}>
        <FormField label={t('Table')} flex={1}>
          <S.Select
            size="sm"
            value={selectedTable}
            options={tableOptions}
            onChange={setSelectedTable}
          />
        </FormField>
        <FormField label={t('Rows')} width={88}>
          <S.Input
            type="number"
            size="sm"
            value={String(rowCount)}
            onChange={(val) => setRowCount(Math.max(1, Math.min(10000, Number(val) || 1)))}
          />
        </FormField>
        <FormField label={t('Batch')} width={84}>
          <S.Input
            type="number"
            size="sm"
            value={String(batchSize)}
            onChange={(val) => setBatchSize(Math.max(1, Math.min(500, Number(val) || 100)))}
          />
        </FormField>
        <S.Button
          variant="secondary"
          size="sm"
          title={t('Re-roll preview seed')}
          onClick={() => setSeed((s) => (s + 7919) % 100000)}
        >
          <Icon name="refresh" size={13} />
          {t('Roll')}
        </S.Button>
      </S.Stack>

      {error && <StatusBanner tone="danger" icon="alert-circle" message={error} />}

      {/* Per-Column Rules */}
      {loading ? (
        <S.Text variant="caption" tone="muted" size="sm">
          {t('Loading table columns...')}
        </S.Text>
      ) : (
        structure && (
          <S.Box surface="card" border="all" radius="none" layout={{ p: 10 }}>
            <S.Stack direction="col" gap={8}>
              <SectionHeader title={t('Column Rules')} count={`${rules.length} cols`} />

              <S.ScrollArea axis="y" layout={{ maxHeight: 250 }}>
                <S.Stack direction="col" gap={4}>
                  {rules.map((rule) => (
                    <S.Stack
                      key={rule.columnName}
                      direction="row"
                      align="center"
                      gap={6}
                      layout={{ py: 5, border: 'bottom' }}
                    >
                      <S.Stack direction="col" gap={1} layout={{ width: 120, flexShrink: 0, minWidth: 0 }}>
                        <S.Text variant="mono" size="xs" weight="medium" truncate>
                          {rule.columnName}
                        </S.Text>
                        <S.Text variant="mono" size="xs" tone="muted" truncate>
                          {rule.dataType}
                        </S.Text>
                      </S.Stack>

                      <S.Select
                        size="xs"
                        value={rule.preset}
                        options={presetOptions}
                        onChange={(val) => updateRule(rule.columnName, { preset: val as MockPresetId })}
                        layout={{ width: 142, flexShrink: 0 }}
                      />

                      {/* Preset-specific compact parameter */}
                      <S.Box layout={{ flex: 1, minWidth: 0 }}>
                        {(rule.preset === 'int' || rule.preset === 'float') && (
                          <S.Stack direction="row" align="center" gap={4}>
                            <S.Input
                              type="number"
                              size="xs"
                              value={String(rule.min ?? 0)}
                              onChange={(val) => updateRule(rule.columnName, { min: Number(val) })}
                              placeholder="min"
                              layout={{ flex: 1, minWidth: 0 }}
                            />
                            <S.Text variant="caption" tone="muted" size="xs">
                              ..
                            </S.Text>
                            <S.Input
                              type="number"
                              size="xs"
                              value={String(rule.max ?? 1000)}
                              onChange={(val) => updateRule(rule.columnName, { max: Number(val) })}
                              placeholder="max"
                              layout={{ flex: 1, minWidth: 0 }}
                            />
                          </S.Stack>
                        )}
                        {rule.preset === 'enum' && (
                          <S.Input
                            type="text"
                            size="xs"
                            value={rule.enumValues ?? ''}
                            onChange={(val) => updateRule(rule.columnName, { enumValues: val })}
                            placeholder="a:50,b:30,c:20"
                            layout={{ width: '100%' }}
                          />
                        )}
                        {rule.preset === 'regex' && (
                          <S.Input
                            type="text"
                            size="xs"
                            value={rule.pattern ?? '[A-Z]{2}-[0-9]{4}'}
                            onChange={(val) => updateRule(rule.columnName, { pattern: val })}
                            placeholder="[A-Z]{2}-[0-9]{4}"
                            layout={{ width: '100%' }}
                          />
                        )}
                        {rule.preset === 'constant' && (
                          <S.Input
                            type="text"
                            size="xs"
                            value={rule.constantValue ?? ''}
                            onChange={(val) => updateRule(rule.columnName, { constantValue: val })}
                            placeholder="Constant..."
                            layout={{ width: '100%' }}
                          />
                        )}
                        {rule.preset === 'sequence' && (
                          <S.Stack direction="row" align="center" gap={4}>
                            <S.Input
                              type="number"
                              size="xs"
                              value={String(rule.seqStart ?? 1)}
                              onChange={(val) => updateRule(rule.columnName, { seqStart: Number(val) })}
                              placeholder="Start"
                              layout={{ flex: 1, minWidth: 0 }}
                            />
                            <S.Text variant="caption" tone="muted" size="xs">
                              +
                            </S.Text>
                            <S.Input
                              type="number"
                              size="xs"
                              value={String(rule.seqStep ?? 1)}
                              onChange={(val) => updateRule(rule.columnName, { seqStep: Number(val) })}
                              placeholder="Step"
                              layout={{ width: 50, flexShrink: 0 }}
                            />
                          </S.Stack>
                        )}
                      </S.Box>

                      <S.Input
                        type="number"
                        size="xs"
                        disabled={rule.preset === 'skip'}
                        value={String(rule.nullPercent ?? 0)}
                        placeholder={t('NULL %')}
                        onChange={(val) =>
                          updateRule(rule.columnName, {
                            nullPercent: Math.max(0, Math.min(100, Number(val) || 0)),
                          })
                        }
                        layout={{ width: 56, flexShrink: 0 }}
                      />
                    </S.Stack>
                  ))}
                </S.Stack>
              </S.ScrollArea>
            </S.Stack>
          </S.Box>
        )
      )}

      {/* Live Sample Preview */}
      {previewData.columns.length > 0 && (
        <S.Box surface="card" border="all" radius="none" layout={{ p: 10 }}>
          <S.Stack direction="col" gap={8}>
            <SectionHeader
              title={t('Live Preview')}
              subtitle={`Showing ${previewData.rows.length} of ${rowCount}`}
            />
            <S.ScrollArea axis="x" layout={{ border: 'all', radius: 'none' }}>
              <S.Table
                compact
                striped
                columns={previewColumns}
                rows={previewRows}
              />
            </S.ScrollArea>
          </S.Stack>
        </S.Box>
      )}
    </DrawerShell>
  );
}

export default MockDataDrawer;
