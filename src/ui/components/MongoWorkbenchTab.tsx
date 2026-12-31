/**
 * MongoDB Specialist Workbench Tab (SDK v2 Semantic):
 * - Sub-tabs: Documents | Indexes | Schema Analyzer | Validation | GridFS | runCommand | Users | Manage
 * - EJSON-aware Filter / Sort / Projection / Pipeline & Insert / Replace / Delete
 * - Pagination (Prev / Next / Skip / Limit)
 * - Table (S.DataGrid with selected row action bar + double-click inline EJSON edit), Tree, JSON views
 * - Visual Aggregation Pipeline editor (S.CodeEditor + quick stage presets)
 * - Read-Only Safe Mode enforcement
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type {
  PluginDataGridColumn,
  PluginWorkbenchShortcut,
} from '@netcatty/plugin-sdk/semantic';
import React, { useMemo, useState } from 'react';
import { Icon } from '../../Icon';
import {
  parseMongoBulkDocuments,
  parseMongoEjson,
  stringifyMongoEjson,
  summarizeMongoExplain,
  type MongoExplainStageNode,
  type MongoExplainSummary,
  type MongoGridFsFileInfo,
  type MongoUserEntry,
} from '../../drivers/mongoDriver';
import type { MongoDocument, MongoDriver } from '../../drivers/types';
import { formatBytes } from '../i18n';
import {
  CodeBlock,
  EmptyBox,
  FormField,
  SectionHeader,
  Spacer,
  StatusBanner,
  Toolbar,
} from '../semanticKit';
import type { MongoWorkbenchTabState } from '../types';

type ExtendedMongoDriver = MongoDriver & {
  cloneCollection?: (database: string, fromName: string, toName: string) => Promise<void>;
  createDatabase?: (database: string, initialCollection?: string) => Promise<void>;
  listGridFsFiles?: (database: string, bucket: string, limit?: number) => Promise<MongoGridFsFileInfo[]>;
  readGridFsFilePreview?: (
    database: string,
    bucket: string,
    fileId: unknown,
    maxChunks?: number,
  ) => Promise<{ bytesLength: number; truncated: boolean; textPreview: string }>;
  insertMany?: (
    database: string,
    collection: string,
    documents: MongoDocument[],
    ordered?: boolean,
  ) => Promise<{ insertedCount: number }>;
  createUser?: (
    database: string,
    user: string,
    pwd: string,
    roles: Array<{ role: string; db: string }>,
  ) => Promise<void>;
  dropUser?: (database: string, user: string) => Promise<void>;
};

type ExtraMongoSubTab = 'validation' | 'gridfs' | 'console' | 'users' | 'manage';

function ExplainTreeBranch({ node, depth = 0 }: { node: MongoExplainStageNode; depth?: number }) {
  return (
    <S.Stack direction="col" gap={4} layout={{ pl: depth * 16, pt: 3 }}>
      <S.Stack direction="row" align="center" gap={6} wrap>
        <S.Badge tone={node.stage === 'COLLSCAN' ? 'warning' : 'primary'} variant="soft" size="xs">
          {node.stage}
        </S.Badge>
        {node.indexName && (
          <S.Text variant="mono" size="xs" tone="muted">
            {`index: ${node.indexName}`}
          </S.Text>
        )}
        {node.nReturned !== undefined && (
          <S.Text variant="mono" size="xs" tone="muted">
            {`nReturned: ${node.nReturned}`}
          </S.Text>
        )}
        {node.executionTimeMillisEstimate !== undefined && (
          <S.Text variant="mono" size="xs" tone="muted">
            {`est: ${node.executionTimeMillisEstimate}ms`}
          </S.Text>
        )}
      </S.Stack>
      {node.children.map((ch, idx) => (
        <ExplainTreeBranch key={`${ch.stage}-${idx}`} node={ch} depth={depth + 1} />
      ))}
    </S.Stack>
  );
}

export interface MongoWorkbenchTabProps {
  tab: MongoWorkbenchTabState;
  driver: MongoDriver;
  readOnly?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onUpdateTab: (patch: Partial<MongoWorkbenchTabState>) => void;
  onRun: (opts?: { skip?: number }) => Promise<void>;
  onReloadIndexes: () => Promise<void>;
  onAnalyzeSchema: () => Promise<void>;
  onPinToBi?: (payload: {
    title: string;
    collection: string;
    pipelineJson: string;
    documents: MongoDocument[];
    executionMs: number;
  }) => void;
  onCopyText?: (text: string, label: string) => void;
  onNotify: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
  onShortcut?: (detail: { shortcut: PluginWorkbenchShortcut }) => void;
}

const AGG_STAGE_PRESETS: Array<{ label: string; stage: Record<string, unknown> }> = [
  { label: '+$match', stage: { $match: { status: 'active' } } },
  { label: '+$group', stage: { $group: { _id: '$category', count: { $sum: 1 } } } },
  { label: '+$sort', stage: { $sort: { count: -1 } } },
  { label: '+$project', stage: { $project: { _id: 1 } } },
  { label: '+$limit', stage: { $limit: 20 } },
];

function TreeValueNode({ name, value, depth = 0 }: { name: string; value: unknown; depth?: number }) {
  const [open, setOpen] = useState(depth < 2);
  const isObj = value !== null && typeof value === 'object' && !(value instanceof Date);
  const isArr = Array.isArray(value);

  if (!isObj) {
    const tone: 'muted' | 'primary' | 'warning' | 'success' =
      value === null
        ? 'muted'
        : typeof value === 'number'
          ? 'primary'
          : typeof value === 'boolean'
            ? 'warning'
            : 'success';
    const display =
      value === null
        ? 'null'
        : value instanceof Date
          ? `ISODate("${value.toISOString()}")`
          : typeof value === 'string'
            ? `"${value}"`
            : String(value);
    return (
      <S.Stack direction="row" align="baseline" gap={6} layout={{ pl: depth * 16, py: 1 }}>
        <S.Text variant="mono" size="xs" weight="semibold">
          {`${name}:`}
        </S.Text>
        <S.Text variant="mono" size="xs" tone={tone} selectable>
          {display}
        </S.Text>
      </S.Stack>
    );
  }

  const entries = isArr
    ? (value as unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);

  return (
    <S.Stack direction="col" gap={1}>
      <S.Button
        variant="ghost"
        size="xs"
        layout={{ pl: depth * 16 }}
        onClick={() => setOpen((v) => !v)}
      >
        <S.Stack direction="row" align="center" gap={5}>
          <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
          <S.Text variant="mono" size="xs" weight="semibold">
            {name}
          </S.Text>
          <S.Text variant="mono" size="xs" tone="muted">
            {isArr ? `[${entries.length}]` : `{${entries.length}}`}
          </S.Text>
        </S.Stack>
      </S.Button>
      {open &&
        entries.map(([k, v]) => <TreeValueNode key={k} name={k} value={v} depth={depth + 1} />)}
    </S.Stack>
  );
}

const VALIDATION_LEVEL_OPTIONS = [
  { value: 'strict', label: 'strict' },
  { value: 'moderate', label: 'moderate' },
  { value: 'off', label: 'off' },
];

const VALIDATION_ACTION_OPTIONS = [
  { value: 'error', label: 'error' },
  { value: 'warn', label: 'warn' },
];

const USER_ROLE_OPTIONS = [
  { value: 'read', label: 'read' },
  { value: 'readWrite', label: 'readWrite' },
  { value: 'dbAdmin', label: 'dbAdmin' },
  { value: 'dbOwner', label: 'dbOwner' },
  { value: 'userAdmin', label: 'userAdmin' },
];

export function MongoWorkbenchTab({
  tab,
  driver,
  readOnly = false,
  t,
  onUpdateTab,
  onRun,
  onReloadIndexes,
  onAnalyzeSchema,
  onPinToBi,
  onCopyText,
  onNotify,
  onShortcut,
}: MongoWorkbenchTabProps) {
  const [showInsert, setShowInsert] = useState(false);
  const [insertJson, setInsertJson] = useState('{\n  "name": "example"\n}');
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editJson, setEditJson] = useState('');
  const [newIdxKeyJson, setNewIdxKeyJson] = useState('{ "createdAt": -1 }');
  const [newIdxName, setNewIdxName] = useState('');
  const [newIdxUnique, setNewIdxUnique] = useState(false);
  const [busy, setBusy] = useState(false);

  // Wave C MongoDB specialist states
  const extDriver = driver as ExtendedMongoDriver;
  const [extraSubTab, setExtraSubTab] = useState<ExtraMongoSubTab | null>(null);

  // Explain Query
  const [explainSummary, setExplainSummary] = useState<MongoExplainSummary | null>(null);
  const [explainShowRaw, setExplainShowRaw] = useState(false);

  // Distinct Values inspector
  const [showDistinct, setShowDistinct] = useState(false);
  const [distinctField, setDistinctField] = useState('_id');
  const [distinctResult, setDistinctResult] = useState<unknown[] | null>(null);

  // Bulk Import / Export
  const [showBulkImport, setShowBulkImport] = useState(false);
  const [bulkImportText, setBulkImportText] = useState('[\n  { "name": "doc1" },\n  { "name": "doc2" }\n]');

  // Validation Rules
  const [validatorJson, setValidatorJson] = useState('{}');
  const [validationLevel, setValidationLevel] = useState('strict');
  const [validationAction, setValidationAction] = useState('error');
  const [validationLoaded, setValidationLoaded] = useState(false);

  // GridFS Buckets Browser
  const [gridBuckets, setGridBuckets] = useState<Array<{ name: string; filesCount?: number; totalBytes?: number }>>([]);
  const [selectedBucket, setSelectedBucket] = useState<string | null>(null);
  const [gridFiles, setGridFiles] = useState<MongoGridFsFileInfo[]>([]);
  const [gridPreview, setGridPreview] = useState<{
    filename: string;
    bytesLength: number;
    truncated: boolean;
    textPreview: string;
  } | null>(null);

  // Raw runCommand Console
  const [cmdDb, setCmdDb] = useState(tab.database);
  const [cmdJson, setCmdJson] = useState('{\n  "ping": 1\n}');
  const [cmdOutput, setCmdOutput] = useState<string>('');

  // Users Admin
  const [usersList, setUsersList] = useState<MongoUserEntry[]>([]);
  const [newUserName, setNewUserName] = useState('');
  const [newUserPwd, setNewUserPwd] = useState('');
  const [newUserRole, setNewUserRole] = useState('readWrite');
  const [confirmDropUser, setConfirmDropUser] = useState<string | null>(null);

  // Manage (Rename / Clone Collection, Create / Drop Database)
  const [renameTo, setRenameTo] = useState(`${tab.collection}_renamed`);
  const [renameDropTarget, setRenameDropTarget] = useState(false);
  const [cloneTo, setCloneTo] = useState(`${tab.collection}_copy`);
  const [newDbName, setNewDbName] = useState('');
  const [newDbColl, setNewDbColl] = useState('init');
  const [dropDbConfirmText, setDropDbConfirmText] = useState('');

  const activeSubTab: 'documents' | 'indexes' | 'schema' | ExtraMongoSubTab =
    extraSubTab ?? tab.activeSubTab;

  const handleExplainQuery = async () => {
    if (!driver.explainQuery) return;
    setBusy(true);
    try {
      const filter = parseMongoEjson<MongoDocument>(tab.filterJson);
      const sort = parseMongoEjson<MongoDocument>(tab.sortJson);
      const raw = await driver.explainQuery(tab.database, tab.collection, filter, sort);
      setExplainSummary(summarizeMongoExplain(raw));
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRunDistinct = async () => {
    if (!driver.distinctValues || !distinctField.trim()) return;
    setBusy(true);
    try {
      const filter = parseMongoEjson<MongoDocument>(tab.filterJson);
      const vals = await driver.distinctValues(tab.database, tab.collection, distinctField.trim(), filter);
      setDistinctResult(vals);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBulkImport = async () => {
    if (readOnly) {
      onNotify('warning', t('Read-only connection: write operation blocked'));
      return;
    }
    setBusy(true);
    try {
      const docs = parseMongoBulkDocuments(bulkImportText);
      if (docs.length === 0) {
        onNotify('warning', 'No documents found in import payload.');
        return;
      }
      if (extDriver.insertMany) {
        const res = await extDriver.insertMany(tab.database, tab.collection, docs, false);
        onNotify('success', `Imported ${res.insertedCount} document(s)`);
      } else {
        for (const doc of docs) {
          await driver.insertOne(tab.database, tab.collection, doc);
        }
        onNotify('success', `Imported ${docs.length} document(s)`);
      }
      setShowBulkImport(false);
      await onRun();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadValidation = async () => {
    if (!driver.getCollectionValidation) return;
    setBusy(true);
    try {
      const res = await driver.getCollectionValidation(tab.database, tab.collection);
      setValidatorJson(stringifyMongoEjson(res.validator ?? {}, true));
      setValidationLevel(res.validationLevel || 'strict');
      setValidationAction(res.validationAction || 'error');
      setValidationLoaded(true);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const saveValidation = async () => {
    if (readOnly || !driver.setCollectionValidation) return;
    setBusy(true);
    try {
      const validator = parseMongoEjson<MongoDocument>(validatorJson);
      await driver.setCollectionValidation(tab.database, tab.collection, {
        validator,
        validationLevel,
        validationAction,
      });
      onNotify('success', 'Updated collection validation rules');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadGridFsBuckets = async () => {
    if (!driver.listGridFsBuckets) return;
    setBusy(true);
    try {
      const list = await driver.listGridFsBuckets(tab.database);
      setGridBuckets(list);
      if (list.length > 0 && !selectedBucket) {
        await loadGridFsFiles(list[0].name);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadGridFsFiles = async (bucket: string) => {
    setSelectedBucket(bucket);
    setGridPreview(null);
    if (!extDriver.listGridFsFiles) return;
    try {
      setGridFiles(await extDriver.listGridFsFiles(tab.database, bucket, 100));
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handlePreviewGridFile = async (file: MongoGridFsFileInfo) => {
    if (!selectedBucket || !extDriver.readGridFsFilePreview) return;
    setBusy(true);
    try {
      const preview = await extDriver.readGridFsFilePreview(tab.database, selectedBucket, file._id, 4);
      setGridPreview({ filename: file.filename, ...preview });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRunRawCommand = async () => {
    if (readOnly) {
      onNotify('warning', t('Read-only connection: write operation blocked'));
      return;
    }
    setBusy(true);
    try {
      const cmd = parseMongoEjson<MongoDocument>(cmdJson);
      const res = await driver.runCommand(cmdDb.trim() || tab.database, cmd);
      setCmdOutput(stringifyMongoEjson(res, true));
    } catch (err) {
      setCmdOutput(err instanceof Error ? err.message : String(err));
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const loadUsers = async () => {
    if (!driver.listUsers) return;
    setBusy(true);
    try {
      setUsersList(await driver.listUsers(tab.database));
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateUser = async () => {
    if (!extDriver.createUser || !newUserName.trim() || !newUserPwd) return;
    setBusy(true);
    try {
      await extDriver.createUser(tab.database, newUserName.trim(), newUserPwd, [
        { role: newUserRole, db: tab.database },
      ]);
      const created = newUserName.trim();
      setNewUserName('');
      setNewUserPwd('');
      onNotify('success', `Created user ${created}`);
      await loadUsers();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const tableColumns: PluginDataGridColumn[] = useMemo(() => {
    const keys = new Set<string>();
    for (const doc of tab.documents) {
      for (const k of Object.keys(doc)) keys.add(k);
    }
    return Array.from(keys).map((name) => ({
      name,
      primaryKey: name === '_id',
      sortable: false,
    }));
  }, [tab.documents]);

  const jsonAllText = useMemo(
    () => stringifyMongoEjson(tab.documents, true),
    [tab.documents],
  );

  const selectedDoc =
    tab.selectedDocIndex !== null ? tab.documents[tab.selectedDocIndex] ?? null : null;

  const currentPage = Math.floor(tab.skip / Math.max(1, tab.limit)) + 1;
  const totalPages = Math.max(1, Math.ceil(tab.totalCount / Math.max(1, tab.limit)));

  const handleAppendStage = (stage: Record<string, unknown>) => {
    try {
      const parsed = tab.pipelineJson.trim() ? JSON.parse(tab.pipelineJson) : [];
      const arr = Array.isArray(parsed) ? [...parsed, stage] : [stage];
      onUpdateTab({ pipelineJson: JSON.stringify(arr, null, 2) });
    } catch {
      onUpdateTab({ pipelineJson: JSON.stringify([stage], null, 2) });
    }
  };

  const handleInsertDoc = async () => {
    if (readOnly) {
      onNotify('warning', t('Read-only connection: write operation blocked'));
      return;
    }
    setBusy(true);
    try {
      const parsed = parseMongoEjson<MongoDocument>(insertJson);
      await driver.insertOne(tab.database, tab.collection, parsed);
      setShowInsert(false);
      onNotify('success', 'Inserted document');
      await onRun();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEditDoc = async (origDoc: MongoDocument) => {
    if (readOnly) {
      onNotify('warning', t('Read-only connection: write operation blocked'));
      return;
    }
    setBusy(true);
    try {
      const parsed = parseMongoEjson<MongoDocument>(editJson);
      await driver.replaceOne(tab.database, tab.collection, { _id: origDoc._id }, parsed);
      setEditingIndex(null);
      onNotify('success', 'Updated document');
      await onRun();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteDoc = async (doc: MongoDocument) => {
    if (readOnly) {
      onNotify('warning', t('Read-only connection: write operation blocked'));
      return;
    }
    setBusy(true);
    try {
      await driver.deleteOne(tab.database, tab.collection, { _id: doc._id });
      onUpdateTab({ selectedDocIndex: null });
      onNotify('success', 'Deleted document');
      await onRun();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateIndex = async () => {
    if (readOnly) {
      onNotify('warning', t('Read-only connection: write operation blocked'));
      return;
    }
    setBusy(true);
    try {
      const key = parseMongoEjson<Record<string, number | string>>(newIdxKeyJson);
      await driver.createIndexes(tab.database, tab.collection, [
        {
          key,
          name: newIdxName.trim() || undefined,
          unique: newIdxUnique,
        },
      ]);
      setNewIdxName('');
      onNotify('success', 'Created index');
      await onReloadIndexes();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <S.Stack direction="col" layout={{ flex: 1, height: '100%', minHeight: 0, surface: 'background' }}>
      {/* Top Bar */}
      <Toolbar wrap px={10} py={6} gap={8}>
        <S.Badge tone="primary" variant="soft" size="sm">
          {`${tab.database}.${tab.collection}`}
        </S.Badge>

        <S.Stack
          direction="row"
          align="center"
          gap={2}
          wrap
          layout={{ p: 2, surface: 'muted', border: 'all', radius: 'none' }}
        >
          <S.Button
            variant="ghost"
            size="xs"
            active={activeSubTab === 'documents'}
            onClick={() => {
              setExtraSubTab(null);
              onUpdateTab({ activeSubTab: 'documents' });
            }}
          >
            {t('Documents')}
          </S.Button>
          <S.Button
            variant="ghost"
            size="xs"
            active={activeSubTab === 'indexes'}
            onClick={() => {
              setExtraSubTab(null);
              onUpdateTab({ activeSubTab: 'indexes' });
              void onReloadIndexes();
            }}
          >
            {`${t('Indexes')} (${tab.indexes.length})`}
          </S.Button>
          <S.Button
            variant="ghost"
            size="xs"
            active={activeSubTab === 'schema'}
            onClick={() => {
              setExtraSubTab(null);
              onUpdateTab({ activeSubTab: 'schema' });
              if (!tab.schemaAnalysis) void onAnalyzeSchema();
            }}
          >
            {t('Schema')}
          </S.Button>
          {driver.getCollectionValidation && (
            <S.Button
              variant="ghost"
              size="xs"
              active={activeSubTab === 'validation'}
              onClick={() => {
                setExtraSubTab('validation');
                if (!validationLoaded) void loadValidation();
              }}
            >
              Validation
            </S.Button>
          )}
          {driver.listGridFsBuckets && (
            <S.Button
              variant="ghost"
              size="xs"
              active={activeSubTab === 'gridfs'}
              onClick={() => {
                setExtraSubTab('gridfs');
                void loadGridFsBuckets();
              }}
            >
              GridFS
            </S.Button>
          )}
          <S.Button
            variant="ghost"
            size="xs"
            active={activeSubTab === 'console'}
            onClick={() => setExtraSubTab('console')}
          >
            runCommand
          </S.Button>
          {driver.listUsers && (
            <S.Button
              variant="ghost"
              size="xs"
              active={activeSubTab === 'users'}
              onClick={() => {
                setExtraSubTab('users');
                void loadUsers();
              }}
            >
              Users
            </S.Button>
          )}
          <S.Button
            variant="ghost"
            size="xs"
            active={activeSubTab === 'manage'}
            onClick={() => setExtraSubTab('manage')}
          >
            Manage
          </S.Button>
        </S.Stack>

        {activeSubTab === 'documents' && (
          <>
            <S.Stack
              direction="row"
              align="center"
              gap={2}
              layout={{ p: 2, surface: 'muted', border: 'all', radius: 'none' }}
            >
              <S.Button
                variant="ghost"
                size="xs"
                active={tab.mode === 'find'}
                onClick={() => onUpdateTab({ mode: 'find' })}
              >
                {t('Find')}
              </S.Button>
              <S.Button
                variant="ghost"
                size="xs"
                active={tab.mode === 'aggregate'}
                onClick={() => onUpdateTab({ mode: 'aggregate' })}
              >
                {t('Aggregate')}
              </S.Button>
            </S.Stack>

            <S.Stack
              direction="row"
              align="center"
              gap={2}
              layout={{ p: 2, surface: 'muted', border: 'all', radius: 'none' }}
            >
              <S.Button
                variant="ghost"
                size="xs"
                active={tab.viewMode === 'table'}
                onClick={() => onUpdateTab({ viewMode: 'table' })}
              >
                {t('Table')}
              </S.Button>
              <S.Button
                variant="ghost"
                size="xs"
                active={tab.viewMode === 'tree'}
                onClick={() => onUpdateTab({ viewMode: 'tree' })}
              >
                {t('Tree')}
              </S.Button>
              <S.Button
                variant="ghost"
                size="xs"
                active={tab.viewMode === 'json'}
                onClick={() => onUpdateTab({ viewMode: 'json' })}
              >
                {t('JSON')}
              </S.Button>
            </S.Stack>
          </>
        )}

        <Spacer />

        <S.Stack direction="row" align="center" gap={6} wrap>
          {readOnly && (
            <S.Badge tone="warning" variant="soft" size="xs">
              {t('Read-Only')}
            </S.Badge>
          )}
          {tab.stats && (
            <S.Badge tone="muted" variant="outline" size="xs">
              {`${tab.stats.count} docs · ${formatBytes(tab.stats.size)}`}
            </S.Badge>
          )}
          {activeSubTab === 'documents' && (
            <>
              {driver.explainQuery && tab.mode === 'find' && (
                <S.Button
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  onClick={() => void handleExplainQuery()}
                >
                  Explain
                </S.Button>
              )}
              {driver.distinctValues && (
                <S.Button
                  variant={showDistinct ? 'secondary' : 'ghost'}
                  size="xs"
                  active={showDistinct}
                  onClick={() => setShowDistinct((v) => !v)}
                >
                  Distinct
                </S.Button>
              )}
              {!readOnly && (
                <S.Button
                  variant={showBulkImport ? 'secondary' : 'ghost'}
                  size="xs"
                  active={showBulkImport}
                  onClick={() => setShowBulkImport((v) => !v)}
                >
                  Import
                </S.Button>
              )}
              <S.Button
                variant="ghost"
                size="xs"
                disabled={tab.documents.length === 0}
                onClick={() => onCopyText?.(jsonAllText, 'EJSON Export')}
              >
                Export EJSON
              </S.Button>
              {tab.mode === 'aggregate' && onPinToBi && (
                <S.Button
                  variant="ghost"
                  size="xs"
                  disabled={tab.documents.length === 0}
                  title={t('Pin to BI Dashboard')}
                  onClick={() =>
                    onPinToBi({
                      title: `${tab.collection} Aggregate`,
                      collection: tab.collection,
                      pipelineJson: tab.pipelineJson || '[]',
                      documents: tab.documents,
                      executionMs: tab.executionMs,
                    })
                  }
                >
                  <Icon name="bar-chart-2" size={12} />
                  {t('Pin to BI')}
                </S.Button>
              )}
              {!readOnly && (
                <S.Button
                  variant="secondary"
                  size="xs"
                  onClick={() => setShowInsert((v) => !v)}
                >
                  <Icon name="plus" size={12} />
                  {t('Insert Doc')}
                </S.Button>
              )}
            </>
          )}
          {activeSubTab === 'schema' ? (
            <S.Button
              variant="primary"
              size="xs"
              disabled={tab.schemaLoading}
              loading={tab.schemaLoading}
              onClick={() => void onAnalyzeSchema()}
            >
              {t('Analyze Schema')}
            </S.Button>
          ) : activeSubTab === 'documents' || activeSubTab === 'indexes' ? (
            <S.Button
              variant="primary"
              size="xs"
              disabled={tab.loading}
              loading={tab.loading}
              onClick={() => void onRun({ skip: 0 })}
            >
              {`▶ ${t('Run')}`}
            </S.Button>
          ) : null}
        </S.Stack>
      </Toolbar>

      {/* Query Inputs Bar */}
      {activeSubTab === 'documents' && (
        <S.Box surface="subtle" border="bottom" layout={{ px: 10, py: 8, flexShrink: 0 }}>
          {tab.mode === 'find' ? (
            <S.Stack direction="row" align="end" gap={8} wrap>
              <FormField label="Filter (EJSON)" flex={2}>
                <S.Input
                  size="xs"
                  placeholder='{ "_id": { "$oid": "..." } }'
                  value={tab.filterJson}
                  onChange={(val) => onUpdateTab({ filterJson: val })}
                  onSubmit={() => void onRun({ skip: 0 })}
                />
              </FormField>
              <FormField label="Sort" flex={1}>
                <S.Input
                  size="xs"
                  placeholder='{ "_id": -1 }'
                  value={tab.sortJson}
                  onChange={(val) => onUpdateTab({ sortJson: val })}
                  onSubmit={() => void onRun({ skip: 0 })}
                />
              </FormField>
              <FormField label="Projection" flex={1}>
                <S.Input
                  size="xs"
                  placeholder="{}"
                  value={tab.projectionJson}
                  onChange={(val) => onUpdateTab({ projectionJson: val })}
                  onSubmit={() => void onRun({ skip: 0 })}
                />
              </FormField>
              <FormField label="Limit" width={84}>
                <S.Input
                  size="xs"
                  type="number"
                  value={String(tab.limit)}
                  onChange={(val) => onUpdateTab({ limit: Math.max(1, Number(val) || 50) })}
                  onSubmit={() => void onRun({ skip: 0 })}
                />
              </FormField>
            </S.Stack>
          ) : (
            <S.Stack direction="col" gap={6}>
              <S.Stack direction="row" align="center" gap={6} wrap>
                <S.Text variant="caption" tone="muted" weight="medium" size="xs">
                  Aggregation Pipeline (EJSON)
                </S.Text>
                <S.Stack direction="row" align="center" gap={4} wrap>
                  {AGG_STAGE_PRESETS.map((p) => (
                    <S.Button
                      key={p.label}
                      variant="ghost"
                      size="xs"
                      onClick={() => handleAppendStage(p.stage)}
                    >
                      {p.label}
                    </S.Button>
                  ))}
                </S.Stack>
              </S.Stack>
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.CodeEditor
                  value={tab.pipelineJson}
                  language="json"
                  height={120}
                  onChange={({ value }) => onUpdateTab({ pipelineJson: value })}
                  onShortcut={onShortcut}
                />
              </S.Box>
            </S.Stack>
          )}
        </S.Box>
      )}

      {/* Bulk JSON/EJSON Import Inline Drawer */}
      {showBulkImport && activeSubTab === 'documents' && !readOnly && (
        <S.Box surface="card" border="bottom" layout={{ p: 10, flexShrink: 0 }}>
          <S.Stack direction="col" gap={8}>
            <S.Stack direction="row" align="center" gap={8}>
              <S.Text variant="h3" size="sm" weight="semibold">
                Bulk Import (JSON Array or NDJSON EJSON)
              </S.Text>
              <Spacer />
              <S.Button variant="ghost" size="xs" onClick={() => setShowBulkImport(false)}>
                {t('Cancel')}
              </S.Button>
              <S.Button
                variant="primary"
                size="xs"
                disabled={busy}
                onClick={() => void handleBulkImport()}
              >
                Import Documents
              </S.Button>
            </S.Stack>
            <S.Box surface="subtle" border="all" radius="none" overflow="hidden">
              <S.CodeEditor
                value={bulkImportText}
                language="json"
                height={150}
                onChange={({ value }) => setBulkImportText(value)}
              />
            </S.Box>
          </S.Stack>
        </S.Box>
      )}

      {/* Distinct Values Inspector */}
      {showDistinct && activeSubTab === 'documents' && (
        <S.Box surface="card" border="bottom" layout={{ p: 10, flexShrink: 0 }}>
          <S.Stack direction="col" gap={8}>
            <S.Stack direction="row" align="center" gap={8} wrap>
              <S.Text variant="h3" size="sm" weight="semibold">
                Distinct Field
              </S.Text>
              <S.Input
                size="xs"
                placeholder="field.path"
                value={distinctField}
                layout={{ width: 200 }}
                onChange={(val) => setDistinctField(val)}
                onSubmit={() => void handleRunDistinct()}
              />
              <S.Button
                variant="primary"
                size="xs"
                disabled={busy || !distinctField.trim()}
                onClick={() => void handleRunDistinct()}
              >
                Inspect
              </S.Button>
              {distinctResult && (
                <S.Badge tone="primary" variant="soft" size="xs">
                  {`${distinctResult.length} distinct`}
                </S.Badge>
              )}
              <Spacer />
              <S.Button variant="ghost" size="xs" onClick={() => setShowDistinct(false)}>
                <Icon name="x" size={12} />
              </S.Button>
            </S.Stack>
            {distinctResult && (
              <S.ScrollArea axis="y" layout={{ maxHeight: 120 }}>
                <S.Stack direction="row" align="center" gap={4} wrap>
                  {distinctResult.slice(0, 200).map((val, i) => (
                    <S.Badge key={i} tone="muted" variant="outline" size="xs">
                      {stringifyMongoEjson(val, false)}
                    </S.Badge>
                  ))}
                </S.Stack>
              </S.ScrollArea>
            )}
          </S.Stack>
        </S.Box>
      )}

      {/* Explain ExecutionStats Panel */}
      {explainSummary && activeSubTab === 'documents' && (
        <S.Box surface="card" border="bottom" layout={{ p: 10, flexShrink: 0 }}>
          <S.Stack direction="col" gap={8}>
            <S.Stack direction="row" align="center" gap={6} wrap>
              <S.Text variant="h3" size="sm" weight="semibold">
                Explain Plan (executionStats)
              </S.Text>
              <S.Badge
                tone={explainSummary.isCollectionScan ? 'warning' : 'success'}
                variant="soft"
                size="xs"
              >
                {explainSummary.winningStage}
              </S.Badge>
              <S.Badge tone="muted" variant="outline" size="xs">
                {`returned: ${explainSummary.nReturned}`}
              </S.Badge>
              <S.Badge tone="muted" variant="outline" size="xs">
                {`keys: ${explainSummary.totalKeysExamined}`}
              </S.Badge>
              <S.Badge tone="muted" variant="outline" size="xs">
                {`docs: ${explainSummary.totalDocsExamined}`}
              </S.Badge>
              <S.Badge tone="muted" variant="outline" size="xs">
                {`${explainSummary.executionTimeMillis} ms`}
              </S.Badge>
              <Spacer />
              <S.Button
                variant="ghost"
                size="xs"
                onClick={() => setExplainShowRaw((v) => !v)}
              >
                {explainShowRaw ? 'Tree View' : 'Raw JSON'}
              </S.Button>
              <S.Button
                variant="ghost"
                size="xs"
                onClick={() => setExplainSummary(null)}
              >
                <Icon name="x" size={12} />
              </S.Button>
            </S.Stack>
            {explainShowRaw ? (
              <CodeBlock code={stringifyMongoEjson(explainSummary.raw, true)} maxHeight={220} />
            ) : explainSummary.tree ? (
              <S.ScrollArea axis="y" layout={{ maxHeight: 200 }}>
                <ExplainTreeBranch node={explainSummary.tree} />
              </S.ScrollArea>
            ) : null}
          </S.Stack>
        </S.Box>
      )}

      {/* Insert Document Inline Editor */}
      {showInsert && activeSubTab === 'documents' && !readOnly && (
        <S.Box surface="card" border="bottom" layout={{ p: 10, flexShrink: 0 }}>
          <S.Stack direction="col" gap={8}>
            <S.Stack direction="row" align="center" gap={8}>
              <S.Text variant="h3" size="sm" weight="semibold">
                {`${t('Insert Doc')} (EJSON)`}
              </S.Text>
              <Spacer />
              <S.Button variant="ghost" size="xs" onClick={() => setShowInsert(false)}>
                {t('Cancel')}
              </S.Button>
              <S.Button
                variant="primary"
                size="xs"
                disabled={busy}
                onClick={() => void handleInsertDoc()}
              >
                Insert
              </S.Button>
            </S.Stack>
            <S.Box surface="subtle" border="all" radius="none" overflow="hidden">
              <S.CodeEditor
                value={insertJson}
                language="json"
                height={160}
                onChange={({ value }) => setInsertJson(value)}
              />
            </S.Box>
          </S.Stack>
        </S.Box>
      )}

      {/* Inline Edit Document Drawer for Table View */}
      {activeSubTab === 'documents' && tab.viewMode === 'table' && editingIndex !== null && tab.documents[editingIndex] && (
        <S.Box surface="card" border="bottom" layout={{ p: 10, flexShrink: 0 }}>
          <S.Stack direction="col" gap={8}>
            <S.Stack direction="row" align="center" gap={8}>
              <S.Text variant="mono" size="sm" weight="semibold">
                {`${t('Edit')} #${editingIndex + 1} (EJSON)`}
              </S.Text>
              <Spacer />
              <S.Button variant="ghost" size="xs" onClick={() => setEditingIndex(null)}>
                {t('Cancel')}
              </S.Button>
              {!readOnly && (
                <S.Button
                  variant="primary"
                  size="xs"
                  disabled={busy}
                  onClick={() => void handleSaveEditDoc(tab.documents[editingIndex])}
                >
                  {t('Save')}
                </S.Button>
              )}
            </S.Stack>
            <S.Box surface="subtle" border="all" radius="none" overflow="hidden">
              <S.CodeEditor
                value={editJson}
                language="json"
                readOnly={readOnly}
                height={180}
                onChange={({ value }) => setEditJson(value)}
              />
            </S.Box>
          </S.Stack>
        </S.Box>
      )}

      {/* Table View Selected Row Action Strip */}
      {activeSubTab === 'documents' && tab.viewMode === 'table' && selectedDoc && editingIndex === null && (
        <Toolbar px={10} py={5} gap={8} subtle>
          <S.Text variant="mono" size="xs" tone="muted">
            {`Selected #${(tab.selectedDocIndex ?? 0) + 1}`}
          </S.Text>
          <S.Button
            variant="secondary"
            size="xs"
            onClick={() => {
              setEditingIndex(tab.selectedDocIndex);
              setEditJson(stringifyMongoEjson(selectedDoc, true));
            }}
          >
            {readOnly ? t('Inspect / Edit Cell') : t('Edit')}
          </S.Button>
          <S.Button
            variant="ghost"
            size="xs"
            onClick={() => onCopyText?.(stringifyMongoEjson(selectedDoc, true), 'Document JSON')}
          >
            {`${t('Copy')} JSON`}
          </S.Button>
          {!readOnly && (
            <S.Button
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={() => void handleDeleteDoc(selectedDoc)}
            >
              <S.Text variant="body" size="xs" tone="danger">
                {t('Delete')}
              </S.Text>
            </S.Button>
          )}
        </Toolbar>
      )}

      {tab.error && (
        <S.Box layout={{ px: 10, py: 6, flexShrink: 0 }}>
          <StatusBanner tone="danger" icon="alert-circle" message={tab.error} />
        </S.Box>
      )}

      {/* Body */}
      <S.Stack direction="col" layout={{ flex: 1, minHeight: 0 }}>
        {activeSubTab === 'validation' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={10} layout={{ p: 14 }}>
              <S.Stack direction="row" align="center" gap={8} wrap>
                <S.Text variant="h3" size="sm" weight="semibold">
                  {`Validation Rules (${tab.database}.${tab.collection})`}
                </S.Text>
                <S.Select
                  size="xs"
                  disabled={readOnly}
                  value={validationLevel}
                  options={VALIDATION_LEVEL_OPTIONS}
                  layout={{ width: 112 }}
                  onChange={(val) => setValidationLevel(val)}
                />
                <S.Select
                  size="xs"
                  disabled={readOnly}
                  value={validationAction}
                  options={VALIDATION_ACTION_OPTIONS}
                  layout={{ width: 96 }}
                  onChange={(val) => setValidationAction(val)}
                />
                <Spacer />
                <S.Button
                  variant="secondary"
                  size="xs"
                  disabled={busy}
                  onClick={() => void loadValidation()}
                >
                  {t('Refresh')}
                </S.Button>
                {!readOnly && driver.setCollectionValidation && (
                  <S.Button
                    variant="primary"
                    size="xs"
                    disabled={busy}
                    onClick={() => void saveValidation()}
                  >
                    Apply collMod
                  </S.Button>
                )}
              </S.Stack>
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.CodeEditor
                  value={validatorJson}
                  language="json"
                  readOnly={readOnly}
                  height={300}
                  onChange={({ value }) => setValidatorJson(value)}
                  onShortcut={onShortcut}
                />
              </S.Box>
            </S.Stack>
          </S.ScrollArea>
        ) : activeSubTab === 'gridfs' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={10} layout={{ p: 14 }}>
              <S.Stack direction="row" align="center" gap={8} wrap>
                <S.Text variant="h3" size="sm" weight="semibold">
                  {`GridFS Buckets (${gridBuckets.length})`}
                </S.Text>
                {gridBuckets.map((b) => (
                  <S.Button
                    key={b.name}
                    variant={selectedBucket === b.name ? 'primary' : 'secondary'}
                    size="xs"
                    onClick={() => void loadGridFsFiles(b.name)}
                  >
                    {`${b.name} (${b.filesCount ?? 0}${b.totalBytes !== undefined ? ` · ${formatBytes(b.totalBytes)}` : ''})`}
                  </S.Button>
                ))}
                <Spacer />
                <S.Button
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  onClick={() => void loadGridFsBuckets()}
                >
                  {t('Refresh')}
                </S.Button>
              </S.Stack>

              {gridBuckets.length === 0 ? (
                <EmptyBox
                  icon="folder"
                  title="No GridFS buckets (*.files / *.chunks) detected in this database."
                />
              ) : (
                <>
                  <S.Box surface="card" border="all" radius="none" overflow="hidden">
                    <S.Stack direction="col" gap={0}>
                      <S.Stack
                        direction="row"
                        align="center"
                        gap={8}
                        layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                      >
                        <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2 }}>Filename</S.Text>
                        <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 84 }}>Size</S.Text>
                        <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>Content-Type</S.Text>
                        <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>Uploaded</S.Text>
                        <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2 }}>Metadata</S.Text>
                        <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 76 }}>Preview</S.Text>
                      </S.Stack>
                      {gridFiles.map((f, idx) => (
                        <S.Stack
                          key={String(f._id ?? idx)}
                          direction="row"
                          align="center"
                          gap={8}
                          layout={{ px: 10, py: 6, border: 'bottom' }}
                        >
                          <S.Text variant="mono" size="xs" weight="semibold" truncate layout={{ flex: 2 }}>
                            {f.filename || '(unnamed)'}
                          </S.Text>
                          <S.Text variant="mono" size="xs" layout={{ width: 84 }}>
                            {formatBytes(f.length)}
                          </S.Text>
                          <S.Text variant="mono" size="xs" tone="muted" truncate layout={{ flex: 1 }}>
                            {f.contentType || '—'}
                          </S.Text>
                          <S.Text variant="mono" size="xs" tone="muted" truncate layout={{ flex: 1 }}>
                            {f.uploadDate || '—'}
                          </S.Text>
                          <S.Text variant="mono" size="xs" tone="muted" truncate layout={{ flex: 2 }}>
                            {f.metadata ? JSON.stringify(f.metadata) : '—'}
                          </S.Text>
                          <S.Box layout={{ width: 76 }}>
                            <S.Button
                              variant="ghost"
                              size="xs"
                              disabled={busy}
                              onClick={() => void handlePreviewGridFile(f)}
                            >
                              Preview
                            </S.Button>
                          </S.Box>
                        </S.Stack>
                      ))}
                    </S.Stack>
                  </S.Box>

                  {gridPreview && (
                    <S.Card padding={12}>
                      <S.Stack direction="col" gap={8}>
                        <S.Stack direction="row" align="center" gap={8}>
                          <S.Text variant="mono" size="xs" weight="semibold">
                            {`${gridPreview.filename} (${formatBytes(gridPreview.bytesLength)}${gridPreview.truncated ? ', truncated' : ''})`}
                          </S.Text>
                          <Spacer />
                          {onCopyText && (
                            <S.Button
                              variant="ghost"
                              size="xs"
                              onClick={() => onCopyText(gridPreview.textPreview, gridPreview.filename)}
                            >
                              Copy Content
                            </S.Button>
                          )}
                        </S.Stack>
                        <CodeBlock code={gridPreview.textPreview} maxHeight={220} />
                      </S.Stack>
                    </S.Card>
                  )}
                </>
              )}
            </S.Stack>
          </S.ScrollArea>
        ) : activeSubTab === 'console' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={10} layout={{ p: 14 }}>
              <S.Stack direction="row" align="center" gap={6} wrap>
                <S.Text variant="h3" size="sm" weight="semibold">
                  runCommand Console
                </S.Text>
                <S.Input
                  size="xs"
                  placeholder="Database"
                  value={cmdDb}
                  layout={{ width: 150 }}
                  onChange={(val) => setCmdDb(val)}
                />
                <S.Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setCmdJson('{\n  "ping": 1\n}')}
                >
                  ping
                </S.Button>
                <S.Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setCmdJson('{\n  "serverStatus": 1\n}')}
                >
                  serverStatus
                </S.Button>
                <S.Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setCmdJson(`{\n  "collStats": "${tab.collection}"\n}`)}
                >
                  collStats
                </S.Button>
                <Spacer />
                <S.Button
                  variant="primary"
                  size="xs"
                  disabled={busy || readOnly}
                  loading={busy}
                  onClick={() => void handleRunRawCommand()}
                >
                  ▶ Execute
                </S.Button>
              </S.Stack>

              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.CodeEditor
                  value={cmdJson}
                  language="json"
                  height={140}
                  onChange={({ value }) => setCmdJson(value)}
                  onShortcut={onShortcut}
                />
              </S.Box>

              <CodeBlock
                code={cmdOutput || '// Command output will appear here'}
                maxHeight={340}
              />
            </S.Stack>
          </S.ScrollArea>
        ) : activeSubTab === 'users' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={12} layout={{ p: 14 }}>
              <SectionHeader
                title={`Users in ${tab.database}`}
                count={usersList.length}
                actions={
                  <S.Button
                    variant="secondary"
                    size="xs"
                    disabled={busy}
                    onClick={() => void loadUsers()}
                  >
                    {t('Refresh')}
                  </S.Button>
                }
              />

              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Stack direction="col" gap={0}>
                  <S.Stack
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                  >
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>User</S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>DB</S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2 }}>Roles</S.Text>
                    {!readOnly && extDriver.dropUser && (
                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 140 }}>Action</S.Text>
                    )}
                  </S.Stack>
                  {usersList.map((u) => (
                    <S.Stack
                      key={`${u.db}.${u.user}`}
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{ px: 10, py: 6, border: 'bottom' }}
                    >
                      <S.Text variant="mono" size="xs" weight="semibold" layout={{ flex: 1 }}>{u.user}</S.Text>
                      <S.Text variant="mono" size="xs" layout={{ flex: 1 }}>{u.db}</S.Text>
                      <S.Text variant="mono" size="xs" layout={{ flex: 2 }}>
                        {u.roles.map((r) => `${r.role}@${r.db}`).join(', ') || '—'}
                      </S.Text>
                      {!readOnly && extDriver.dropUser && (
                        <S.Stack direction="row" align="center" gap={4} layout={{ width: 140 }}>
                          {confirmDropUser === u.user ? (
                            <>
                              <S.Button
                                variant="destructive"
                                size="xs"
                                disabled={busy}
                                onClick={async () => {
                                  setBusy(true);
                                  try {
                                    await extDriver.dropUser!(tab.database, u.user);
                                    setConfirmDropUser(null);
                                    onNotify('success', `Dropped user ${u.user}`);
                                    await loadUsers();
                                  } catch (err) {
                                    onNotify('error', err instanceof Error ? err.message : String(err));
                                  } finally {
                                    setBusy(false);
                                  }
                                }}
                              >
                                Confirm Drop
                              </S.Button>
                              <S.Button
                                variant="ghost"
                                size="xs"
                                onClick={() => setConfirmDropUser(null)}
                              >
                                {t('Cancel')}
                              </S.Button>
                            </>
                          ) : (
                            <S.Button
                              variant="ghost"
                              size="xs"
                              onClick={() => setConfirmDropUser(u.user)}
                            >
                              <S.Text variant="body" size="xs" tone="danger">Drop</S.Text>
                            </S.Button>
                          )}
                        </S.Stack>
                      )}
                    </S.Stack>
                  ))}
                </S.Stack>
              </S.Box>

              {!readOnly && extDriver.createUser && (
                <S.Card padding={12}>
                  <S.Stack direction="col" gap={8}>
                    <S.Text variant="h3" size="sm" weight="semibold">
                      Create User
                    </S.Text>
                    <S.Stack direction="row" align="center" gap={6} wrap>
                      <S.Input
                        size="xs"
                        placeholder="username"
                        value={newUserName}
                        layout={{ flex: 1, minWidth: 140 }}
                        onChange={(val) => setNewUserName(val)}
                        onSubmit={() => void handleCreateUser()}
                      />
                      <S.Input
                        size="xs"
                        type="password"
                        placeholder="password"
                        value={newUserPwd}
                        layout={{ flex: 1, minWidth: 140 }}
                        onChange={(val) => setNewUserPwd(val)}
                        onSubmit={() => void handleCreateUser()}
                      />
                      <S.Select
                        size="xs"
                        value={newUserRole}
                        options={USER_ROLE_OPTIONS}
                        layout={{ width: 130 }}
                        onChange={(val) => setNewUserRole(val)}
                      />
                      <S.Button
                        variant="primary"
                        size="xs"
                        disabled={busy || !newUserName.trim() || !newUserPwd}
                        onClick={() => void handleCreateUser()}
                      >
                        Create User
                      </S.Button>
                    </S.Stack>
                  </S.Stack>
                </S.Card>
              )}
            </S.Stack>
          </S.ScrollArea>
        ) : activeSubTab === 'manage' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={12} layout={{ p: 14 }}>
              <S.Card padding={12}>
                <S.Stack direction="col" gap={8}>
                  <S.Text variant="h3" size="sm" weight="semibold">
                    {`Rename Collection (${tab.collection})`}
                  </S.Text>
                  <S.Stack direction="row" align="center" gap={8} wrap>
                    <S.Input
                      size="xs"
                      value={renameTo}
                      placeholder="new_collection_name"
                      layout={{ width: 220 }}
                      onChange={(val) => setRenameTo(val)}
                    />
                    <S.Checkbox
                      checked={renameDropTarget}
                      label="dropTarget"
                      onChange={(checked) => setRenameDropTarget(checked)}
                    />
                    <S.Button
                      variant="primary"
                      size="xs"
                      disabled={busy || readOnly || !renameTo.trim() || !driver.renameCollection}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await driver.renameCollection!(tab.database, tab.collection, renameTo.trim(), renameDropTarget);
                          onUpdateTab({ collection: renameTo.trim() });
                          onNotify('success', `Renamed collection to ${renameTo.trim()}`);
                        } catch (err) {
                          onNotify('error', err instanceof Error ? err.message : String(err));
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Rename
                    </S.Button>
                  </S.Stack>
                </S.Stack>
              </S.Card>

              <S.Card padding={12}>
                <S.Stack direction="col" gap={8}>
                  <S.Text variant="h3" size="sm" weight="semibold">
                    {`Clone Collection via $out (${tab.collection})`}
                  </S.Text>
                  <S.Stack direction="row" align="center" gap={8} wrap>
                    <S.Input
                      size="xs"
                      value={cloneTo}
                      placeholder="target_collection"
                      layout={{ width: 220 }}
                      onChange={(val) => setCloneTo(val)}
                    />
                    <S.Button
                      variant="secondary"
                      size="xs"
                      disabled={busy || readOnly || !cloneTo.trim() || !extDriver.cloneCollection}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await extDriver.cloneCollection!(tab.database, tab.collection, cloneTo.trim());
                          onNotify('success', `Cloned ${tab.collection} to ${cloneTo.trim()}`);
                        } catch (err) {
                          onNotify('error', err instanceof Error ? err.message : String(err));
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Clone
                    </S.Button>
                  </S.Stack>
                </S.Stack>
              </S.Card>

              <S.Card padding={12}>
                <S.Stack direction="col" gap={8}>
                  <S.Text variant="h3" size="sm" weight="semibold">
                    Create Database
                  </S.Text>
                  <S.Stack direction="row" align="center" gap={8} wrap>
                    <S.Input
                      size="xs"
                      value={newDbName}
                      placeholder="new_database"
                      layout={{ width: 180 }}
                      onChange={(val) => setNewDbName(val)}
                    />
                    <S.Input
                      size="xs"
                      value={newDbColl}
                      placeholder="initial collection"
                      layout={{ width: 180 }}
                      onChange={(val) => setNewDbColl(val)}
                    />
                    <S.Button
                      variant="secondary"
                      size="xs"
                      disabled={busy || readOnly || !newDbName.trim()}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          if (extDriver.createDatabase) {
                            await extDriver.createDatabase(newDbName.trim(), newDbColl.trim() || 'init');
                          } else {
                            await driver.createCollection(newDbName.trim(), newDbColl.trim() || 'init');
                          }
                          onNotify('success', `Created database ${newDbName.trim()}`);
                          setNewDbName('');
                        } catch (err) {
                          onNotify('error', err instanceof Error ? err.message : String(err));
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Create DB
                    </S.Button>
                  </S.Stack>
                </S.Stack>
              </S.Card>

              {driver.dropDatabase && (
                <S.Card padding={12} tone="danger">
                  <S.Stack direction="col" gap={8}>
                    <S.Text variant="h3" size="sm" weight="semibold" tone="danger">
                      {`Drop Database (${tab.database})`}
                    </S.Text>
                    <S.Stack direction="row" align="center" gap={8} wrap>
                      <S.Input
                        size="xs"
                        placeholder={`Type "${tab.database}" to confirm`}
                        value={dropDbConfirmText}
                        layout={{ width: 240 }}
                        onChange={(val) => setDropDbConfirmText(val)}
                      />
                      <S.Button
                        variant="destructive"
                        size="xs"
                        disabled={busy || readOnly || dropDbConfirmText.trim() !== tab.database}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await driver.dropDatabase!(tab.database);
                            setDropDbConfirmText('');
                            onNotify('success', `Dropped database ${tab.database}`);
                          } catch (err) {
                            onNotify('error', err instanceof Error ? err.message : String(err));
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        Drop Database
                      </S.Button>
                    </S.Stack>
                  </S.Stack>
                </S.Card>
              )}
            </S.Stack>
          </S.ScrollArea>
        ) : activeSubTab === 'schema' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            {tab.schemaLoading ? (
              <EmptyBox icon="loader" title={t('Loading...')} />
            ) : !tab.schemaAnalysis ? (
              <EmptyBox
                icon="sparkles"
                title="Schema Analyzer"
                description="Click Analyze Schema to inspect field types and coverage."
                actionLabel={t('Analyze Schema')}
                onAction={() => void onAnalyzeSchema()}
              />
            ) : (
              <S.Stack direction="col" gap={10} layout={{ p: 14 }}>
                <S.Stack direction="row" align="center" gap={6} wrap>
                  <S.Badge tone="primary" variant="soft" size="xs">
                    {`Sampled ${tab.schemaAnalysis.sampleCount} of ${tab.schemaAnalysis.totalDocuments} docs`}
                  </S.Badge>
                  <S.Badge tone="muted" variant="outline" size="xs">
                    {`${tab.schemaAnalysis.fields.length} unique paths`}
                  </S.Badge>
                </S.Stack>

                <S.Box surface="card" border="all" radius="none" overflow="hidden">
                  <S.Stack direction="col" gap={0}>
                    <S.Stack
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                    >
                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2 }}>Field Path</S.Text>
                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 110 }}>Presence</S.Text>
                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2 }}>Type Distribution</S.Text>
                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2 }}>Sample Values</S.Text>
                    </S.Stack>
                    {tab.schemaAnalysis.fields.map((field) => (
                      <S.Stack
                        key={field.path}
                        direction="row"
                        align="start"
                        gap={8}
                        layout={{ px: 10, py: 7, border: 'bottom' }}
                      >
                        <S.Text variant="mono" size="xs" weight="semibold" selectable layout={{ flex: 2 }}>
                          {field.path}
                        </S.Text>
                        <S.Text variant="mono" size="xs" layout={{ width: 110 }}>
                          {`${field.percentage}% (${field.count})`}
                        </S.Text>
                        <S.Stack direction="col" gap={4} layout={{ flex: 2 }}>
                          {field.types.map((tp) => (
                            <S.Stack key={tp.type} direction="row" align="center" gap={6}>
                              <S.Badge tone="primary" variant="soft" size="xs">
                                {tp.type}
                              </S.Badge>
                              <S.Box
                                surface="muted"
                                radius="full"
                                overflow="hidden"
                                layout={{ width: 80, height: 6, flexShrink: 0 }}
                              >
                                <S.Box
                                  surface="primary"
                                  radius="full"
                                  layout={{ width: `${tp.percentage}%`, height: '100%' }}
                                />
                              </S.Box>
                              <S.Text variant="mono" size="xs" tone="muted">
                                {`${tp.percentage}%`}
                              </S.Text>
                            </S.Stack>
                          ))}
                        </S.Stack>
                        <S.Text variant="mono" size="xs" tone="muted" truncate layout={{ flex: 2 }}>
                          {field.samples.slice(0, 3).join(', ') || '—'}
                        </S.Text>
                      </S.Stack>
                    ))}
                  </S.Stack>
                </S.Box>
              </S.Stack>
            )}
          </S.ScrollArea>
        ) : activeSubTab === 'indexes' ? (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={12} layout={{ p: 14 }}>
              <S.Box surface="card" border="all" radius="none" overflow="hidden">
                <S.Stack direction="col" gap={0}>
                  <S.Stack
                    direction="row"
                    align="center"
                    gap={8}
                    layout={{ px: 10, py: 7, surface: 'subtle', border: 'bottom' }}
                  >
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 1 }}>{t('Name')}</S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ flex: 2 }}>Key Spec</S.Text>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 84 }}>{t('Unique')}</S.Text>
                    {!readOnly && (
                      <S.Text variant="caption" tone="muted" weight="semibold" size="xs" layout={{ width: 72 }}>Action</S.Text>
                    )}
                  </S.Stack>
                  {tab.indexes.map((idx) => (
                    <S.Stack
                      key={idx.name}
                      direction="row"
                      align="center"
                      gap={8}
                      layout={{ px: 10, py: 6, border: 'bottom' }}
                    >
                      <S.Text variant="mono" size="xs" weight="semibold" layout={{ flex: 1 }}>
                        {idx.name}
                      </S.Text>
                      <S.Text variant="mono" size="xs" selectable layout={{ flex: 2 }}>
                        {JSON.stringify(idx.key)}
                      </S.Text>
                      <S.Box layout={{ width: 84 }}>
                        <S.Badge tone={idx.unique ? 'primary' : 'muted'} variant="soft" size="xs">
                          {idx.unique ? 'UNIQUE' : 'No'}
                        </S.Badge>
                      </S.Box>
                      {!readOnly && (
                        <S.Box layout={{ width: 72 }}>
                          {idx.name !== '_id_' && (
                            <S.Button
                              variant="ghost"
                              size="xs"
                              disabled={busy}
                              onClick={async () => {
                                setBusy(true);
                                try {
                                  await driver.dropIndexes(tab.database, tab.collection, idx.name);
                                  onNotify('success', `Dropped index ${idx.name}`);
                                  await onReloadIndexes();
                                } catch (err) {
                                  onNotify('error', err instanceof Error ? err.message : String(err));
                                } finally {
                                  setBusy(false);
                                }
                              }}
                            >
                              <S.Text variant="body" size="xs" tone="danger">Drop</S.Text>
                            </S.Button>
                          )}
                        </S.Box>
                      )}
                    </S.Stack>
                  ))}
                </S.Stack>
              </S.Box>

              {!readOnly && (
                <S.Card padding={12}>
                  <S.Stack direction="col" gap={8}>
                    <S.Text variant="h3" size="sm" weight="semibold">
                      {t('Add Index')}
                    </S.Text>
                    <S.Stack direction="row" align="center" gap={8} wrap>
                      <S.Input
                        size="xs"
                        placeholder='{ "field": 1 }'
                        value={newIdxKeyJson}
                        layout={{ flex: 2, minWidth: 160 }}
                        onChange={(val) => setNewIdxKeyJson(val)}
                        onSubmit={() => void handleCreateIndex()}
                      />
                      <S.Input
                        size="xs"
                        placeholder="Index name (optional)"
                        value={newIdxName}
                        layout={{ flex: 1, minWidth: 150 }}
                        onChange={(val) => setNewIdxName(val)}
                        onSubmit={() => void handleCreateIndex()}
                      />
                      <S.Checkbox
                        checked={newIdxUnique}
                        label={t('Unique')}
                        onChange={(checked) => setNewIdxUnique(checked)}
                      />
                      <S.Button
                        variant="primary"
                        size="xs"
                        disabled={busy}
                        onClick={() => void handleCreateIndex()}
                      >
                        Create Index
                      </S.Button>
                    </S.Stack>
                  </S.Stack>
                </S.Card>
              )}
            </S.Stack>
          </S.ScrollArea>
        ) : tab.viewMode === 'table' ? (
          <S.Box layout={{ flex: 1, minHeight: 0 }}>
            <S.DataGrid
              columns={tableColumns}
              rows={tab.documents}
              loading={tab.loading}
              emptyMessage="No documents matched"
              layout={{ flex: 1, height: '100%' }}
              onCellSelect={({ rowIndex }) => onUpdateTab({ selectedDocIndex: rowIndex })}
              onCellDoubleClick={({ rowIndex }) => {
                const doc = tab.documents[rowIndex];
                if (!doc) return;
                onUpdateTab({ selectedDocIndex: rowIndex });
                setEditingIndex(rowIndex);
                setEditJson(stringifyMongoEjson(doc, true));
              }}
              onCellCopy={({ text }) => onCopyText?.(text, 'Field')}
              onShortcut={onShortcut}
            />
          </S.Box>
        ) : tab.viewMode === 'json' ? (
          <S.Box layout={{ flex: 1, minHeight: 0 }}>
            <S.CodeEditor
              value={jsonAllText}
              language="json"
              readOnly
              wordWrap="on"
              layout={{ flex: 1, height: '100%' }}
              onShortcut={onShortcut}
            />
          </S.Box>
        ) : (
          <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
            <S.Stack direction="col" gap={10} layout={{ p: 12 }}>
              {tab.documents.map((doc, idx) => {
                const isEditing = editingIndex === idx;
                return (
                  <S.Card key={String(doc._id ?? idx)} padding={10}>
                    <S.Stack direction="col" gap={8}>
                      <S.Stack
                        direction="row"
                        align="center"
                        gap={6}
                        layout={{ pb: 6, border: 'bottom' }}
                      >
                        <S.Text variant="mono" size="xs" tone="muted" truncate layout={{ flex: 1 }}>
                          {`#${tab.skip + idx + 1} · _id: ${stringifyMongoEjson(doc._id, false)}`}
                        </S.Text>
                        {isEditing ? (
                          <>
                            <S.Button
                              variant="primary"
                              size="xs"
                              disabled={busy}
                              onClick={() => void handleSaveEditDoc(doc)}
                            >
                              {t('Save')}
                            </S.Button>
                            <S.Button
                              variant="ghost"
                              size="xs"
                              onClick={() => setEditingIndex(null)}
                            >
                              {t('Cancel')}
                            </S.Button>
                          </>
                        ) : (
                          !readOnly && (
                            <>
                              <S.Button
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                  setEditingIndex(idx);
                                  setEditJson(stringifyMongoEjson(doc, true));
                                }}
                              >
                                {t('Edit')}
                              </S.Button>
                              <S.Button
                                variant="ghost"
                                size="xs"
                                disabled={busy}
                                onClick={() => void handleDeleteDoc(doc)}
                              >
                                <S.Text variant="body" size="xs" tone="danger">
                                  {t('Delete')}
                                </S.Text>
                              </S.Button>
                            </>
                          )
                        )}
                      </S.Stack>
                      {isEditing ? (
                        <S.Box surface="subtle" border="all" radius="none" overflow="hidden">
                          <S.CodeEditor
                            value={editJson}
                            language="json"
                            height={180}
                            onChange={({ value }) => setEditJson(value)}
                          />
                        </S.Box>
                      ) : (
                        <S.Stack direction="col" gap={2}>
                          {Object.entries(doc).map(([k, v]) => (
                            <TreeValueNode key={k} name={k} value={v} depth={0} />
                          ))}
                        </S.Stack>
                      )}
                    </S.Stack>
                  </S.Card>
                );
              })}
              {tab.documents.length === 0 && (
                <EmptyBox icon="database" title="No documents matched" />
              )}
            </S.Stack>
          </S.ScrollArea>
        )}
      </S.Stack>

      {/* Footer Strip with Pagination */}
      <S.Stack
        direction="row"
        align="center"
        gap={10}
        layout={{ px: 10, py: 5, surface: 'subtle', border: 'top', flexShrink: 0 }}
      >
        {activeSubTab === 'documents' && tab.mode === 'find' && (
          <S.Stack direction="row" align="center" gap={6}>
            <S.Button
              variant="ghost"
              size="xs"
              disabled={tab.loading || tab.skip <= 0}
              onClick={() => void onRun({ skip: Math.max(0, tab.skip - tab.limit) })}
            >
              {t('Prev')}
            </S.Button>
            <S.Text variant="mono" size="xs">
              {`${t('Page')} ${currentPage} / ${totalPages}`}
            </S.Text>
            <S.Button
              variant="ghost"
              size="xs"
              disabled={tab.loading || tab.skip + tab.limit >= tab.totalCount}
              onClick={() => void onRun({ skip: tab.skip + tab.limit })}
            >
              {t('Next')}
            </S.Button>
          </S.Stack>
        )}
        <S.Text variant="mono" size="xs">
          {`${tab.documents.length} of ${tab.totalCount} documents`}
        </S.Text>
        <S.Text variant="mono" size="xs" tone="muted">
          {`${tab.executionMs} ms`}
        </S.Text>
        <Spacer />
        <S.Text variant="mono" size="xs" tone="muted">
          {`MongoDB ${driver.serverVersion}`}
        </S.Text>
      </S.Stack>
    </S.Stack>
  );
}
