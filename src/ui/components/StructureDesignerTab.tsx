/**
 * Table Structure Designer Tab (SDK v2):
 * Sub-tabs: Columns | Indexes | Foreign Keys | Checks | Triggers | Partitions | DDL (Monaco read-only)
 * Supports Add/Rename/Alter/Drop Column (incl. Unique, AutoInc, Comment),
 * Add/Drop Index, Add/Drop Foreign Key, Add/Drop CHECK Constraint, and Rename Table
 * with live Preview ALTER DDL drawer + Apply (guarded in Read-Only mode).
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { PluginWorkbenchShortcut } from '@netcatty/plugin-sdk/semantic';
import React, { useState } from 'react';
import { Icon } from '../../Icon';
import type {
  AddForeignKeySpec,
  ColumnStructure,
  CreateColumnSpec,
  EngineFamily,
  TableStructureDiff,
} from '../../drivers/types';
import { EmptyBox, Spacer, StatusBanner, StatusDot, Toolbar } from '../semanticKit';
import { engineToMonacoLanguage } from '../sessionManager';
import type { ActiveSession, StructureDesignerTabState } from '../types';

export function buildColumnAlterSpec(
  family: EngineFamily,
  orig: ColumnStructure,
  draft: {
    name: string;
    dataType: string;
    nullable: boolean;
    unique: boolean;
    defaultValue: string | null;
    comment: string;
  },
): NonNullable<TableStructureDiff['alterColumns']>[number] | null {
  const supportsComment = family !== 'sqlite';
  const nextType = draft.dataType.trim();
  const nextComment = supportsComment ? draft.comment.trim() : '';
  const origDef = orig.defaultValue ?? null;
  const origComment = supportsComment ? (orig.comment ?? '') : '';
  const typeChanged = nextType !== orig.dataType;
  const nullableChanged = draft.nullable !== orig.nullable;
  const uniqueChanged = draft.unique !== Boolean(orig.unique);
  const defaultChanged = draft.defaultValue !== origDef;
  const commentChanged = supportsComment && nextComment !== origComment;
  if (!typeChanged && !nullableChanged && !uniqueChanged && !defaultChanged && !commentChanged) {
    return null;
  }
  const nextName = draft.name.trim() || orig.name;
  if (family === 'mysql') {
    // MySQL MODIFY COLUMN replaces the full column definition; preserve unchanged attributes.
    return {
      name: nextName,
      dataType: nextType,
      nullable: draft.nullable,
      defaultValue: draft.defaultValue,
      isAutoIncrement: orig.isAutoIncrement || undefined,
      unique: uniqueChanged ? draft.unique : undefined,
      comment: nextComment || undefined,
    };
  }
  if (family === 'mssql') {
    // SQL Server ALTER COLUMN requires both type and nullability whenever either changes.
    return {
      name: nextName,
      dataType: typeChanged || nullableChanged ? nextType : undefined,
      nullable: typeChanged || nullableChanged ? draft.nullable : undefined,
      unique: uniqueChanged ? draft.unique : undefined,
      defaultValue: defaultChanged ? draft.defaultValue : undefined,
      comment: commentChanged ? nextComment : undefined,
    };
  }
  if (family === 'clickhouse') {
    return {
      name: nextName,
      dataType: typeChanged || nullableChanged ? nextType : undefined,
      nullable: typeChanged || nullableChanged ? draft.nullable : undefined,
      unique: uniqueChanged ? draft.unique : undefined,
      defaultValue: defaultChanged ? draft.defaultValue : undefined,
      comment: commentChanged ? nextComment : undefined,
    };
  }
  return {
    name: nextName,
    dataType: typeChanged ? nextType : undefined,
    nullable: nullableChanged ? draft.nullable : undefined,
    unique: uniqueChanged ? draft.unique : undefined,
    defaultValue: defaultChanged ? draft.defaultValue : undefined,
    comment: commentChanged ? nextComment : undefined,
  };
}

export interface StructureDesignerTabProps {
  tab: StructureDesignerTabState;
  session: ActiveSession;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdateTab: (patch: Partial<StructureDesignerTabState>) => void;
  onReload: () => void;
  onPreviewAlter: (diff: TableStructureDiff) => void;
  onApplyAlter: (diff: TableStructureDiff) => void;
  onOpenData: () => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

const FK_ACTIONS = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'];

function hasDiffChanges(diff: TableStructureDiff): boolean {
  return Boolean(
    diff.renameTableTo ||
      diff.tableComment !== undefined ||
      diff.tableEngine ||
      diff.tableCharset ||
      diff.tableCollation ||
      diff.tableAutoIncrement !== undefined ||
      (diff.addColumns && diff.addColumns.length > 0) ||
      (diff.dropColumns && diff.dropColumns.length > 0) ||
      (diff.renameColumns && diff.renameColumns.length > 0) ||
      (diff.alterColumns && diff.alterColumns.length > 0) ||
      (diff.addIndexes && diff.addIndexes.length > 0) ||
      (diff.dropIndexes && diff.dropIndexes.length > 0) ||
      (diff.addForeignKeys && diff.addForeignKeys.length > 0) ||
      (diff.dropForeignKeys && diff.dropForeignKeys.length > 0) ||
      (diff.addCheckConstraints && diff.addCheckConstraints.length > 0) ||
      (diff.dropCheckConstraints && diff.dropCheckConstraints.length > 0),
  );
}

export function StructureDesignerTab({
  tab,
  session,
  t,
  onUpdateTab,
  onReload,
  onPreviewAlter,
  onApplyAlter,
  onOpenData,
  onShortcut,
}: StructureDesignerTabProps) {
  const readOnly = Boolean(session.connection.readOnly);

  const [newColName, setNewColName] = useState('');
  const [newColType, setNewColType] = useState(session.family === 'sqlite' ? 'TEXT' : 'VARCHAR(255)');
  const [newColNullable, setNewColNullable] = useState(true);
  const [newColUnique, setNewColUnique] = useState(false);
  const [newColAutoInc, setNewColAutoInc] = useState(false);
  const [newColDefault, setNewColDefault] = useState('');
  const [newColComment, setNewColComment] = useState('');

  const [newIdxName, setNewIdxName] = useState('');
  const [newIdxCols, setNewIdxCols] = useState('');
  const [newIdxUnique, setNewIdxUnique] = useState(false);

  const [newFkName, setNewFkName] = useState('');
  const [newFkCols, setNewFkCols] = useState('');
  const [newFkRefTable, setNewFkRefTable] = useState('');
  const [newFkRefCols, setNewFkRefCols] = useState('id');
  const [newFkOnDelete, setNewFkOnDelete] = useState('NO ACTION');
  const [newFkOnUpdate, setNewFkOnUpdate] = useState('NO ACTION');

  const [newCheckName, setNewCheckName] = useState('');
  const [newCheckExpr, setNewCheckExpr] = useState('');

  const [editingCol, setEditingCol] = useState<string | null>(null);
  const [editRename, setEditRename] = useState('');
  const [editType, setEditType] = useState('');
  const [editNullable, setEditNullable] = useState(true);
  const [editUnique, setEditUnique] = useState(false);
  const [editDefault, setEditDefault] = useState('');
  const [editComment, setEditComment] = useState('');

  const [renameTableInput, setRenameTableInput] = useState('');
  const [tableCommentInput, setTableCommentInput] = useState(tab.structure?.comment ?? '');
  const [tableEngineInput, setTableEngineInput] = useState(tab.structure?.engine ?? '');
  const [tableCharsetInput, setTableCharsetInput] = useState(tab.structure?.charset ?? '');
  const [tableCollationInput, setTableCollationInput] = useState(tab.structure?.collation ?? '');
  const [tableAutoIncInput, setTableAutoIncInput] = useState(
    tab.structure?.autoIncrement != null ? String(tab.structure.autoIncrement) : '',
  );

  const structure = tab.structure;
  const partitions = tab.partitions ?? structure?.partitions ?? [];
  const diff = tab.pendingDiff;
  const pending = hasDiffChanges(diff);

  const updateDiff = (next: TableStructureDiff) => {
    if (readOnly) return;
    onUpdateTab({ pendingDiff: next, dirty: hasDiffChanges(next) });
  };

  const handleStageAddColumn = () => {
    if (readOnly || !newColName.trim() || !newColType.trim()) return;
    const spec: CreateColumnSpec = {
      name: newColName.trim(),
      dataType: newColType.trim(),
      nullable: newColNullable,
      unique: newColUnique || undefined,
      isAutoIncrement: newColAutoInc || undefined,
      defaultValue: newColDefault.trim() ? newColDefault.trim() : null,
      comment: session.family === 'sqlite' ? undefined : (newColComment.trim() || undefined),
    };
    updateDiff({
      ...diff,
      addColumns: [...(diff.addColumns ?? []), spec],
    });
    setNewColName('');
    setNewColDefault('');
    setNewColComment('');
    setNewColUnique(false);
    setNewColAutoInc(false);
  };

  const handleToggleDropColumn = (colName: string) => {
    const existing = new Set(diff.dropColumns ?? []);
    if (existing.has(colName)) existing.delete(colName);
    else existing.add(colName);
    updateDiff({ ...diff, dropColumns: Array.from(existing) });
  };

  const handleSaveColumnEdit = (origName: string) => {
    const prevRename = (diff.renameColumns ?? []).find((r) => r.from === origName)?.to;
    const nextRenames = (diff.renameColumns ?? []).filter((r) => r.from !== origName);
    if (editRename.trim() && editRename.trim() !== origName) {
      nextRenames.push({ from: origName, to: editRename.trim() });
    }
    const nextAlters = (diff.alterColumns ?? []).filter((a) => a.name !== origName && a.name !== prevRename);
    const orig = structure?.columns.find((c) => c.name === origName);
    const nextDef = editDefault.trim() ? editDefault.trim() : null;
    if (orig) {
      const altSpec = buildColumnAlterSpec(session.family, orig, {
        name: editRename.trim() || origName,
        dataType: editType.trim(),
        nullable: editNullable,
        unique: editUnique,
        defaultValue: nextDef,
        comment: editComment.trim(),
      });
      if (altSpec) nextAlters.push(altSpec);
    }
    updateDiff({
      ...diff,
      renameColumns: nextRenames,
      alterColumns: nextAlters,
    });
    setEditingCol(null);
  };

  const handleStageAddIndex = () => {
    const cols = newIdxCols.split(',').map((s) => s.trim()).filter(Boolean);
    if (readOnly || !newIdxName.trim() || cols.length === 0) return;
    updateDiff({
      ...diff,
      addIndexes: [
        ...(diff.addIndexes ?? []),
        { name: newIdxName.trim(), columns: cols, unique: newIdxUnique },
      ],
    });
    setNewIdxName('');
    setNewIdxCols('');
    setNewIdxUnique(false);
  };

  const handleToggleDropIndex = (idxName: string) => {
    const existing = new Set(diff.dropIndexes ?? []);
    if (existing.has(idxName)) existing.delete(idxName);
    else existing.add(idxName);
    updateDiff({ ...diff, dropIndexes: Array.from(existing) });
  };

  const handleStageAddFk = () => {
    const cols = newFkCols.split(',').map((s) => s.trim()).filter(Boolean);
    const refCols = newFkRefCols.split(',').map((s) => s.trim()).filter(Boolean);
    if (readOnly || cols.length === 0 || !newFkRefTable.trim() || refCols.length === 0) return;
    const spec: AddForeignKeySpec = {
      name: newFkName.trim() || `fk_${tab.table}_${cols[0]}`,
      columns: cols,
      referencedTable: newFkRefTable.trim(),
      referencedColumns: refCols,
      onDelete: newFkOnDelete,
      onUpdate: newFkOnUpdate,
    };
    updateDiff({
      ...diff,
      addForeignKeys: [...(diff.addForeignKeys ?? []), spec],
    });
    setNewFkName('');
    setNewFkCols('');
    setNewFkRefTable('');
  };

  const handleToggleDropFk = (fkName: string) => {
    const existing = new Set(diff.dropForeignKeys ?? []);
    if (existing.has(fkName)) existing.delete(fkName);
    else existing.add(fkName);
    updateDiff({ ...diff, dropForeignKeys: Array.from(existing) });
  };

  const handleStageAddCheck = () => {
    if (readOnly || !newCheckExpr.trim()) return;
    updateDiff({
      ...diff,
      addCheckConstraints: [
        ...(diff.addCheckConstraints ?? []),
        { name: newCheckName.trim() || undefined, expression: newCheckExpr.trim() },
      ],
    });
    setNewCheckName('');
    setNewCheckExpr('');
  };

  const handleToggleDropCheck = (checkName: string) => {
    const existing = new Set(diff.dropCheckConstraints ?? []);
    if (existing.has(checkName)) existing.delete(checkName);
    else existing.add(checkName);
    updateDiff({ ...diff, dropCheckConstraints: Array.from(existing) });
  };

  const subTabs = [
    { id: 'columns', label: t('Columns'), badge: structure?.columns.length ?? 0 },
    { id: 'indexes', label: t('Indexes'), badge: structure?.indexes.length ?? 0 },
    { id: 'fks', label: t('Foreign Keys'), badge: structure?.foreignKeys.length ?? 0 },
    { id: 'checks', label: t('Checks'), badge: structure?.checkConstraints?.length ?? 0 },
    { id: 'triggers', label: t('Triggers'), badge: tab.triggers.length },
    { id: 'partitions', label: t('Partitions'), badge: partitions.length },
    { id: 'ddl', label: 'DDL' },
  ];

  return (
    <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}>
      {/* Header Toolbar */}
      <Toolbar wrap>
        <S.Tabs
          variant="pill"
          value={tab.activeSubTab}
          items={subTabs}
          onChange={(id) => onUpdateTab({ activeSubTab: id as StructureDesignerTabState['activeSubTab'] })}
        />

        <Spacer />

        <S.Stack direction="row" align="center" gap={6}>
          {readOnly && (
            <S.Badge tone="warning" variant="soft" size="xs">
              {t('Read-Only')}
            </S.Badge>
          )}
          <S.Button variant="ghost" size="sm" onClick={onOpenData}>
            <Icon name="table" size={13} />
            {t('Open Data')}
          </S.Button>
          <S.Button
            variant="ghost"
            size="xs"
            title={t('Refresh')}
            disabled={tab.loading}
            onClick={onReload}
          >
            <Icon name={tab.loading ? 'loader' : 'refresh'} size={14} />
          </S.Button>
        </S.Stack>
      </Toolbar>

      {tab.error && (
        <S.Box layout={{ px: 12, pt: 8, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={tab.error} />
        </S.Box>
      )}

      {/* Body */}
      <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
        {!structure ? (
          <EmptyBox
            icon={tab.loading ? 'loader' : 'table'}
            title={tab.loading ? t('Loading...') : 'Structure unavailable'}
          />
        ) : tab.activeSubTab === 'columns' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={12} layout={{ p: 12 }}>
              {/* Object Statistics Header */}
              {(structure.engine || structure.rowCountEstimate !== undefined || structure.comment) && (
                <S.Stack
                  direction="row"
                  align="center"
                  gap={8}
                  wrap
                  layout={{ px: 12, py: 8, surface: 'subtle', border: 'all', radius: 'none' }}
                >
                  {structure.engine && (
                    <S.Badge tone="muted" variant="soft" size="xs">
                      {`ENGINE: ${structure.engine}`}
                    </S.Badge>
                  )}
                  {structure.rowCountEstimate !== undefined && (
                    <S.Badge tone="muted" variant="soft" size="xs">
                      {`~${structure.rowCountEstimate} rows`}
                    </S.Badge>
                  )}
                  {structure.collation && (
                    <S.Badge tone="muted" variant="soft" size="xs">
                      {structure.collation}
                    </S.Badge>
                  )}
                  {structure.comment && (
                    <S.Text variant="caption" tone="muted" size="xs">
                      {structure.comment}
                    </S.Text>
                  )}
                </S.Stack>
              )}

              {/* Rename Table & Physical Options Bar */}
              {!readOnly && (
                <S.Stack
                  direction="row"
                  align="center"
                  gap={8}
                  wrap
                  layout={{ px: 12, py: 8, surface: 'subtle', border: 'all', radius: 'none' }}
                >
                  <S.Text variant="caption" tone="muted" weight="medium" size="xs">
                    {t('Rename Table')}
                  </S.Text>
                  <S.Input
                    size="xs"
                    placeholder={tab.table}
                    value={renameTableInput}
                    onChange={(val) => setRenameTableInput(val)}
                    layout={{ width: 150 }}
                  />
                  <S.Text variant="caption" tone="muted" weight="medium" size="xs">
                    {t('Comment')}
                  </S.Text>
                  <S.Input
                    size="xs"
                    disabled={!['postgres', 'mysql', 'clickhouse'].includes(session.family)}
                    placeholder={structure.comment ?? t('Table comment...')}
                    value={tableCommentInput}
                    onChange={(val) => setTableCommentInput(val)}
                    layout={{ width: 180 }}
                  />
                  {session.family === 'mysql' && (
                    <>
                      <S.Input
                        size="xs"
                        placeholder={structure.engine ?? 'InnoDB'}
                        value={tableEngineInput}
                        onChange={(val) => setTableEngineInput(val)}
                        layout={{ width: 110 }}
                      />
                      <S.Input
                        size="xs"
                        placeholder={structure.charset ?? 'utf8mb4'}
                        value={tableCharsetInput}
                        onChange={(val) => setTableCharsetInput(val)}
                        layout={{ width: 110 }}
                      />
                      <S.Input
                        size="xs"
                        placeholder={structure.collation ?? 'utf8mb4_unicode_ci'}
                        value={tableCollationInput}
                        onChange={(val) => setTableCollationInput(val)}
                        layout={{ width: 150 }}
                      />
                      <S.Input
                        size="xs"
                        placeholder="AUTO_INCREMENT"
                        value={tableAutoIncInput}
                        onChange={(val) => setTableAutoIncInput(val)}
                        layout={{ width: 120 }}
                      />
                    </>
                  )}
                  <S.Button
                    variant="secondary"
                    size="xs"
                    onClick={() => {
                      const nextDiff: TableStructureDiff = { ...diff };
                      if (tableCommentInput !== (structure.comment ?? '')) nextDiff.tableComment = tableCommentInput;
                      if (tableEngineInput.trim() && tableEngineInput.trim() !== (structure.engine ?? '')) {
                        nextDiff.tableEngine = tableEngineInput.trim();
                      }
                      if (tableCharsetInput.trim()) nextDiff.tableCharset = tableCharsetInput.trim();
                      if (tableCollationInput.trim()) nextDiff.tableCollation = tableCollationInput.trim();
                      const parsedAi = Number(tableAutoIncInput);
                      if (tableAutoIncInput.trim() && Number.isFinite(parsedAi) && parsedAi > 0) {
                        nextDiff.tableAutoIncrement = Math.floor(parsedAi);
                      }
                      updateDiff(nextDiff);
                    }}
                  >
                    {t('Stage Options')}
                  </S.Button>
                  <S.Button
                    variant="secondary"
                    size="xs"
                    disabled={!renameTableInput.trim() || renameTableInput.trim() === tab.table}
                    onClick={() => updateDiff({ ...diff, renameTableTo: renameTableInput.trim() })}
                  >
                    {t('Stage Rename')}
                  </S.Button>
                  {diff.renameTableTo && (
                    <S.Badge tone="warning" variant="soft" size="xs">
                      {`→ ${diff.renameTableTo}`}
                    </S.Badge>
                  )}
                </S.Stack>
              )}

              {/* Columns Table */}
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Stack
                  direction="row"
                  align="center"
                  gap={8}
                  layout={{ px: 10, py: 6, surface: 'subtle', border: 'bottom' }}
                >
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 28 }}>
                    #
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2, minWidth: 110 }}>
                    {t('Name')}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1.5, minWidth: 100 }}>
                    {t('Type')}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 78 }}>
                    {t('Nullable')}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1, minWidth: 80 }}>
                    {t('Default')}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1.5, minWidth: 100 }}>
                    {t('Comment')}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 96 }}>
                    Key
                  </S.Text>
                  {!readOnly && (
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 112 }}>
                      Actions
                    </S.Text>
                  )}
                </S.Stack>

                {structure.columns.map((col, idx) => {
                  const dropped = (diff.dropColumns ?? []).includes(col.name);
                  const renamed = (diff.renameColumns ?? []).find((r) => r.from === col.name);
                  const altered = (diff.alterColumns ?? []).find(
                    (a) => a.name === col.name || (renamed && a.name === renamed.to),
                  );
                  const isEditing = editingCol === col.name;

                  return (
                    <S.Stack
                      key={col.name}
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{
                        px: 10,
                        py: 7,
                        border: 'bottom',
                        surface: dropped
                          ? 'danger-soft'
                          : renamed || altered
                            ? 'warning-soft'
                            : 'transparent',
                        opacity: dropped ? 0.72 : 1,
                      }}
                    >
                      <S.Text variant="mono" size="xs" tone="muted" layout={{ width: 28 }}>
                        {String(idx + 1)}
                      </S.Text>

                      <S.Box layout={{ flex: 2, minWidth: 110 }}>
                        {isEditing ? (
                          <S.Input
                            size="xs"
                            value={editRename}
                            onChange={(val) => setEditRename(val)}
                          />
                        ) : renamed ? (
                          <S.Stack direction="row" align="center" gap={4} wrap>
                            <S.Text variant="mono" size="xs" tone="muted">
                              {col.name}
                            </S.Text>
                            <S.Text variant="mono" size="xs" tone="warning">
                              →
                            </S.Text>
                            <S.Text variant="mono" size="sm" weight="semibold">
                              {renamed.to}
                            </S.Text>
                          </S.Stack>
                        ) : (
                          <S.Text variant="mono" size="sm" weight="semibold" truncate>
                            {col.name}
                          </S.Text>
                        )}
                      </S.Box>

                      <S.Box layout={{ flex: 1.5, minWidth: 100 }}>
                        {isEditing ? (
                          <S.Input
                            size="xs"
                            value={editType}
                            onChange={(val) => setEditType(val)}
                          />
                        ) : (
                          <S.Badge tone="muted" variant="soft" size="xs">
                            {altered?.dataType ?? col.dataType}
                          </S.Badge>
                        )}
                      </S.Box>

                      <S.Box layout={{ width: 78 }}>
                        {isEditing ? (
                          <S.Checkbox
                            checked={editNullable}
                            label="NULL"
                            onChange={(checked) => setEditNullable(checked)}
                          />
                        ) : (
                          <S.Text
                            variant="mono"
                            size="xs"
                            tone={(altered?.nullable ?? col.nullable) ? 'muted' : 'default'}
                          >
                            {(altered?.nullable ?? col.nullable) ? 'NULL' : 'NOT NULL'}
                          </S.Text>
                        )}
                      </S.Box>

                      <S.Box layout={{ flex: 1, minWidth: 80 }}>
                        {isEditing ? (
                          <S.Input
                            size="xs"
                            value={editDefault}
                            placeholder="NULL"
                            onChange={(val) => setEditDefault(val)}
                          />
                        ) : (
                          <S.Text variant="mono" size="xs" tone="muted" truncate>
                            {(altered?.defaultValue !== undefined ? altered.defaultValue : col.defaultValue) ?? '—'}
                          </S.Text>
                        )}
                      </S.Box>

                      <S.Box layout={{ flex: 1.5, minWidth: 100 }}>
                        {isEditing ? (
                          <S.Input
                            size="xs"
                            value={session.family === 'sqlite' ? '' : editComment}
                            disabled={session.family === 'sqlite'}
                            placeholder={session.family === 'sqlite' ? t('Unsupported in SQLite') : t('Comment')}
                            onChange={(val) => setEditComment(val)}
                          />
                        ) : (
                          <S.Text variant="caption" size="xs" tone="muted" truncate>
                            {(altered?.comment ?? col.comment) || '—'}
                          </S.Text>
                        )}
                      </S.Box>

                      <S.Stack direction="row" align="center" gap={4} wrap layout={{ width: 96 }}>
                        {col.isPrimaryKey && (
                          <S.Badge tone="primary" variant="soft" size="xs">
                            PK
                          </S.Badge>
                        )}
                        {col.isAutoIncrement && (
                          <S.Badge tone="muted" variant="soft" size="xs">
                            AUTO
                          </S.Badge>
                        )}
                        {(altered?.unique ?? col.unique) && (
                          <S.Badge tone="muted" variant="soft" size="xs">
                            UQ
                          </S.Badge>
                        )}
                        {isEditing && (
                          <S.Checkbox
                            checked={editUnique}
                            label="UQ"
                            onChange={(checked) => setEditUnique(checked)}
                          />
                        )}
                      </S.Stack>

                      {!readOnly && (
                        <S.Stack direction="row" align="center" gap={4} layout={{ width: 112 }}>
                          {isEditing ? (
                            <>
                              <S.Button
                                variant="primary"
                                size="xs"
                                onClick={() => handleSaveColumnEdit(col.name)}
                              >
                                {t('Save')}
                              </S.Button>
                              <S.Button
                                variant="ghost"
                                size="xs"
                                onClick={() => setEditingCol(null)}
                              >
                                {t('Cancel')}
                              </S.Button>
                            </>
                          ) : (
                            <>
                              <S.Button
                                variant="ghost"
                                size="xs"
                                disabled={dropped}
                                onClick={() => {
                                  setEditingCol(col.name);
                                  setEditRename(renamed?.to ?? col.name);
                                  setEditType(altered?.dataType ?? col.dataType);
                                  setEditNullable(altered?.nullable ?? col.nullable);
                                  setEditUnique(Boolean(altered?.unique ?? col.unique));
                                  setEditDefault((altered?.defaultValue !== undefined ? altered.defaultValue : col.defaultValue) ?? '');
                                  setEditComment(altered?.comment ?? col.comment ?? '');
                                }}
                              >
                                {t('Edit')}
                              </S.Button>
                              <S.Button
                                variant={dropped ? 'secondary' : 'destructive'}
                                size="xs"
                                onClick={() => handleToggleDropColumn(col.name)}
                              >
                                {dropped ? t('Undo') : 'Drop'}
                              </S.Button>
                            </>
                          )}
                        </S.Stack>
                      )}
                    </S.Stack>
                  );
                })}

                {/* Staged Added Columns */}
                {(diff.addColumns ?? []).map((col, idx) => (
                  <S.Stack
                    key={`add-${idx}`}
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, border: 'bottom', surface: 'success-soft' }}
                  >
                    <S.Text variant="mono" size="xs" tone="success" weight="semibold" layout={{ width: 28 }}>
                      +
                    </S.Text>
                    <S.Text variant="mono" size="sm" weight="semibold" truncate layout={{ flex: 2, minWidth: 110 }}>
                      {col.name}
                    </S.Text>
                    <S.Box layout={{ flex: 1.5, minWidth: 100 }}>
                      <S.Badge tone="muted" variant="soft" size="xs">
                        {col.dataType}
                      </S.Badge>
                    </S.Box>
                    <S.Text variant="mono" size="xs" layout={{ width: 78 }}>
                      {col.nullable === false ? 'NOT NULL' : 'NULL'}
                    </S.Text>
                    <S.Text variant="mono" size="xs" tone="muted" truncate layout={{ flex: 1, minWidth: 80 }}>
                      {col.defaultValue ?? '—'}
                    </S.Text>
                    <S.Text variant="caption" size="xs" tone="muted" truncate layout={{ flex: 1.5, minWidth: 100 }}>
                      {col.comment || '—'}
                    </S.Text>
                    <S.Stack direction="row" align="center" gap={4} wrap layout={{ width: 96 }}>
                      <S.Badge tone="success" variant="soft" size="xs">
                        NEW
                      </S.Badge>
                      {col.unique && (
                        <S.Badge tone="muted" variant="soft" size="xs">
                          UQ
                        </S.Badge>
                      )}
                      {col.isAutoIncrement && (
                        <S.Badge tone="muted" variant="soft" size="xs">
                          AUTO
                        </S.Badge>
                      )}
                    </S.Stack>
                    {!readOnly && (
                      <S.Box layout={{ width: 112 }}>
                        <S.Button
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            updateDiff({
                              ...diff,
                              addColumns: (diff.addColumns ?? []).filter((_, i) => i !== idx),
                            })
                          }
                        >
                          Remove
                        </S.Button>
                      </S.Box>
                    )}
                  </S.Stack>
                ))}
              </S.Box>

              {/* Add Column Form */}
              {!readOnly && (
                <S.Stack
                  direction="col"
                  gap={8}
                  layout={{ p: 12, surface: 'subtle', border: 'all', radius: 'none' }}
                >
                  <S.Text variant="h3" size="sm" weight="semibold">
                    {t('Add Column')}
                  </S.Text>
                  <S.Stack direction="row" align="center" gap={8} wrap>
                    <S.Input
                      size="xs"
                      placeholder="column_name"
                      value={newColName}
                      onChange={(val) => setNewColName(val)}
                      onSubmit={handleStageAddColumn}
                      layout={{ width: 150 }}
                    />
                    <S.Input
                      size="xs"
                      placeholder="TEXT / INTEGER / VARCHAR(255)"
                      value={newColType}
                      onChange={(val) => setNewColType(val)}
                      onSubmit={handleStageAddColumn}
                      layout={{ width: 170 }}
                    />
                    <S.Input
                      size="xs"
                      placeholder={`${t('Default')} (optional)`}
                      value={newColDefault}
                      onChange={(val) => setNewColDefault(val)}
                      onSubmit={handleStageAddColumn}
                      layout={{ width: 140 }}
                    />
                    <S.Input
                      size="xs"
                      placeholder={session.family === 'sqlite' ? t('Unsupported in SQLite') : t('Comment')}
                      disabled={session.family === 'sqlite'}
                      value={session.family === 'sqlite' ? '' : newColComment}
                      onChange={(val) => setNewColComment(val)}
                      onSubmit={handleStageAddColumn}
                      layout={{ width: 160 }}
                    />
                    <S.Checkbox
                      checked={newColNullable}
                      label={t('Nullable')}
                      onChange={(checked) => setNewColNullable(checked)}
                    />
                    <S.Checkbox
                      checked={newColUnique}
                      label={t('Unique')}
                      onChange={(checked) => setNewColUnique(checked)}
                    />
                    <S.Checkbox
                      checked={newColAutoInc}
                      label={t('Auto Inc')}
                      onChange={(checked) => setNewColAutoInc(checked)}
                    />
                    <S.Button
                      variant="secondary"
                      size="sm"
                      disabled={!newColName.trim() || !newColType.trim()}
                      onClick={handleStageAddColumn}
                    >
                      <Icon name="plus" size={13} />
                      Stage
                    </S.Button>
                  </S.Stack>
                </S.Stack>
              )}
            </S.Stack>
          </S.ScrollArea>
        ) : tab.activeSubTab === 'indexes' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={12} layout={{ p: 12 }}>
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Stack
                  direction="row"
                  align="center"
                  gap={8}
                  layout={{ px: 10, py: 6, surface: 'subtle', border: 'bottom' }}
                >
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2 }}>
                    {t('Name')}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2 }}>
                    {t('Columns')}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 100 }}>
                    {t('Type')}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 80 }}>
                    {t('Unique')}
                  </S.Text>
                  {!readOnly && (
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 88 }}>
                      Actions
                    </S.Text>
                  )}
                </S.Stack>

                {structure.indexes.map((idx) => {
                  const dropped = (diff.dropIndexes ?? []).includes(idx.name);
                  return (
                    <S.Stack
                      key={idx.name}
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{
                        px: 10,
                        py: 7,
                        border: 'bottom',
                        surface: dropped ? 'danger-soft' : 'transparent',
                        opacity: dropped ? 0.72 : 1,
                      }}
                    >
                      <S.Stack direction="row" align="center" gap={6} layout={{ flex: 2, minWidth: 0 }}>
                        <S.Text variant="mono" size="sm" weight="semibold" truncate>
                          {idx.name}
                        </S.Text>
                        {idx.primary && (
                          <S.Badge tone="primary" variant="soft" size="xs">
                            PK
                          </S.Badge>
                        )}
                      </S.Stack>
                      <S.Text variant="mono" size="xs" truncate layout={{ flex: 2 }}>
                        {idx.columns.join(', ')}
                      </S.Text>
                      <S.Text variant="mono" size="xs" tone="muted" layout={{ width: 100 }}>
                        {idx.type || 'BTREE'}
                      </S.Text>
                      <S.Text variant="mono" size="xs" layout={{ width: 80 }}>
                        {idx.unique ? 'UNIQUE' : 'No'}
                      </S.Text>
                      {!readOnly && (
                        <S.Box layout={{ width: 88 }}>
                          {!idx.primary && (
                            <S.Button
                              variant={dropped ? 'secondary' : 'destructive'}
                              size="xs"
                              onClick={() => handleToggleDropIndex(idx.name)}
                            >
                              {dropped ? t('Undo') : 'Drop'}
                            </S.Button>
                          )}
                        </S.Box>
                      )}
                    </S.Stack>
                  );
                })}

                {(diff.addIndexes ?? []).map((idx, i) => (
                  <S.Stack
                    key={`new-idx-${i}`}
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, border: 'bottom', surface: 'success-soft' }}
                  >
                    <S.Stack direction="row" align="center" gap={6} layout={{ flex: 2, minWidth: 0 }}>
                      <S.Text variant="mono" size="sm" weight="semibold" truncate>
                        {idx.name}
                      </S.Text>
                      <S.Badge tone="success" variant="soft" size="xs">
                        NEW
                      </S.Badge>
                    </S.Stack>
                    <S.Text variant="mono" size="xs" truncate layout={{ flex: 2 }}>
                      {idx.columns.join(', ')}
                    </S.Text>
                    <S.Text variant="mono" size="xs" layout={{ width: 100 }}>
                      INDEX
                    </S.Text>
                    <S.Text variant="mono" size="xs" layout={{ width: 80 }}>
                      {idx.unique ? 'UNIQUE' : 'No'}
                    </S.Text>
                    {!readOnly && (
                      <S.Box layout={{ width: 88 }}>
                        <S.Button
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            updateDiff({
                              ...diff,
                              addIndexes: (diff.addIndexes ?? []).filter((_, j) => j !== i),
                            })
                          }
                        >
                          Remove
                        </S.Button>
                      </S.Box>
                    )}
                  </S.Stack>
                ))}
              </S.Box>

              {!readOnly && (
                <S.Stack
                  direction="col"
                  gap={8}
                  layout={{ p: 12, surface: 'subtle', border: 'all', radius: 'none' }}
                >
                  <S.Text variant="h3" size="sm" weight="semibold">
                    {t('Add Index')}
                  </S.Text>
                  <S.Stack direction="row" align="center" gap={8} wrap>
                    <S.Input
                      size="xs"
                      placeholder={`idx_${tab.table}_col`}
                      value={newIdxName}
                      onChange={(val) => setNewIdxName(val)}
                      onSubmit={handleStageAddIndex}
                      layout={{ width: 180 }}
                    />
                    <S.Input
                      size="xs"
                      placeholder="col1, col2"
                      value={newIdxCols}
                      onChange={(val) => setNewIdxCols(val)}
                      onSubmit={handleStageAddIndex}
                      layout={{ width: 200 }}
                    />
                    <S.Checkbox
                      checked={newIdxUnique}
                      label={t('Unique')}
                      onChange={(checked) => setNewIdxUnique(checked)}
                    />
                    <S.Button
                      variant="secondary"
                      size="sm"
                      disabled={!newIdxName.trim() || !newIdxCols.trim()}
                      onClick={handleStageAddIndex}
                    >
                      <Icon name="plus" size={13} />
                      Stage
                    </S.Button>
                  </S.Stack>
                </S.Stack>
              )}
            </S.Stack>
          </S.ScrollArea>
        ) : tab.activeSubTab === 'fks' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={12} layout={{ p: 12 }}>
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Stack
                  direction="row"
                  align="center"
                  gap={8}
                  layout={{ px: 10, py: 6, surface: 'subtle', border: 'bottom' }}
                >
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1.8 }}>
                    Constraint
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1.5 }}>
                    {t('Columns')}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2 }}>
                    References
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 100 }}>
                    ON UPDATE
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 100 }}>
                    ON DELETE
                  </S.Text>
                  {!readOnly && (
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 88 }}>
                      Actions
                    </S.Text>
                  )}
                </S.Stack>

                {structure.foreignKeys.map((fk) => {
                  const dropped = (diff.dropForeignKeys ?? []).includes(fk.name);
                  return (
                    <S.Stack
                      key={fk.name}
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{
                        px: 10,
                        py: 7,
                        border: 'bottom',
                        surface: dropped ? 'danger-soft' : 'transparent',
                        opacity: dropped ? 0.72 : 1,
                      }}
                    >
                      <S.Text variant="mono" size="sm" weight="semibold" truncate layout={{ flex: 1.8 }}>
                        {fk.name}
                      </S.Text>
                      <S.Text variant="mono" size="xs" truncate layout={{ flex: 1.5 }}>
                        {fk.columns.join(', ')}
                      </S.Text>
                      <S.Text variant="mono" size="xs" truncate layout={{ flex: 2 }}>
                        {`${fk.referencedTable}(${fk.referencedColumns.join(', ')})`}
                      </S.Text>
                      <S.Text variant="mono" size="xs" tone="muted" layout={{ width: 100 }}>
                        {fk.onUpdate || 'NO ACTION'}
                      </S.Text>
                      <S.Text variant="mono" size="xs" tone="muted" layout={{ width: 100 }}>
                        {fk.onDelete || 'NO ACTION'}
                      </S.Text>
                      {!readOnly && (
                        <S.Box layout={{ width: 88 }}>
                          <S.Button
                            variant={dropped ? 'secondary' : 'destructive'}
                            size="xs"
                            onClick={() => handleToggleDropFk(fk.name)}
                          >
                            {dropped ? t('Undo') : 'Drop'}
                          </S.Button>
                        </S.Box>
                      )}
                    </S.Stack>
                  );
                })}

                {(diff.addForeignKeys ?? []).map((fk, i) => (
                  <S.Stack
                    key={`new-fk-${i}`}
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, border: 'bottom', surface: 'success-soft' }}
                  >
                    <S.Stack direction="row" align="center" gap={6} layout={{ flex: 1.8, minWidth: 0 }}>
                      <S.Text variant="mono" size="sm" weight="semibold" truncate>
                        {fk.name || `fk_${i + 1}`}
                      </S.Text>
                      <S.Badge tone="success" variant="soft" size="xs">
                        NEW
                      </S.Badge>
                    </S.Stack>
                    <S.Text variant="mono" size="xs" truncate layout={{ flex: 1.5 }}>
                      {fk.columns.join(', ')}
                    </S.Text>
                    <S.Text variant="mono" size="xs" truncate layout={{ flex: 2 }}>
                      {`${fk.referencedTable}(${fk.referencedColumns.join(', ')})`}
                    </S.Text>
                    <S.Text variant="mono" size="xs" layout={{ width: 100 }}>
                      {fk.onUpdate || 'NO ACTION'}
                    </S.Text>
                    <S.Text variant="mono" size="xs" layout={{ width: 100 }}>
                      {fk.onDelete || 'NO ACTION'}
                    </S.Text>
                    {!readOnly && (
                      <S.Box layout={{ width: 88 }}>
                        <S.Button
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            updateDiff({
                              ...diff,
                              addForeignKeys: (diff.addForeignKeys ?? []).filter((_, j) => j !== i),
                            })
                          }
                        >
                          Remove
                        </S.Button>
                      </S.Box>
                    )}
                  </S.Stack>
                ))}

                {structure.foreignKeys.length === 0 && (diff.addForeignKeys ?? []).length === 0 && (
                  <S.Box layout={{ p: 16 }}>
                    <S.Text variant="caption" tone="muted" size="sm">
                      No foreign keys defined on this table.
                    </S.Text>
                  </S.Box>
                )}
              </S.Box>

              {!readOnly && (
                <S.Stack
                  direction="col"
                  gap={8}
                  layout={{ p: 12, surface: 'subtle', border: 'all', radius: 'none' }}
                >
                  <S.Text variant="h3" size="sm" weight="semibold">
                    {t('Add Foreign Key')}
                  </S.Text>
                  <S.Stack direction="row" align="center" gap={8} wrap>
                    <S.Input
                      size="xs"
                      placeholder={`fk_${tab.table}_ref`}
                      value={newFkName}
                      onChange={(val) => setNewFkName(val)}
                      onSubmit={handleStageAddFk}
                      layout={{ width: 150 }}
                    />
                    <S.Input
                      size="xs"
                      placeholder="column (e.g. user_id)"
                      value={newFkCols}
                      onChange={(val) => setNewFkCols(val)}
                      onSubmit={handleStageAddFk}
                      layout={{ width: 160 }}
                    />
                    <S.Input
                      size="xs"
                      placeholder="ref_table"
                      value={newFkRefTable}
                      onChange={(val) => setNewFkRefTable(val)}
                      onSubmit={handleStageAddFk}
                      layout={{ width: 130 }}
                    />
                    <S.Input
                      size="xs"
                      placeholder="ref_col"
                      value={newFkRefCols}
                      onChange={(val) => setNewFkRefCols(val)}
                      onSubmit={handleStageAddFk}
                      layout={{ width: 96 }}
                    />
                    <S.Select
                      size="xs"
                      value={newFkOnDelete}
                      options={FK_ACTIONS.map((a) => ({ value: a, label: `DEL: ${a}` }))}
                      onChange={(val) => setNewFkOnDelete(val)}
                    />
                    <S.Select
                      size="xs"
                      value={newFkOnUpdate}
                      options={FK_ACTIONS.map((a) => ({ value: a, label: `UPD: ${a}` }))}
                      onChange={(val) => setNewFkOnUpdate(val)}
                    />
                    <S.Button
                      variant="secondary"
                      size="sm"
                      disabled={!newFkCols.trim() || !newFkRefTable.trim() || !newFkRefCols.trim()}
                      onClick={handleStageAddFk}
                    >
                      <Icon name="plus" size={13} />
                      Stage
                    </S.Button>
                  </S.Stack>
                </S.Stack>
              )}
            </S.Stack>
          </S.ScrollArea>
        ) : tab.activeSubTab === 'checks' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={12} layout={{ p: 12 }}>
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Stack
                  direction="row"
                  align="center"
                  gap={8}
                  layout={{ px: 10, py: 6, surface: 'subtle', border: 'bottom' }}
                >
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1.5 }}>
                    {t('Name')}
                  </S.Text>
                  <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 3 }}>
                    {t('Expression')}
                  </S.Text>
                  {!readOnly && (
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 88 }}>
                      Actions
                    </S.Text>
                  )}
                </S.Stack>

                {(structure.checkConstraints ?? []).map((chk, idx) => {
                  const duplicateName =
                    (structure.checkConstraints ?? []).filter((c) => c.name === chk.name).length > 1;
                  const dropped = !duplicateName && (diff.dropCheckConstraints ?? []).includes(chk.name);
                  return (
                    <S.Stack
                      key={`${chk.name}-${idx}`}
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{
                        px: 10,
                        py: 7,
                        border: 'bottom',
                        surface: dropped ? 'danger-soft' : 'transparent',
                        opacity: dropped ? 0.72 : 1,
                      }}
                    >
                      <S.Text variant="mono" size="sm" weight="semibold" truncate layout={{ flex: 1.5 }}>
                        {chk.name}
                      </S.Text>
                      <S.Text variant="mono" size="xs" selectable layout={{ flex: 3 }}>
                        {chk.expression}
                      </S.Text>
                      {!readOnly && (
                        <S.Box layout={{ width: 88 }}>
                          <S.Button
                            variant={dropped ? 'secondary' : 'destructive'}
                            size="xs"
                            disabled={duplicateName}
                            title={
                              duplicateName
                                ? 'Multiple CHECK constraints share this name; edit the table DDL explicitly.'
                                : undefined
                            }
                            onClick={() => handleToggleDropCheck(chk.name)}
                          >
                            {dropped ? t('Undo') : 'Drop'}
                          </S.Button>
                        </S.Box>
                      )}
                    </S.Stack>
                  );
                })}

                {(diff.addCheckConstraints ?? []).map((chk, i) => (
                  <S.Stack
                    key={`new-chk-${i}`}
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, border: 'bottom', surface: 'success-soft' }}
                  >
                    <S.Stack direction="row" align="center" gap={6} layout={{ flex: 1.5, minWidth: 0 }}>
                      <S.Text variant="mono" size="sm" weight="semibold" truncate>
                        {chk.name || `chk_${i + 1}`}
                      </S.Text>
                      <S.Badge tone="success" variant="soft" size="xs">
                        NEW
                      </S.Badge>
                    </S.Stack>
                    <S.Text variant="mono" size="xs" selectable layout={{ flex: 3 }}>
                      {chk.expression}
                    </S.Text>
                    {!readOnly && (
                      <S.Box layout={{ width: 88 }}>
                        <S.Button
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            updateDiff({
                              ...diff,
                              addCheckConstraints: (diff.addCheckConstraints ?? []).filter((_, j) => j !== i),
                            })
                          }
                        >
                          Remove
                        </S.Button>
                      </S.Box>
                    )}
                  </S.Stack>
                ))}

                {(structure.checkConstraints ?? []).length === 0 && (diff.addCheckConstraints ?? []).length === 0 && (
                  <S.Box layout={{ p: 16 }}>
                    <S.Text variant="caption" tone="muted" size="sm">
                      No CHECK constraints defined on this table.
                    </S.Text>
                  </S.Box>
                )}
              </S.Box>

              {!readOnly && (
                <S.Stack
                  direction="col"
                  gap={8}
                  layout={{ p: 12, surface: 'subtle', border: 'all', radius: 'none' }}
                >
                  <S.Text variant="h3" size="sm" weight="semibold">
                    {t('Add Check')}
                  </S.Text>
                  <S.Stack direction="row" align="center" gap={8} wrap>
                    <S.Input
                      size="xs"
                      placeholder={`chk_${tab.table}_rule`}
                      value={newCheckName}
                      onChange={(val) => setNewCheckName(val)}
                      onSubmit={handleStageAddCheck}
                      layout={{ width: 180 }}
                    />
                    <S.Input
                      size="xs"
                      placeholder="amount >= 0"
                      value={newCheckExpr}
                      onChange={(val) => setNewCheckExpr(val)}
                      onSubmit={handleStageAddCheck}
                      layout={{ flex: 1, minWidth: 200 }}
                    />
                    <S.Button
                      variant="secondary"
                      size="sm"
                      disabled={!newCheckExpr.trim()}
                      onClick={handleStageAddCheck}
                    >
                      <Icon name="plus" size={13} />
                      Stage
                    </S.Button>
                  </S.Stack>
                </S.Stack>
              )}
            </S.Stack>
          </S.ScrollArea>
        ) : tab.activeSubTab === 'triggers' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={12} layout={{ p: 12 }}>
              {tab.triggers.length === 0 ? (
                <EmptyBox icon="file-code" title="No triggers on this table." />
              ) : (
                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                  <S.Table
                    compact
                    striped
                    columns={[
                      { key: 'name', label: 'Trigger' },
                      { key: 'timing', label: 'Timing' },
                      { key: 'event', label: 'Event' },
                      { key: 'definition', label: 'Definition' },
                    ]}
                    rows={tab.triggers.map((tr) => ({
                      name: tr.name,
                      timing: tr.timing || '—',
                      event: tr.event || '—',
                      definition: tr.definition || '—',
                    }))}
                  />
                </S.Box>
              )}
            </S.Stack>
          </S.ScrollArea>
        ) : tab.activeSubTab === 'partitions' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={12} layout={{ p: 12 }}>
              {partitions.length === 0 ? (
                <EmptyBox icon="table" title={t('No partitions defined on this table.')} />
              ) : (
                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                  <S.Table
                    compact
                    striped
                    columns={[
                      { key: 'partition', label: t('Partition') },
                      { key: 'method', label: t('Method') },
                      { key: 'bound', label: t('Expression / Bound') },
                      { key: 'rows', label: t('Rows') },
                      { key: 'size', label: t('Size') },
                    ]}
                    rows={partitions.map((p) => ({
                      partition: `${p.name}${p.subpartitionName ? ` / ${p.subpartitionName}` : ''}`,
                      method: p.method || '—',
                      bound: p.bound || p.expression || '—',
                      rows: p.rowCountEstimate != null ? String(p.rowCountEstimate) : '—',
                      size: p.sizeBytes != null ? `${Math.round(p.sizeBytes / 1024)} KB` : '—',
                    }))}
                  />
                </S.Box>
              )}
            </S.Stack>
          </S.ScrollArea>
        ) : (
          <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
            <S.CodeEditor
              value={structure.createDdl || '-- DDL not available'}
              language={engineToMonacoLanguage(session.connection.engine)}
              readOnly
              wordWrap="on"
              layout={{ flex: 1, minHeight: 240 }}
              onShortcut={onShortcut}
            />
          </S.Stack>
        )}

        {/* Pending ALTER DDL Bar */}
        {pending && !readOnly && (
          <S.Stack
            direction="row"
            align="center"
            gap={10}
            layout={{
              px: 14,
              py: 8,
              flexShrink: 0,
              surface: 'warning-soft',
              border: 'top',
            }}
          >
            <StatusDot tone="warning" size={8} />
            <S.Text variant="body" size="sm" weight="semibold">
              {t('Staged ALTER changes')}
            </S.Text>
            <Spacer />
            <S.Stack direction="row" align="center" gap={6}>
              <S.Button
                variant="secondary"
                size="sm"
                onClick={() => onPreviewAlter(diff)}
              >
                <Icon name="file-code" size={13} />
                {t('Preview ALTER DDL')}
              </S.Button>
              <S.Button
                variant="ghost"
                size="sm"
                onClick={() => updateDiff({})}
              >
                {t('Discard')}
              </S.Button>
              <S.Button
                variant="primary"
                size="sm"
                disabled={tab.applying}
                loading={tab.applying}
                onClick={() => onApplyAlter(diff)}
              >
                {t('Apply Changes')}
              </S.Button>
            </S.Stack>
          </S.Stack>
        )}
      </S.Stack>
    </S.Stack>
  );
}
