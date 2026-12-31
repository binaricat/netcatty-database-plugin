/**
 * Dolt Git-for-Data Version Control Tab.
 * Supports branches, commit log, `dolt_status`, `DOLT_DIFF_SUMMARY`, `DOLT_DIFF`,
 * and checkout / branch / stage+commit / merge / reset SQL actions.
 * Lazy-loaded via React.lazy. Pure Semantic v2 UI.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '../../Icon';
import type { CellValue, QueryResultSet, RelationalDriver } from '../../drivers/types';
import { isRelationalDriver } from '../sessionManager';
import { SectionHeader, Spacer, StatusBanner, Toolbar } from '../semanticKit';
import type { ActiveSession } from '../types';

export interface DoltVersionTabProps {
  session: ActiveSession;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onOpenSqlInQuery?: (sql: string, title?: string) => void;
  onNotify?: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
}

interface DoltBranchInfo {
  name: string;
  hash: string;
  active: boolean;
}

interface DoltCommitInfo {
  hash: string;
  committer: string;
  date: string;
  message: string;
  parents: string[];
}

interface DoltStatusItem {
  tableName: string;
  staged: boolean;
  status: string;
}

interface DoltDiffSummaryItem {
  tableName: string;
  diffType: string;
  dataChange: boolean;
  schemaChange: boolean;
}

function doltLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

function colVal(result: QueryResultSet, row: readonly CellValue[], ...names: string[]): string {
  const lower = new Set(names.map((n) => n.toLowerCase()));
  const idx = result.columns.findIndex((c) => lower.has(c.name.toLowerCase()));
  if (idx < 0 || row[idx] === null || row[idx] === undefined) return '';
  return String(row[idx]);
}

function colBool(result: QueryResultSet, row: readonly CellValue[], ...names: string[]): boolean {
  const v = colVal(result, row, ...names).trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

export function DoltVersionTab({
  session,
  t,
  onOpenSqlInQuery,
  onNotify,
}: DoltVersionTabProps) {
  const readOnly = Boolean(session.connection.readOnly);
  const [activeBranch, setActiveBranch] = useState('main');
  const [branches, setBranches] = useState<DoltBranchInfo[]>([]);
  const [commits, setCommits] = useState<DoltCommitInfo[]>([]);
  const [statusItems, setStatusItems] = useState<DoltStatusItem[]>([]);

  const [selectedCommitHash, setSelectedCommitHash] = useState<string | null>(null);
  const [diffSummary, setDiffSummary] = useState<DoltDiffSummaryItem[]>([]);
  const [selectedDiffTable, setSelectedDiffTable] = useState<string | null>(null);
  const [diffRowsResult, setDiffRowsResult] = useState<QueryResultSet | null>(null);

  const [newBranchName, setNewBranchName] = useState('');
  const [commitMessage, setCommitMessage] = useState('');
  const [mergeTarget, setMergeTarget] = useState('');

  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    if (!isRelationalDriver(session.driver)) return;
    setLoading(true);
    setError(null);
    const drv = session.driver as RelationalDriver;
    try {
      let currentBranch = 'main';
      try {
        const bRes = await drv.query('SELECT active_branch() AS branch', { maxRows: 1 });
        const val = bRes.results[0]?.rows?.[0]?.[0];
        if (val) currentBranch = String(val);
      } catch {
        // Keep fallback
      }
      setActiveBranch(currentBranch);

      const [brRes, stRes, logRes] = await Promise.all([
        drv.query('SELECT name, hash FROM dolt_branches ORDER BY name', { maxRows: 200 }),
        drv.query('SELECT table_name, staged, status FROM dolt_status ORDER BY table_name, staged DESC', { maxRows: 500 }),
        drv.query(
          `SELECT * FROM DOLT_LOG(${doltLiteral(currentBranch)}, '--parents') LIMIT 100`,
          { maxRows: 100 },
        ),
      ]);

      const brSet = brRes.results[0];
      if (brSet) {
        const parsedBranches = brSet.rows.map((r) => {
          const name = colVal(brSet, r, 'name', 'branch');
          return {
            name,
            hash: colVal(brSet, r, 'hash', 'commit_hash'),
            active: name === currentBranch,
          };
        });
        setBranches(parsedBranches);
        const other = parsedBranches.find((b) => b.name !== currentBranch);
        setMergeTarget((cur) => (cur && parsedBranches.some((b) => b.name === cur) ? cur : other?.name ?? ''));
      }

      const stSet = stRes.results[0];
      if (stSet) {
        setStatusItems(
          stSet.rows.map((r) => ({
            tableName: colVal(stSet, r, 'table_name', 'table'),
            staged: colBool(stSet, r, 'staged'),
            status: colVal(stSet, r, 'status'),
          })),
        );
      }

      const lgSet = logRes.results[0];
      if (lgSet) {
        setCommits(
          lgSet.rows.map((r) => ({
            hash: colVal(lgSet, r, 'commit_hash', 'hash'),
            committer: colVal(lgSet, r, 'committer', 'author'),
            date: colVal(lgSet, r, 'date', 'commit_date'),
            message: colVal(lgSet, r, 'message'),
            parents: colVal(lgSet, r, 'parents', 'parent_hashes')
              .split(/[\s,;]+/)
              .filter(Boolean),
          })),
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [session.driver]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, session.connectionId]);

  const inspectDiffRange = useCallback(
    async (fromRev: string, toRev: string) => {
      if (!isRelationalDriver(session.driver)) return;
      const drv = session.driver as RelationalDriver;
      setDiffRowsResult(null);
      setSelectedDiffTable(null);
      try {
        const res = await drv.query(
          `SELECT * FROM DOLT_DIFF_SUMMARY(${doltLiteral(fromRev)}, ${doltLiteral(toRev)})`,
          { maxRows: 200 },
        );
        const rs = res.results[0];
        if (!rs) {
          setDiffSummary([]);
          return;
        }
        const items: DoltDiffSummaryItem[] = rs.rows.map((r) => ({
          tableName: colVal(rs, r, 'to_table_name', 'from_table_name', 'table_name'),
          diffType: colVal(rs, r, 'diff_type') || 'modified',
          dataChange: colBool(rs, r, 'data_change'),
          schemaChange: colBool(rs, r, 'schema_change'),
        }));
        setDiffSummary(items);
        if (items[0]) {
          setSelectedDiffTable(items[0].tableName);
          const tblRes = await drv.query(
            `SELECT * FROM DOLT_DIFF(${doltLiteral(fromRev)}, ${doltLiteral(toRev)}, ${doltLiteral(items[0].tableName)}) LIMIT 100`,
            { maxRows: 100 },
          );
          setDiffRowsResult(tblRes.results[0] ?? null);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [session.driver],
  );

  const activeDiffRange = useMemo(() => {
    if (!selectedCommitHash) return { from: 'HEAD', to: 'WORKING' };
    const commit = commits.find((c) => c.hash === selectedCommitHash);
    const parent = commit?.parents[0] || `${selectedCommitHash}~1`;
    return { from: parent, to: selectedCommitHash };
  }, [commits, selectedCommitHash]);

  const loadTableDiff = useCallback(
    async (tableName: string) => {
      if (!isRelationalDriver(session.driver)) return;
      setSelectedDiffTable(tableName);
      try {
        const res = await (session.driver as RelationalDriver).query(
          `SELECT * FROM DOLT_DIFF(${doltLiteral(activeDiffRange.from)}, ${doltLiteral(activeDiffRange.to)}, ${doltLiteral(tableName)}) LIMIT 100`,
          { maxRows: 100 },
        );
        setDiffRowsResult(res.results[0] ?? null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [activeDiffRange.from, activeDiffRange.to, session.driver],
  );

  const runDoltAction = useCallback(
    async (sql: string, successMessage: string) => {
      if (!isRelationalDriver(session.driver)) return;
      if (readOnly) {
        onNotify?.('warning', t('Connection is in Read-Only mode.'));
        return;
      }
      setMutating(true);
      setError(null);
      try {
        await (session.driver as RelationalDriver).query(sql, { maxRows: 20 });
        onNotify?.('success', successMessage);
        await loadAll();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        onNotify?.('error', msg);
      } finally {
        setMutating(false);
      }
    },
    [loadAll, onNotify, readOnly, session.driver, t],
  );

  const handleCheckout = (branch: string) =>
    void runDoltAction(`CALL DOLT_CHECKOUT(${doltLiteral(branch)})`, `${t('Switched to branch')} ${branch}`);

  const handleCreateBranch = () => {
    const name = newBranchName.trim();
    if (!name) return;
    setNewBranchName('');
    void runDoltAction(`CALL DOLT_BRANCH(${doltLiteral(name)})`, `${t('Created branch')} ${name}`);
  };

  const handleMergeBranch = () => {
    const target = mergeTarget.trim();
    if (!target) return;
    void runDoltAction(`CALL DOLT_MERGE(${doltLiteral(target)})`, `${t('Merged branch')} ${target}`);
  };

  const handleCommitAll = async () => {
    const msg = commitMessage.trim();
    if (!msg || !isRelationalDriver(session.driver)) return;
    if (readOnly) {
      onNotify?.('warning', t('Connection is in Read-Only mode.'));
      return;
    }
    setMutating(true);
    setError(null);
    const drv = session.driver as RelationalDriver;
    try {
      await drv.query("CALL DOLT_ADD('.')", { maxRows: 5 });
      await drv.query(`CALL DOLT_COMMIT('-m', ${doltLiteral(msg)})`, { maxRows: 5 });
      setCommitMessage('');
      onNotify?.('success', `${t('Committed')}: ${msg}`);
      await loadAll();
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      setError(m);
      onNotify?.('error', m);
    } finally {
      setMutating(false);
    }
  };

  const mergeBranchOptions = useMemo(
    () => branches.filter((b) => !b.active).map((b) => ({ value: b.name, label: b.name })),
    [branches],
  );

  const diffTableColumns = useMemo(
    () => (diffRowsResult ? diffRowsResult.columns.map((col, idx) => ({ key: `c_${idx}`, label: col.name })) : []),
    [diffRowsResult],
  );

  const diffTableRows = useMemo(
    () =>
      diffRowsResult
        ? diffRowsResult.rows.map((row) =>
            Object.fromEntries(row.map((cell, cIdx) => [`c_${cIdx}`, cell === null ? 'NULL' : String(cell)])),
          )
        : [],
    [diffRowsResult],
  );

  return (
    <S.Stack direction="col" layout={{ flex: 1, minHeight: 0, height: '100%', surface: 'background' }}>
      {/* Top Toolbar */}
      <Toolbar wrap px={12} py={7} gap={8}>
        <S.Text variant="h3" size="sm" weight="semibold">
          {t('Dolt Version Control')}
        </S.Text>
        <S.Badge tone="success" variant="soft" size="xs">
          {`branch: ${activeBranch}`}
        </S.Badge>
        <S.Badge tone="muted" variant="soft" size="xs">
          {`${statusItems.length} uncommitted`}
        </S.Badge>
        {readOnly && (
          <S.Badge tone="warning" variant="soft" size="xs">
            {t('Read-Only')}
          </S.Badge>
        )}
        <Spacer />
        <S.Button
          variant="ghost"
          size="xs"
          onClick={() => {
            setSelectedCommitHash(null);
            void inspectDiffRange('HEAD', 'WORKING');
          }}
        >
          {t('Diff Working Tree')}
        </S.Button>
        <S.Button
          variant="secondary"
          size="xs"
          disabled={loading}
          loading={loading}
          onClick={() => void loadAll()}
        >
          <Icon name={loading ? 'loader' : 'refresh'} size={13} />
          {t('Refresh')}
        </S.Button>
      </Toolbar>

      {error && (
        <S.Box layout={{ px: 14, pt: 10, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={error} />
        </S.Box>
      )}

      <S.Stack direction="row" layout={{ flex: 1, minHeight: 0 }}>
        {/* Left Rail: Branches & Working Tree Status */}
        <S.ScrollArea
          axis="y"
          layout={{ width: 280, flexShrink: 0, border: 'right', surface: 'subtle' }}
        >
          <S.Stack direction="col" gap={12} layout={{ p: 12 }}>
            {/* Branches */}
            <S.Box surface="card" border="all" radius="none" layout={{ p: 10 }}>
              <S.Stack direction="col" gap={8}>
                <SectionHeader title={t('Branches')} count={branches.length} />

                <S.Stack direction="col" gap={4}>
                  {branches.map((b) => (
                    <S.Stack key={b.name} direction="row" align="center" gap={6}>
                      <S.Text
                        variant="mono"
                        size="xs"
                        weight={b.active ? 'semibold' : 'normal'}
                        truncate
                        layout={{ flex: 1, minWidth: 0 }}
                      >
                        {b.name}
                      </S.Text>
                      {b.active ? (
                        <S.Badge tone="success" variant="soft" size="xs">
                          HEAD
                        </S.Badge>
                      ) : (
                        <S.Button
                          variant="ghost"
                          size="xs"
                          disabled={mutating || readOnly}
                          onClick={() => handleCheckout(b.name)}
                        >
                          {t('Checkout')}
                        </S.Button>
                      )}
                    </S.Stack>
                  ))}
                </S.Stack>

                <S.Stack direction="row" align="center" gap={6}>
                  <S.Input
                    type="text"
                    size="xs"
                    placeholder={t('New branch name...')}
                    value={newBranchName}
                    onChange={setNewBranchName}
                    onSubmit={() => {
                      if (!mutating && !readOnly && newBranchName.trim()) handleCreateBranch();
                    }}
                    layout={{ flex: 1, minWidth: 0 }}
                  />
                  <S.Button
                    variant="secondary"
                    size="xs"
                    disabled={mutating || readOnly || !newBranchName.trim()}
                    onClick={handleCreateBranch}
                  >
                    <Icon name="plus" size={13} />
                  </S.Button>
                </S.Stack>

                {branches.length > 1 && (
                  <S.Stack direction="row" align="center" gap={6}>
                    <S.Select
                      size="xs"
                      value={mergeTarget}
                      options={mergeBranchOptions}
                      onChange={setMergeTarget}
                      layout={{ flex: 1, minWidth: 0 }}
                    />
                    <S.Button
                      variant="ghost"
                      size="xs"
                      disabled={mutating || readOnly || !mergeTarget}
                      onClick={handleMergeBranch}
                    >
                      {t('Merge')}
                    </S.Button>
                  </S.Stack>
                )}
              </S.Stack>
            </S.Box>

            {/* Working Tree Status & Commit */}
            <S.Box surface="card" border="all" radius="none" layout={{ p: 10 }}>
              <S.Stack direction="col" gap={8}>
                <SectionHeader
                  title={t('Working Tree (dolt_status)')}
                  actions={
                    statusItems.length > 0 ? (
                      <S.Button
                        variant="destructive"
                        size="xs"
                        disabled={mutating || readOnly}
                        onClick={() =>
                          void runDoltAction("CALL DOLT_RESET('--hard', 'HEAD')", t('Working tree discarded.'))
                        }
                      >
                        {t('Reset')}
                      </S.Button>
                    ) : undefined
                  }
                />

                {statusItems.length === 0 ? (
                  <S.Text variant="caption" tone="muted" size="xs">
                    {t('Clean working tree.')}
                  </S.Text>
                ) : (
                  <S.Stack direction="col" gap={4}>
                    {statusItems.map((item, i) => (
                      <S.Stack key={`${item.tableName}-${i}`} direction="row" align="center" gap={6}>
                        <S.Badge tone={item.staged ? 'success' : 'warning'} variant="soft" size="xs">
                          {item.status}
                        </S.Badge>
                        <S.Text variant="mono" size="xs" truncate layout={{ flex: 1, minWidth: 0 }}>
                          {item.tableName}
                        </S.Text>
                      </S.Stack>
                    ))}
                  </S.Stack>
                )}

                <S.Input
                  type="text"
                  size="xs"
                  placeholder={t('Commit message...')}
                  value={commitMessage}
                  onChange={setCommitMessage}
                  onSubmit={() => {
                    if (!mutating && !readOnly && commitMessage.trim() && statusItems.length > 0) {
                      void handleCommitAll();
                    }
                  }}
                />
                <S.Button
                  variant="primary"
                  size="sm"
                  disabled={mutating || readOnly || !commitMessage.trim() || statusItems.length === 0}
                  loading={mutating}
                  onClick={() => void handleCommitAll()}
                  layout={{ width: '100%' }}
                >
                  {t('Stage All & Commit')}
                </S.Button>
              </S.Stack>
            </S.Box>
          </S.Stack>
        </S.ScrollArea>

        {/* Main Content: Commit Log & Diff Viewer */}
        <S.ScrollArea axis="y" layout={{ flex: 1, minWidth: 0, minHeight: 0 }}>
          <S.Stack direction="col" gap={12} layout={{ p: 14 }}>
            <S.Box surface="card" border="all" radius="none" overflow="hidden">
              <S.Box surface="subtle" border="bottom" layout={{ px: 12, py: 8 }}>
                <SectionHeader
                  title={t('Commit History')}
                  count={commits.length}
                  actions={
                    onOpenSqlInQuery ? (
                      <S.Button
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          onOpenSqlInQuery(
                            `SELECT * FROM DOLT_LOG(${doltLiteral(activeBranch)}, '--parents') LIMIT 50;`,
                            'Dolt Log',
                          )
                        }
                      >
                        SQL
                      </S.Button>
                    ) : undefined
                  }
                />
              </S.Box>

              <S.Stack
                direction="row"
                align="center"
                gap={8}
                layout={{ px: 12, py: 6, surface: 'subtle', border: 'bottom' }}
              >
                <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 76, flexShrink: 0 }}>
                  Hash
                </S.Text>
                <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1, minWidth: 0 }}>
                  {t('Message')}
                </S.Text>
                <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 120, flexShrink: 0 }}>
                  {t('Author')}
                </S.Text>
                <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 150, flexShrink: 0 }}>
                  {t('Date')}
                </S.Text>
                <S.Box layout={{ width: 52, flexShrink: 0 }} />
              </S.Stack>

              <S.ScrollArea axis="y" layout={{ maxHeight: 230 }}>
                {commits.length === 0 ? (
                  <S.Box layout={{ p: 18 }}>
                    <S.Stack direction="row" justify="center">
                      <S.Text variant="caption" tone="muted" size="sm">
                        {loading
                          ? t('Loading Dolt commit history...')
                          : t('No commits returned (is this a Dolt server?).')}
                      </S.Text>
                    </S.Stack>
                  </S.Box>
                ) : (
                  <S.Stack direction="col">
                    {commits.map((c) => (
                      <S.Stack
                        key={c.hash}
                        direction="row"
                        align="center"
                        gap={8}
                        layout={{
                          px: 12,
                          py: 6,
                          border: 'bottom',
                          surface: selectedCommitHash === c.hash ? 'accent' : 'transparent',
                        }}
                      >
                        <S.Text variant="mono" size="xs" selectable layout={{ width: 76, flexShrink: 0 }}>
                          {c.hash.slice(0, 8)}
                        </S.Text>
                        <S.Text variant="body" size="xs" truncate layout={{ flex: 1, minWidth: 0 }}>
                          {c.message}
                        </S.Text>
                        <S.Text variant="caption" tone="muted" size="xs" truncate layout={{ width: 120, flexShrink: 0 }}>
                          {c.committer}
                        </S.Text>
                        <S.Text variant="mono" tone="muted" size="xs" truncate layout={{ width: 150, flexShrink: 0 }}>
                          {c.date}
                        </S.Text>
                        <S.Box layout={{ width: 52, flexShrink: 0 }}>
                          <S.Button
                            variant="ghost"
                            size="xs"
                            onClick={() => {
                              setSelectedCommitHash(c.hash);
                              const parent = c.parents[0] || `${c.hash}~1`;
                              void inspectDiffRange(parent, c.hash);
                            }}
                          >
                            {t('Diff')}
                          </S.Button>
                        </S.Box>
                      </S.Stack>
                    ))}
                  </S.Stack>
                )}
              </S.ScrollArea>
            </S.Box>

            {/* Diff Summary & Row Diff Grid */}
            {diffSummary.length > 0 && (
              <S.Box surface="card" border="all" radius="none" layout={{ p: 12 }}>
                <S.Stack direction="col" gap={10}>
                  <S.Stack direction="row" align="center" gap={6} wrap>
                    <S.Text variant="h3" size="sm" weight="semibold">
                      {`Diff: ${activeDiffRange.from.slice(0, 10)} → ${activeDiffRange.to.slice(0, 10)}`}
                    </S.Text>
                    {diffSummary.map((item) => (
                      <S.Button
                        key={item.tableName}
                        variant={selectedDiffTable === item.tableName ? 'secondary' : 'ghost'}
                        active={selectedDiffTable === item.tableName}
                        size="xs"
                        onClick={() => void loadTableDiff(item.tableName)}
                      >
                        {`${item.tableName} (${item.diffType})`}
                      </S.Button>
                    ))}
                  </S.Stack>

                  {diffRowsResult && (
                    diffRowsResult.rows.length === 0 ? (
                      <S.Box surface="subtle" border="all" radius="none" layout={{ p: 16 }}>
                        <S.Stack direction="row" justify="center">
                          <S.Text variant="caption" tone="muted" size="sm">
                            {t('No row changes in this table.')}
                          </S.Text>
                        </S.Stack>
                      </S.Box>
                    ) : (
                      <S.ScrollArea axis="both" layout={{ maxHeight: 280, border: 'all', radius: 'none' }}>
                        <S.Table
                          compact
                          striped
                          columns={diffTableColumns}
                          rows={diffTableRows}
                        />
                      </S.ScrollArea>
                    )
                  )}
                </S.Stack>
              </S.Box>
            )}
          </S.Stack>
        </S.ScrollArea>
      </S.Stack>
    </S.Stack>
  );
}

export default DoltVersionTab;
