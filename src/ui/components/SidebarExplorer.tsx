/**
 * Left Connection Hub & Multi-DB / Multi-Schema Lazy Object Explorer (SDK v2 Semantic).
 * - Folds system schemas under a collapsed "System Schemas" node
 * - Expandable Table -> Columns, Indexes, Foreign Keys tree nodes
 * - View/Routine/Trigger/Sequence/Event/Type/Extension/Synonym/Rule/Dictionary/Index/LinkedServer Object Definition launch
 * - Read-Only shield badge & SQLite Save / Save As actions
 * - MongoDB, Redis, Graph, Search, KV, MQ explorers
 * - Anchored Popover action menus for every connection, schema, table, and object (works identically on Electron & GPUI)
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import React, { useMemo, useState } from 'react';
import { Icon, type IconName } from '../../Icon';
import type { DropObjectKind, RoutineSummary, TriggerSummary } from '../../drivers/types';
import { canDropRoutineObject, resolveRoutineDropKind } from '../../sql/routineSql';
import { EmptyBox, MenuItem, MenuList, Spacer, StatusDot } from '../semanticKit';
import { schemaCacheKey } from '../sessionManager';
import type {
  ActiveSession,
  ContextMenuItem,
  SavedConnection,
  TableSummary,
  ViewSummary,
} from '../types';
import { EngineIcon, EnvColorDot } from './EngineBadge';

const SYSTEM_SCHEMA_RE =
  /^(pg_catalog|pg_toast|pg_temp.*|information_schema|sys|mysql|performance_schema|system|temp)$/i;

export function isSystemSchema(s: { name: string; isSystem?: boolean }): boolean {
  return Boolean(s.isSystem || SYSTEM_SCHEMA_RE.test(s.name));
}

function safeAnchorId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `ndb_m_${cleaned.slice(0, 68)}`;
}

export interface SidebarExplorerProps {
  connections: SavedConnection[];
  sessions: Record<string, ActiveSession>;
  activeConnectionId: string | null;
  connectingId: string | null;
  theme: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onNewConnection: () => void;
  onOpenSqliteFile: () => void;
  onExportConnections: () => void;
  onImportConnections: () => void;
  onConnect: (conn: SavedConnection) => void;
  onDisconnect: (connectionId: string) => void;
  onSelectConnection: (connectionId: string) => void;
  onSwitchDatabase: (connectionId: string, database: string) => void;
  onExpandSchema: (connectionId: string, database: string, schema: string) => void;
  onExpandTable: (connectionId: string, database: string, schema: string, table: string) => void;
  onOpenTableData: (connectionId: string, database: string, schema: string, table: string) => void;
  onOpenTableStructure: (connectionId: string, database: string, schema: string, table: string) => void;
  onOpenObjectDef: (
    connectionId: string,
    obj: {
      objectKind:
        | 'view'
        | 'materialized_view'
        | 'function'
        | 'procedure'
        | 'trigger'
        | 'sequence'
        | 'event'
        | 'custom_type'
        | 'extension'
        | 'synonym'
        | 'event_trigger'
        | 'rule'
        | 'dictionary'
        | 'index'
        | 'linked_server';
      database: string;
      schema: string;
      name: string;
      tableName?: string;
      returnType?: string;
      arguments?: string;
      language?: string;
      timing?: string;
      event?: string;
      enabled?: boolean;
      definition: string;
    },
  ) => void;
  onRefreshMaterializedView?: (connectionId: string, database: string, schema: string, name: string) => void;
  onCreateDatabase?: (connectionId: string) => void;
  onCreateSchema?: (connectionId: string, database: string) => void;
  onInstallExtension?: (connectionId: string, database: string, schema: string, name: string) => void;
  onToggleEvent?: (connectionId: string, database: string, schema: string, name: string, enable: boolean) => void;
  onToggleTrigger?: (
    connectionId: string,
    database: string,
    schema: string,
    tableName: string,
    name: string,
    enable: boolean,
  ) => void;
  onOpenErDiagram: (connectionId: string, database: string, schema: string) => void;
  onOpenBiStudio?: (
    connectionId: string,
    initialTable?: { database: string; schema: string; table: string },
  ) => void;
  onOpenNewQuery: (connectionId: string, initialSql?: string) => void;
  onOpenRedisTab: (connectionId: string, db?: number) => void;
  onOpenGraphTab?: (connectionId: string, initialCypher?: string) => void;
  onOpenSearchIndex?: (connectionId: string, index: string) => void;
  onOpenKvTab?: (connectionId: string, namespace?: string) => void;
  onOpenMqTab?: (connectionId: string, vhost?: string) => void;
  onOpenMongoCollection: (
    connectionId: string,
    database: string,
    collection: string,
    initialSubTab?: 'documents' | 'indexes' | 'schema',
  ) => void;
  onCreateMongoCollection: (connectionId: string, database: string) => void;
  onDropMongoCollection: (connectionId: string, database: string, collection: string) => void;
  onOpenCreateTable: (connectionId: string, database: string, schema: string) => void;
  onDumpSchema: (connectionId: string, database: string, schema: string, table?: string) => void;
  onExportTable: (connectionId: string, database: string, schema: string, table: string) => void;
  onTruncateTable: (connectionId: string, database: string, schema: string, table: string) => void;
  onDropObject: (
    connectionId: string,
    database: string,
    schema: string,
    name: string,
    kind: DropObjectKind,
    tableName?: string,
    routineSignature?: string,
  ) => void;
  onEditConnection: (conn: SavedConnection) => void;
  onDuplicateConnection: (conn: SavedConnection) => void;
  onExportUri: (conn: SavedConnection) => void;
  onDeleteConnection: (conn: SavedConnection) => void;
  onSaveSqlite?: (connectionId: string, saveAs?: boolean) => void;
  onCopyText: (text: string, label: string) => void;
  onRefreshSchema: (connectionId: string, database: string, schema: string) => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuItem[]) => void;
}

function TreeFolderRow({
  label,
  count,
  open,
  onToggle,
  trailing,
}: {
  label: string;
  count?: number;
  open: boolean;
  onToggle: () => void;
  trailing?: React.ReactNode;
}) {
  return (
    <S.Stack direction="row" align="center" gap={2}>
      <S.Button variant="ghost" size="xs" layout={{ flex: 1, minWidth: 0 }} onClick={onToggle}>
        <S.Stack direction="row" align="center" gap={5} layout={{ width: '100%' }}>
          <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
          <S.Text variant="caption" tone="muted" weight="medium" size="xs" truncate>
            {label}
          </S.Text>
          {count !== undefined && (
            <S.Badge tone="muted" variant="soft" size="xs">
              {String(count)}
            </S.Badge>
          )}
        </S.Stack>
      </S.Button>
      {trailing}
    </S.Stack>
  );
}

function TreeObjectRow({
  icon,
  label,
  meta,
  title,
  onClick,
  menuAnchorId,
  onOpenMenu,
  actionTitle,
}: {
  icon: IconName;
  label: string;
  meta?: string | number;
  title?: string;
  onClick: () => void;
  menuAnchorId?: string;
  onOpenMenu?: () => void;
  actionTitle?: string;
}) {
  return (
    <S.Stack direction="row" align="center" gap={2}>
      <S.Button
        variant="ghost"
        size="xs"
        title={title ?? label}
        layout={{ flex: 1, minWidth: 0 }}
        onClick={onClick}
      >
        <S.Stack direction="row" align="center" gap={6} layout={{ width: '100%' }}>
          <Icon name={icon} size={13} />
          <S.Text variant="body" size="xs" truncate layout={{ flex: 1 }}>
            {label}
          </S.Text>
          {meta !== undefined && (
            <S.Text variant="mono" tone="muted" size="xs">
              {String(meta)}
            </S.Text>
          )}
        </S.Stack>
      </S.Button>
      {menuAnchorId && onOpenMenu && (
        <S.Button
          anchorId={menuAnchorId}
          variant="ghost"
          size="xs"
          title={actionTitle ?? 'Actions'}
          onClick={onOpenMenu}
        >
          ···
        </S.Button>
      )}
    </S.Stack>
  );
}

export function SidebarExplorer({
  connections,
  sessions,
  activeConnectionId,
  connectingId,
  theme,
  t,
  onNewConnection,
  onOpenSqliteFile,
  onExportConnections,
  onImportConnections,
  onConnect,
  onDisconnect,
  onSelectConnection,
  onSwitchDatabase,
  onExpandSchema,
  onExpandTable,
  onOpenTableData,
  onOpenTableStructure,
  onOpenObjectDef,
  onRefreshMaterializedView,
  onCreateDatabase,
  onCreateSchema,
  onInstallExtension,
  onToggleEvent,
  onToggleTrigger,
  onOpenErDiagram,
  onOpenBiStudio,
  onOpenNewQuery,
  onOpenRedisTab,
  onOpenGraphTab,
  onOpenSearchIndex,
  onOpenKvTab,
  onOpenMqTab,
  onOpenMongoCollection,
  onCreateMongoCollection,
  onDropMongoCollection,
  onOpenCreateTable,
  onDumpSchema,
  onExportTable,
  onTruncateTable,
  onDropObject,
  onEditConnection,
  onDuplicateConnection,
  onExportUri,
  onDeleteConnection,
  onSaveSqlite,
  onCopyText,
  onRefreshSchema,
}: SidebarExplorerProps) {
  const [search, setSearch] = useState('');
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [activeMenu, setActiveMenu] = useState<{ anchorId: string; items: ContextMenuItem[] } | null>(null);

  const isExpanded = (key: string, defaultOpen = false) =>
    Object.prototype.hasOwnProperty.call(expandedNodes, key) ? expandedNodes[key] : defaultOpen;

  const toggleNode = (key: string, defaultOpen = false) => {
    setExpandedNodes((prev) => ({ ...prev, [key]: !isExpanded(key, defaultOpen) }));
  };

  const openAnchoredMenu = (anchorId: string, items: ContextMenuItem[]) => {
    setActiveMenu((prev) => (prev?.anchorId === anchorId ? null : { anchorId, items }));
  };

  const q = search.trim().toLowerCase();

  const groupedConnections = useMemo(() => {
    const groups = new Map<string, SavedConnection[]>();
    for (const conn of connections) {
      if (q) {
        const matchConn = `${conn.name} ${conn.host} ${conn.database} ${conn.group} ${conn.engine}`
          .toLowerCase()
          .includes(q);
        const sess = sessions[conn.id];
        const matchObj =
          sess &&
          (Object.values(sess.objectsBySchema).some(
            (c) =>
              c.tables.some((tbl) => tbl.name.toLowerCase().includes(q)) ||
              c.views.some((vw) => vw.name.toLowerCase().includes(q)) ||
              c.routines.some((rt) => rt.name.toLowerCase().includes(q)),
          ) ||
            Object.values(sess.mongoCollectionsByDb).some((cols) =>
              cols.some((col) => col.name.toLowerCase().includes(q)),
            ));
        if (!matchConn && !matchObj) continue;
      }
      const grp = conn.group || '';
      const arr = groups.get(grp) ?? [];
      arr.push(conn);
      groups.set(grp, arr);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => {
      if (a === '') return 1;
      if (b === '') return -1;
      return a.localeCompare(b);
    });
  }, [connections, sessions, q]);

  const buildConnMenuItems = (conn: SavedConnection): ContextMenuItem[] => {
    const sess = sessions[conn.id];
    const online = Boolean(sess);
    return [
      online
        ? { id: 'disconnect', label: t('Disconnect'), onSelect: () => onDisconnect(conn.id) }
        : { id: 'connect', label: t('Connect'), onSelect: () => onConnect(conn) },
      {
        id: 'query',
        label: t('New Query'),
        disabled: !online || conn.engine === 'redis' || conn.engine === 'mongodb',
        onSelect: () => onOpenNewQuery(conn.id),
      },
      ...(online && onOpenBiStudio && conn.engine !== 'redis' && conn.engine !== 'neo4j'
        ? [
            {
              id: 'bi-studio',
              label: t('Open BI Dashboard'),
              onSelect: () => onOpenBiStudio(conn.id),
            },
          ]
        : []),
      ...(online &&
      sess &&
      sess.family !== 'redis' &&
      sess.family !== 'mongodb' &&
      sess.family !== 'graph' &&
      sess.family !== 'search' &&
      sess.family !== 'kv' &&
      sess.family !== 'mq' &&
      conn.engine !== 'sqlite'
        ? [
            ...(onCreateDatabase
              ? [
                  {
                    id: 'create-db',
                    label: t('Create Database'),
                    disabled: Boolean(conn.readOnly),
                    dividerBefore: true,
                    onSelect: () => onCreateDatabase(conn.id),
                  },
                ]
              : []),
            ...(sess.activeDatabase
              ? [
                  {
                    id: 'drop-db',
                    label: `${t('Drop Database')} (${sess.activeDatabase})`,
                    danger: true,
                    disabled: Boolean(conn.readOnly),
                    onSelect: () =>
                      onDropObject(conn.id, sess.activeDatabase, '', sess.activeDatabase, 'database'),
                  },
                ]
              : []),
          ]
        : []),
      ...(online && conn.engine === 'sqlite' && onSaveSqlite
        ? [
            {
              id: 'sqlite-save',
              label: t('Save SQLite File'),
              dividerBefore: true,
              onSelect: () => onSaveSqlite(conn.id, false),
            },
            {
              id: 'sqlite-save-as',
              label: t('Save SQLite As...'),
              onSelect: () => onSaveSqlite(conn.id, true),
            },
          ]
        : []),
      { id: 'edit', label: t('Edit'), dividerBefore: true, onSelect: () => onEditConnection(conn) },
      { id: 'dup', label: t('Duplicate'), onSelect: () => onDuplicateConnection(conn) },
      { id: 'uri', label: t('Export URI'), onSelect: () => onExportUri(conn) },
      {
        id: 'delete',
        label: t('Delete'),
        danger: true,
        dividerBefore: true,
        onSelect: () => onDeleteConnection(conn),
      },
    ];
  };

  const buildSchemaMenuItems = (
    connId: string,
    db: string,
    schema: string,
    readOnly: boolean,
  ): ContextMenuItem[] => [
    { id: 'er', label: t('View ER Diagram'), onSelect: () => onOpenErDiagram(connId, db, schema) },
    ...(onOpenBiStudio
      ? [
          {
            id: 'bi-studio',
            label: t('Open BI Dashboard'),
            onSelect: () => onOpenBiStudio(connId),
          },
        ]
      : []),
    {
      id: 'create-table',
      label: t('Create Table'),
      disabled: readOnly,
      onSelect: () => onOpenCreateTable(connId, db, schema),
    },
    ...(onCreateSchema
      ? [
          {
            id: 'create-schema',
            label: t('Create Schema'),
            disabled: readOnly,
            onSelect: () => onCreateSchema(connId, db),
          },
        ]
      : []),
    { id: 'dump', label: t('Dump Schema SQL'), onSelect: () => onDumpSchema(connId, db, schema) },
    { id: 'copy', label: t('Copy Name'), dividerBefore: true, onSelect: () => onCopyText(schema, schema) },
    { id: 'refresh', label: t('Refresh'), onSelect: () => onRefreshSchema(connId, db, schema) },
    ...(!isSystemSchema({ name: schema })
      ? [
          {
            id: 'drop-schema',
            label: t('Drop Schema'),
            danger: true,
            disabled: readOnly,
            dividerBefore: true,
            onSelect: () => onDropObject(connId, db, schema, schema, 'schema'),
          },
        ]
      : []),
  ];

  const buildTableMenuItems = (
    connId: string,
    db: string,
    schema: string,
    obj: TableSummary | ViewSummary,
    kind: 'table' | 'view',
    readOnly: boolean,
  ): ContextMenuItem[] => {
    const isTable = kind === 'table';
    return [
      { id: 'open-data', label: t('Open Data'), onSelect: () => onOpenTableData(connId, db, schema, obj.name) },
      ...(isTable
        ? [
            {
              id: 'structure',
              label: t('Design Structure'),
              onSelect: () => onOpenTableStructure(connId, db, schema, obj.name),
            },
          ]
        : [
            {
              id: 'view-def',
              label: t('View Definition'),
              onSelect: () =>
                onOpenObjectDef(connId, {
                  objectKind: 'view',
                  database: db,
                  schema,
                  name: obj.name,
                  definition: (obj as ViewSummary).definition || `-- CREATE VIEW ${obj.name}`,
                }),
            },
          ]),
      { id: 'er', label: t('View ER Diagram'), onSelect: () => onOpenErDiagram(connId, db, schema) },
      ...(onOpenBiStudio
        ? [
            {
              id: 'bi-analyze',
              label: t('Analyze in BI Dashboard'),
              onSelect: () => onOpenBiStudio(connId, { database: db, schema, table: obj.name }),
            },
          ]
        : []),
      {
        id: 'copy-name',
        label: t('Copy Name'),
        dividerBefore: true,
        onSelect: () => onCopyText(obj.name, obj.name),
      },
      {
        id: 'gen-select',
        label: t('Generate SELECT'),
        onSelect: () =>
          onOpenNewQuery(
            connId,
            `SELECT * FROM ${schema && schema !== 'main' ? `"${schema}"."${obj.name}"` : `"${obj.name}"`} LIMIT 100;`,
          ),
      },
      {
        id: 'view-ddl',
        label: t('View DDL'),
        onSelect: () => {
          if (isTable) onOpenTableStructure(connId, db, schema, obj.name);
          else {
            onOpenObjectDef(connId, {
              objectKind: 'view',
              database: db,
              schema,
              name: obj.name,
              definition: (obj as ViewSummary).definition || `-- CREATE VIEW ${obj.name}`,
            });
          }
        },
      },
      {
        id: 'export',
        label: t('Export Table'),
        dividerBefore: true,
        onSelect: () => onExportTable(connId, db, schema, obj.name),
      },
      {
        id: 'dump',
        label: t('Dump Schema SQL'),
        onSelect: () => onDumpSchema(connId, db, schema, obj.name),
      },
      ...(isTable
        ? [
            {
              id: 'truncate',
              label: t('Truncate Table'),
              danger: true,
              disabled: readOnly,
              dividerBefore: true,
              onSelect: () => onTruncateTable(connId, db, schema, obj.name),
            },
          ]
        : []),
      {
        id: 'drop',
        label: t('Drop Object'),
        danger: true,
        disabled: readOnly,
        dividerBefore: !isTable,
        onSelect: () => onDropObject(connId, db, schema, obj.name, kind),
      },
      {
        id: 'refresh',
        label: t('Refresh'),
        dividerBefore: true,
        onSelect: () => onRefreshSchema(connId, db, schema),
      },
    ];
  };

  const buildRoutineOrTriggerMenuItems = (
    connId: string,
    engine: string,
    db: string,
    schema: string,
    item: RoutineSummary | TriggerSummary,
    kind: 'routine' | 'trigger',
    readOnly: boolean,
  ): ContextMenuItem[] => {
    const isRoutine = kind === 'routine';
    const routineItem = isRoutine ? (item as RoutineSummary) : null;
    const triggerItem = isRoutine ? null : (item as TriggerSummary);
    const dropKind: DropObjectKind = isRoutine
      ? resolveRoutineDropKind(engine, routineItem!)
      : 'trigger';
    const def = item.definition || `-- ${dropKind.toUpperCase()} ${item.name}`;
    const canDrop = !isRoutine || canDropRoutineObject(engine, routineItem);
    return [
      {
        id: 'view-def',
        label: t('View Definition'),
        onSelect: () =>
          onOpenObjectDef(connId, {
            objectKind: isRoutine ? routineItem!.kind : 'trigger',
            database: db,
            schema,
            name: item.name,
            tableName: triggerItem?.tableName,
            returnType: routineItem?.returnType,
            arguments: routineItem?.arguments,
            language: routineItem?.language,
            timing: triggerItem?.timing,
            event: triggerItem?.event,
            enabled: triggerItem?.enabled,
            definition: def,
          }),
      },
      { id: 'open-query', label: t('Open in Query'), onSelect: () => onOpenNewQuery(connId, def) },
      ...(triggerItem && triggerItem.tableName && onToggleTrigger
        ? [
            {
              id: 'toggle-trigger',
              label: triggerItem.enabled === false ? t('Enable Trigger') : t('Disable Trigger'),
              disabled: readOnly,
              onSelect: () =>
                onToggleTrigger(
                  connId,
                  db,
                  schema,
                  triggerItem.tableName,
                  triggerItem.name,
                  triggerItem.enabled === false,
                ),
            },
          ]
        : []),
      { id: 'copy-name', label: t('Copy Name'), dividerBefore: true, onSelect: () => onCopyText(item.name, item.name) },
      ...(canDrop
        ? [
            {
              id: 'drop',
              label: t('Drop Object'),
              danger: true,
              disabled: readOnly,
              dividerBefore: true,
              onSelect: () =>
                onDropObject(
                  connId,
                  db,
                  schema,
                  item.name,
                  dropKind,
                  triggerItem?.tableName,
                  routineItem?.arguments,
                ),
            },
          ]
        : []),
    ];
  };

  const renderSchemaBranch = (session: ActiveSession, sch: { name: string; isSystem?: boolean }) => {
    const connId = session.connectionId;
    const readOnly = Boolean(session.connection.readOnly);
    const schKey = `sch:${connId}:${session.activeDatabase}:${sch.name}`;
    const open = isExpanded(schKey, sch.name === session.activeSchema && !isSystemSchema(sch));
    const cache = session.objectsBySchema[schemaCacheKey(session.activeDatabase, sch.name)];
    const tables = (cache?.tables ?? []).filter((tbl) => !q || tbl.name.toLowerCase().includes(q));
    const allViews = (cache?.views ?? []).filter((vw) => !q || vw.name.toLowerCase().includes(q));
    const views = allViews.filter((vw) => !vw.isMaterialized);
    const matViews = allViews.filter((vw) => vw.isMaterialized);
    const allRoutines = (cache?.routines ?? []).filter((r) => !q || r.name.toLowerCase().includes(q));
    const functions = allRoutines.filter((r) => r.kind === 'function');
    const procedures = allRoutines.filter((r) => r.kind === 'procedure');
    const triggers = (cache?.triggers ?? []).filter((tr) => !q || tr.name.toLowerCase().includes(q));
    const sequences = (cache?.sequences ?? []).filter((s) => !q || s.name.toLowerCase().includes(q));
    const events = (cache?.events ?? []).filter((ev) => !q || ev.name.toLowerCase().includes(q));
    const customTypes = (cache?.customTypes ?? []).filter((ct) => !q || ct.name.toLowerCase().includes(q));
    const installedExtensions = (cache?.extensions ?? []).filter(
      (ex) => ex.installed && (!q || ex.name.toLowerCase().includes(q)),
    );
    const availableExtensions = (cache?.extensions ?? []).filter(
      (ex) => !ex.installed && (!q || ex.name.toLowerCase().includes(q)),
    );
    const synonyms = (cache?.synonyms ?? []).filter((syn) => !q || syn.name.toLowerCase().includes(q));
    const eventTriggers = (cache?.eventTriggers ?? []).filter((et) => !q || et.name.toLowerCase().includes(q));
    const rules = (cache?.rules ?? []).filter((rl) => !q || rl.name.toLowerCase().includes(q));
    const dictionaries = (cache?.dictionaries ?? []).filter((d) => !q || d.name.toLowerCase().includes(q));
    const schemaIndexes = (cache?.schemaIndexes ?? []).filter((ix) => !q || ix.name.toLowerCase().includes(q));
    const linkedServers = (cache?.linkedServers ?? []).filter((ls) => !q || ls.name.toLowerCase().includes(q));

    const tablesKey = `${schKey}:tables`;
    const viewsKey = `${schKey}:views`;
    const matViewsKey = `${schKey}:matviews`;
    const functionsKey = `${schKey}:functions`;
    const proceduresKey = `${schKey}:procedures`;
    const triggersKey = `${schKey}:triggers`;
    const sequencesKey = `${schKey}:sequences`;
    const eventsKey = `${schKey}:events`;
    const typesKey = `${schKey}:types`;
    const extensionsKey = `${schKey}:extensions`;
    const availExtKey = `${schKey}:extensions:available`;
    const synonymsKey = `${schKey}:synonyms`;
    const eventTriggersKey = `${schKey}:event_triggers`;
    const rulesKey = `${schKey}:rules`;
    const dictionariesKey = `${schKey}:dictionaries`;
    const schemaIndexesKey = `${schKey}:schema_indexes`;
    const linkedServersKey = `${schKey}:linked_servers`;
    const schAnchor = safeAnchorId(schKey);

    return (
      <S.Stack key={sch.name} direction="col" gap={2}>
        <S.Stack direction="row" align="center" gap={2}>
          <S.Button
            variant="ghost"
            size="xs"
            active={sch.name === session.activeSchema}
            layout={{ flex: 1, minWidth: 0 }}
            onClick={() => {
              const willOpen = !open;
              toggleNode(schKey, sch.name === session.activeSchema && !isSystemSchema(sch));
              if (willOpen && !cache?.loaded && !cache?.loading) {
                onExpandSchema(connId, session.activeDatabase, sch.name);
              }
            }}
          >
            <S.Stack direction="row" align="center" gap={5} layout={{ width: '100%' }}>
              <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
              <Icon name="database" size={13} />
              <S.Text variant="body" size="xs" weight="medium" truncate layout={{ flex: 1 }}>
                {sch.name}
              </S.Text>
              {cache?.loading && <Icon name="loader" size={12} />}
            </S.Stack>
          </S.Button>
          <S.Button
            anchorId={schAnchor}
            variant="ghost"
            size="xs"
            title={t('Actions')}
            onClick={() =>
              openAnchoredMenu(schAnchor, buildSchemaMenuItems(connId, session.activeDatabase, sch.name, readOnly))
            }
          >
            ···
          </S.Button>
        </S.Stack>

        {open && (
          <S.Stack direction="col" gap={2} layout={{ pl: 12 }}>
            {/* Tables folder */}
            <TreeFolderRow
              label={t('Tables')}
              count={cache?.tables.length ?? 0}
              open={isExpanded(tablesKey, true)}
              onToggle={() => toggleNode(tablesKey, true)}
            />
            {isExpanded(tablesKey, true) && (
              <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                {tables.map((tbl) => {
                  const tblKey = `${schKey}:tbl:${tbl.name}`;
                  const tblOpen = isExpanded(tblKey, false);
                  const struct = cache?.structures[tbl.name];
                  const idxKey = `${tblKey}:idx`;
                  const fkKey = `${tblKey}:fk`;
                  const tblAnchor = safeAnchorId(tblKey);
                  return (
                    <S.Stack key={tbl.name} direction="col" gap={2}>
                      <S.Stack direction="row" align="center" gap={2}>
                        <S.Button
                          variant="ghost"
                          size="xs"
                          title={`Expand ${tbl.name}`}
                          onClick={() => {
                            const willOpen = !tblOpen;
                            toggleNode(tblKey, false);
                            if (willOpen && !struct) {
                              onExpandTable(connId, session.activeDatabase, sch.name, tbl.name);
                            }
                          }}
                        >
                          <Icon name={tblOpen ? 'chevron-down' : 'chevron-right'} size={12} />
                        </S.Button>
                        <S.Button
                          variant="ghost"
                          size="xs"
                          title={tbl.name}
                          layout={{ flex: 1, minWidth: 0 }}
                          onClick={() => onOpenTableData(connId, session.activeDatabase, sch.name, tbl.name)}
                        >
                          <S.Stack direction="row" align="center" gap={5} layout={{ width: '100%' }}>
                            <Icon name="table" size={13} />
                            <S.Text variant="body" size="xs" truncate layout={{ flex: 1 }}>
                              {tbl.name}
                            </S.Text>
                            {tbl.rowCountEstimate !== undefined && (
                              <S.Text variant="mono" tone="muted" size="xs">
                                {String(tbl.rowCountEstimate)}
                              </S.Text>
                            )}
                          </S.Stack>
                        </S.Button>
                        <S.Button
                          anchorId={tblAnchor}
                          variant="ghost"
                          size="xs"
                          title={t('Actions')}
                          onClick={() =>
                            openAnchoredMenu(
                              tblAnchor,
                              buildTableMenuItems(connId, session.activeDatabase, sch.name, tbl, 'table', readOnly),
                            )
                          }
                        >
                          ···
                        </S.Button>
                      </S.Stack>

                      {tblOpen && (
                        <S.Stack direction="col" gap={2} layout={{ pl: 18, py: 2 }}>
                          {!struct ? (
                            <S.Text variant="caption" tone="muted" size="xs">
                              {t('Loading...')}
                            </S.Text>
                          ) : (
                            <>
                              {struct.columns.map((col) => {
                                const isFk = struct.foreignKeys.some((fk) => fk.columns.includes(col.name));
                                return (
                                  <S.Stack key={col.name} direction="row" align="center" gap={5} layout={{ py: 1 }}>
                                    {col.isPrimaryKey && (
                                      <S.Badge tone="warning" variant="soft" size="xs">
                                        PK
                                      </S.Badge>
                                    )}
                                    {isFk && (
                                      <S.Badge tone="primary" variant="soft" size="xs">
                                        FK
                                      </S.Badge>
                                    )}
                                    <S.Text variant="body" size="xs" truncate layout={{ flex: 1 }}>
                                      {col.name}
                                    </S.Text>
                                    <S.Text variant="mono" tone="muted" size="xs">
                                      {col.dataType}
                                    </S.Text>
                                  </S.Stack>
                                );
                              })}

                              {struct.indexes.length > 0 && (
                                <S.Stack direction="col" gap={2}>
                                  <TreeFolderRow
                                    label={t('Indexes')}
                                    count={struct.indexes.length}
                                    open={isExpanded(idxKey, false)}
                                    onToggle={() => toggleNode(idxKey, false)}
                                  />
                                  {isExpanded(idxKey, false) && (
                                    <S.Stack direction="col" gap={2} layout={{ pl: 12 }}>
                                      {struct.indexes.map((ix) => (
                                        <S.Stack key={ix.name} direction="row" align="center" gap={5}>
                                          {ix.unique && (
                                            <S.Badge tone="warning" variant="soft" size="xs">
                                              UQ
                                            </S.Badge>
                                          )}
                                          <S.Text variant="mono" size="xs" truncate layout={{ flex: 1 }}>
                                            {ix.name}
                                          </S.Text>
                                          <S.Text variant="mono" tone="muted" size="xs">
                                            {ix.columns.join(',')}
                                          </S.Text>
                                        </S.Stack>
                                      ))}
                                    </S.Stack>
                                  )}
                                </S.Stack>
                              )}

                              {struct.foreignKeys.length > 0 && (
                                <S.Stack direction="col" gap={2}>
                                  <TreeFolderRow
                                    label={t('Foreign Keys')}
                                    count={struct.foreignKeys.length}
                                    open={isExpanded(fkKey, false)}
                                    onToggle={() => toggleNode(fkKey, false)}
                                  />
                                  {isExpanded(fkKey, false) && (
                                    <S.Stack direction="col" gap={2} layout={{ pl: 12 }}>
                                      {struct.foreignKeys.map((fk) => (
                                        <S.Stack key={fk.name} direction="row" align="center" gap={5}>
                                          <S.Badge tone="primary" variant="soft" size="xs">
                                            FK
                                          </S.Badge>
                                          <S.Text variant="mono" size="xs" truncate layout={{ flex: 1 }}>
                                            {`${fk.columns.join(',')} → ${fk.referencedTable}`}
                                          </S.Text>
                                        </S.Stack>
                                      ))}
                                    </S.Stack>
                                  )}
                                </S.Stack>
                              )}
                            </>
                          )}
                        </S.Stack>
                      )}
                    </S.Stack>
                  );
                })}
                {tables.length === 0 && (
                  <S.Text variant="caption" tone="muted" size="xs" layout={{ px: 8, py: 2 }}>
                    {t('No results')}
                  </S.Text>
                )}
              </S.Stack>
            )}

            {/* Views folder */}
            {views.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Views')}
                  count={views.length}
                  open={isExpanded(viewsKey, false)}
                  onToggle={() => toggleNode(viewsKey, false)}
                />
                {isExpanded(viewsKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {views.map((vw) => {
                      const anchor = safeAnchorId(`${viewsKey}_${vw.name}`);
                      return (
                        <TreeObjectRow
                          key={vw.name}
                          icon="eye"
                          label={vw.name}
                          onClick={() => onOpenTableData(connId, session.activeDatabase, sch.name, vw.name)}
                          menuAnchorId={anchor}
                          onOpenMenu={() =>
                            openAnchoredMenu(
                              anchor,
                              buildTableMenuItems(connId, session.activeDatabase, sch.name, vw, 'view', readOnly),
                            )
                          }
                        />
                      );
                    })}
                  </S.Stack>
                )}
              </>
            )}

            {/* Materialized Views folder */}
            {matViews.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Materialized Views')}
                  count={matViews.length}
                  open={isExpanded(matViewsKey, false)}
                  onToggle={() => toggleNode(matViewsKey, false)}
                />
                {isExpanded(matViewsKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {matViews.map((mv) => {
                      const anchor = safeAnchorId(`${matViewsKey}_${mv.name}`);
                      return (
                        <TreeObjectRow
                          key={mv.name}
                          icon="eye"
                          label={mv.name}
                          onClick={() =>
                            onOpenObjectDef(connId, {
                              objectKind: 'materialized_view',
                              database: session.activeDatabase,
                              schema: sch.name,
                              name: mv.name,
                              definition: mv.definition || `-- MATERIALIZED VIEW ${mv.name}`,
                            })
                          }
                          menuAnchorId={anchor}
                          onOpenMenu={() =>
                            openAnchoredMenu(anchor, [
                              {
                                id: 'open-data',
                                label: t('Open Data'),
                                onSelect: () => onOpenTableData(connId, session.activeDatabase, sch.name, mv.name),
                              },
                              {
                                id: 'view-def',
                                label: t('View Definition'),
                                onSelect: () =>
                                  onOpenObjectDef(connId, {
                                    objectKind: 'materialized_view',
                                    database: session.activeDatabase,
                                    schema: sch.name,
                                    name: mv.name,
                                    definition: mv.definition || `-- MATERIALIZED VIEW ${mv.name}`,
                                  }),
                              },
                              ...(onRefreshMaterializedView
                                ? [
                                    {
                                      id: 'refresh-mv',
                                      label: t('Refresh Materialized View'),
                                      disabled: readOnly,
                                      onSelect: () =>
                                        onRefreshMaterializedView(connId, session.activeDatabase, sch.name, mv.name),
                                    },
                                  ]
                                : []),
                              {
                                id: 'drop-mv',
                                label: t('Drop Object'),
                                danger: true,
                                disabled: readOnly,
                                dividerBefore: true,
                                onSelect: () =>
                                  onDropObject(connId, session.activeDatabase, sch.name, mv.name, 'materialized_view'),
                              },
                            ])
                          }
                        />
                      );
                    })}
                  </S.Stack>
                )}
              </>
            )}

            {/* Functions folder */}
            {functions.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Functions')}
                  count={functions.length}
                  open={isExpanded(functionsKey, false)}
                  onToggle={() => toggleNode(functionsKey, false)}
                />
                {isExpanded(functionsKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {functions.map((rt, idx) => {
                      const anchor = safeAnchorId(`${functionsKey}_${idx}_${rt.name}`);
                      return (
                        <TreeObjectRow
                          key={`fn:${rt.name}:${rt.arguments ?? ''}`}
                          icon="file-code"
                          label={rt.name}
                          onClick={() =>
                            onOpenObjectDef(connId, {
                              objectKind: 'function',
                              database: session.activeDatabase,
                              schema: sch.name,
                              name: rt.name,
                              returnType: rt.returnType,
                              arguments: rt.arguments,
                              language: rt.language,
                              definition: rt.definition || `-- FUNCTION ${rt.name}(${rt.arguments ?? ''})`,
                            })
                          }
                          menuAnchorId={anchor}
                          onOpenMenu={() =>
                            openAnchoredMenu(
                              anchor,
                              buildRoutineOrTriggerMenuItems(
                                connId,
                                session.connection.engine,
                                session.activeDatabase,
                                sch.name,
                                rt,
                                'routine',
                                readOnly,
                              ),
                            )
                          }
                        />
                      );
                    })}
                  </S.Stack>
                )}
              </>
            )}

            {/* Procedures folder */}
            {procedures.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Procedures')}
                  count={procedures.length}
                  open={isExpanded(proceduresKey, false)}
                  onToggle={() => toggleNode(proceduresKey, false)}
                />
                {isExpanded(proceduresKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {procedures.map((rt, idx) => {
                      const anchor = safeAnchorId(`${proceduresKey}_${idx}_${rt.name}`);
                      return (
                        <TreeObjectRow
                          key={`proc:${rt.name}:${rt.arguments ?? ''}`}
                          icon="play"
                          label={rt.name}
                          onClick={() =>
                            onOpenObjectDef(connId, {
                              objectKind: 'procedure',
                              database: session.activeDatabase,
                              schema: sch.name,
                              name: rt.name,
                              returnType: rt.returnType,
                              arguments: rt.arguments,
                              language: rt.language,
                              definition: rt.definition || `-- PROCEDURE ${rt.name}(${rt.arguments ?? ''})`,
                            })
                          }
                          menuAnchorId={anchor}
                          onOpenMenu={() =>
                            openAnchoredMenu(
                              anchor,
                              buildRoutineOrTriggerMenuItems(
                                connId,
                                session.connection.engine,
                                session.activeDatabase,
                                sch.name,
                                rt,
                                'routine',
                                readOnly,
                              ),
                            )
                          }
                        />
                      );
                    })}
                  </S.Stack>
                )}
              </>
            )}

            {/* Triggers folder */}
            {triggers.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Triggers')}
                  count={triggers.length}
                  open={isExpanded(triggersKey, false)}
                  onToggle={() => toggleNode(triggersKey, false)}
                />
                {isExpanded(triggersKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {triggers.map((tr, idx) => {
                      const anchor = safeAnchorId(`${triggersKey}_${idx}_${tr.name}`);
                      return (
                        <TreeObjectRow
                          key={`${tr.tableName}:${tr.name}`}
                          icon="sparkles"
                          label={tr.name}
                          meta={tr.tableName}
                          onClick={() =>
                            onOpenObjectDef(connId, {
                              objectKind: 'trigger',
                              database: session.activeDatabase,
                              schema: sch.name,
                              name: tr.name,
                              tableName: tr.tableName,
                              timing: tr.timing,
                              event: tr.event,
                              enabled: tr.enabled,
                              definition: tr.definition || `-- TRIGGER ${tr.name} ON ${tr.tableName}`,
                            })
                          }
                          menuAnchorId={anchor}
                          onOpenMenu={() =>
                            openAnchoredMenu(
                              anchor,
                              buildRoutineOrTriggerMenuItems(
                                connId,
                                session.connection.engine,
                                session.activeDatabase,
                                sch.name,
                                tr,
                                'trigger',
                                readOnly,
                              ),
                            )
                          }
                        />
                      );
                    })}
                  </S.Stack>
                )}
              </>
            )}

            {/* Sequences folder */}
            {sequences.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Sequences')}
                  count={sequences.length}
                  open={isExpanded(sequencesKey, false)}
                  onToggle={() => toggleNode(sequencesKey, false)}
                />
                {isExpanded(sequencesKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {sequences.map((seq) => {
                      const anchor = safeAnchorId(`${sequencesKey}_${seq.name}`);
                      return (
                        <TreeObjectRow
                          key={seq.name}
                          icon="key"
                          label={seq.name}
                          meta={seq.lastValue != null ? seq.lastValue : undefined}
                          onClick={() =>
                            onOpenObjectDef(connId, {
                              objectKind: 'sequence',
                              database: session.activeDatabase,
                              schema: sch.name,
                              name: seq.name,
                              definition: seq.definition || `-- SEQUENCE ${seq.name}`,
                            })
                          }
                          menuAnchorId={anchor}
                          onOpenMenu={() =>
                            openAnchoredMenu(anchor, [
                              {
                                id: 'seq-def',
                                label: t('View Definition'),
                                onSelect: () =>
                                  onOpenObjectDef(connId, {
                                    objectKind: 'sequence',
                                    database: session.activeDatabase,
                                    schema: sch.name,
                                    name: seq.name,
                                    definition: seq.definition || `-- SEQUENCE ${seq.name}`,
                                  }),
                              },
                              {
                                id: 'seq-drop',
                                label: t('Drop Object'),
                                danger: true,
                                disabled: readOnly,
                                dividerBefore: true,
                                onSelect: () =>
                                  onDropObject(connId, session.activeDatabase, sch.name, seq.name, 'sequence'),
                              },
                            ])
                          }
                        />
                      );
                    })}
                  </S.Stack>
                )}
              </>
            )}

            {/* MySQL Scheduled Events folder */}
            {events.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Events')}
                  count={events.length}
                  open={isExpanded(eventsKey, false)}
                  onToggle={() => toggleNode(eventsKey, false)}
                />
                {isExpanded(eventsKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {events.map((ev) => {
                      const evEnabled = ev.status !== 'DISABLED';
                      const anchor = safeAnchorId(`${eventsKey}_${ev.name}`);
                      return (
                        <TreeObjectRow
                          key={ev.name}
                          icon="history"
                          label={ev.name}
                          meta={ev.status}
                          onClick={() =>
                            onOpenObjectDef(connId, {
                              objectKind: 'event',
                              database: session.activeDatabase,
                              schema: sch.name,
                              name: ev.name,
                              enabled: evEnabled,
                              definition: ev.definition || `-- EVENT ${ev.name}`,
                            })
                          }
                          menuAnchorId={anchor}
                          onOpenMenu={() =>
                            openAnchoredMenu(anchor, [
                              {
                                id: 'ev-def',
                                label: t('View Definition'),
                                onSelect: () =>
                                  onOpenObjectDef(connId, {
                                    objectKind: 'event',
                                    database: session.activeDatabase,
                                    schema: sch.name,
                                    name: ev.name,
                                    enabled: evEnabled,
                                    definition: ev.definition || `-- EVENT ${ev.name}`,
                                  }),
                              },
                              ...(onToggleEvent
                                ? [
                                    {
                                      id: 'ev-toggle',
                                      label: evEnabled ? t('Disable Event') : t('Enable Event'),
                                      disabled: readOnly,
                                      onSelect: () =>
                                        onToggleEvent(connId, session.activeDatabase, sch.name, ev.name, !evEnabled),
                                    },
                                  ]
                                : []),
                              {
                                id: 'ev-copy',
                                label: t('Copy Name'),
                                dividerBefore: true,
                                onSelect: () => onCopyText(ev.name, ev.name),
                              },
                              {
                                id: 'ev-drop',
                                label: t('Drop Object'),
                                danger: true,
                                disabled: readOnly,
                                dividerBefore: true,
                                onSelect: () =>
                                  onDropObject(connId, session.activeDatabase, sch.name, ev.name, 'event'),
                              },
                            ])
                          }
                        />
                      );
                    })}
                  </S.Stack>
                )}
              </>
            )}

            {/* Custom Types folder */}
            {customTypes.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Custom Types')}
                  count={customTypes.length}
                  open={isExpanded(typesKey, false)}
                  onToggle={() => toggleNode(typesKey, false)}
                />
                {isExpanded(typesKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {customTypes.map((ct) => {
                      const anchor = safeAnchorId(`${typesKey}_${ct.name}`);
                      return (
                        <TreeObjectRow
                          key={ct.name}
                          icon="settings"
                          label={ct.name}
                          meta={ct.kind}
                          onClick={() =>
                            onOpenObjectDef(connId, {
                              objectKind: 'custom_type',
                              database: session.activeDatabase,
                              schema: sch.name,
                              name: ct.name,
                              definition: ct.definition || `-- TYPE ${ct.name} (${ct.kind})`,
                            })
                          }
                          menuAnchorId={anchor}
                          onOpenMenu={() =>
                            openAnchoredMenu(anchor, [
                              {
                                id: 'ct-def',
                                label: t('View Definition'),
                                onSelect: () =>
                                  onOpenObjectDef(connId, {
                                    objectKind: 'custom_type',
                                    database: session.activeDatabase,
                                    schema: sch.name,
                                    name: ct.name,
                                    definition: ct.definition || `-- TYPE ${ct.name} (${ct.kind})`,
                                  }),
                              },
                              {
                                id: 'ct-copy',
                                label: t('Copy Name'),
                                dividerBefore: true,
                                onSelect: () => onCopyText(ct.name, ct.name),
                              },
                              {
                                id: 'ct-drop',
                                label: t('Drop Object'),
                                danger: true,
                                disabled: readOnly,
                                dividerBefore: true,
                                onSelect: () =>
                                  onDropObject(connId, session.activeDatabase, sch.name, ct.name, 'custom_type'),
                              },
                            ])
                          }
                        />
                      );
                    })}
                  </S.Stack>
                )}
              </>
            )}

            {/* Extensions folder */}
            {(installedExtensions.length > 0 || availableExtensions.length > 0) && (
              <>
                <TreeFolderRow
                  label={t('Extensions')}
                  count={installedExtensions.length}
                  open={isExpanded(extensionsKey, false)}
                  onToggle={() => toggleNode(extensionsKey, false)}
                />
                {isExpanded(extensionsKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {installedExtensions.map((ex) => {
                      const anchor = safeAnchorId(`${extensionsKey}_i_${ex.name}`);
                      return (
                        <TreeObjectRow
                          key={`inst:${ex.name}`}
                          icon="settings"
                          label={ex.name}
                          meta={ex.version}
                          onClick={() =>
                            onOpenObjectDef(connId, {
                              objectKind: 'extension',
                              database: session.activeDatabase,
                              schema: ex.schema || sch.name,
                              name: ex.name,
                              definition: `CREATE EXTENSION IF NOT EXISTS "${ex.name}" VERSION '${ex.version}';\n-- ${ex.description ?? ''}`,
                            })
                          }
                          menuAnchorId={anchor}
                          onOpenMenu={() =>
                            openAnchoredMenu(anchor, [
                              {
                                id: 'ex-def',
                                label: t('View Definition'),
                                onSelect: () =>
                                  onOpenObjectDef(connId, {
                                    objectKind: 'extension',
                                    database: session.activeDatabase,
                                    schema: ex.schema || sch.name,
                                    name: ex.name,
                                    definition: `CREATE EXTENSION IF NOT EXISTS "${ex.name}" VERSION '${ex.version}';\n-- ${ex.description ?? ''}`,
                                  }),
                              },
                              {
                                id: 'ex-copy',
                                label: t('Copy Name'),
                                dividerBefore: true,
                                onSelect: () => onCopyText(ex.name, ex.name),
                              },
                              {
                                id: 'ex-drop',
                                label: t('Drop Object'),
                                danger: true,
                                disabled: readOnly,
                                dividerBefore: true,
                                onSelect: () =>
                                  onDropObject(
                                    connId,
                                    session.activeDatabase,
                                    ex.schema || sch.name,
                                    ex.name,
                                    'extension',
                                  ),
                              },
                            ])
                          }
                        />
                      );
                    })}
                    {availableExtensions.length > 0 && (
                      <S.Stack direction="col" gap={2}>
                        <TreeFolderRow
                          label={t('Available')}
                          count={availableExtensions.length}
                          open={isExpanded(availExtKey, false)}
                          onToggle={() => toggleNode(availExtKey, false)}
                        />
                        {isExpanded(availExtKey, false) && (
                          <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                            {availableExtensions.slice(0, 50).map((ex) => {
                              const anchor = safeAnchorId(`${availExtKey}_${ex.name}`);
                              return (
                                <TreeObjectRow
                                  key={`avail:${ex.name}`}
                                  icon="plus"
                                  label={ex.name}
                                  meta={ex.version}
                                  title={ex.description || ex.name}
                                  onClick={() =>
                                    onOpenObjectDef(connId, {
                                      objectKind: 'extension',
                                      database: session.activeDatabase,
                                      schema: sch.name,
                                      name: ex.name,
                                      definition: `CREATE EXTENSION IF NOT EXISTS "${ex.name}";\n-- Available v${ex.version}${ex.description ? `: ${ex.description}` : ''}`,
                                    })
                                  }
                                  menuAnchorId={anchor}
                                  onOpenMenu={() =>
                                    openAnchoredMenu(anchor, [
                                      ...(onInstallExtension
                                        ? [
                                            {
                                              id: 'ex-install',
                                              label: t('Install Extension'),
                                              disabled: readOnly,
                                              onSelect: () =>
                                                onInstallExtension(connId, session.activeDatabase, sch.name, ex.name),
                                            },
                                          ]
                                        : []),
                                      {
                                        id: 'ex-copy',
                                        label: t('Copy Name'),
                                        onSelect: () => onCopyText(ex.name, ex.name),
                                      },
                                    ])
                                  }
                                />
                              );
                            })}
                          </S.Stack>
                        )}
                      </S.Stack>
                    )}
                  </S.Stack>
                )}
              </>
            )}

            {/* Synonyms folder */}
            {synonyms.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Synonyms')}
                  count={synonyms.length}
                  open={isExpanded(synonymsKey, false)}
                  onToggle={() => toggleNode(synonymsKey, false)}
                />
                {isExpanded(synonymsKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {synonyms.map((syn) => {
                      const anchor = safeAnchorId(`${synonymsKey}_${syn.name}`);
                      return (
                        <TreeObjectRow
                          key={syn.name}
                          icon="arrow-right"
                          label={syn.name}
                          onClick={() =>
                            onOpenObjectDef(connId, {
                              objectKind: 'synonym',
                              database: session.activeDatabase,
                              schema: sch.name,
                              name: syn.name,
                              definition: `CREATE SYNONYM [${sch.name}].[${syn.name}] FOR ${syn.baseObject};`,
                            })
                          }
                          menuAnchorId={anchor}
                          onOpenMenu={() =>
                            openAnchoredMenu(anchor, [
                              {
                                id: 'syn-def',
                                label: t('View Definition'),
                                onSelect: () =>
                                  onOpenObjectDef(connId, {
                                    objectKind: 'synonym',
                                    database: session.activeDatabase,
                                    schema: sch.name,
                                    name: syn.name,
                                    definition: `CREATE SYNONYM [${sch.name}].[${syn.name}] FOR ${syn.baseObject};`,
                                  }),
                              },
                              {
                                id: 'syn-copy',
                                label: t('Copy Name'),
                                dividerBefore: true,
                                onSelect: () => onCopyText(syn.name, syn.name),
                              },
                              {
                                id: 'syn-drop',
                                label: t('Drop Object'),
                                danger: true,
                                disabled: readOnly,
                                dividerBefore: true,
                                onSelect: () =>
                                  onDropObject(connId, session.activeDatabase, sch.name, syn.name, 'synonym'),
                              },
                            ])
                          }
                        />
                      );
                    })}
                  </S.Stack>
                )}
              </>
            )}

            {/* Event Triggers folder */}
            {eventTriggers.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Event Triggers')}
                  count={eventTriggers.length}
                  open={isExpanded(eventTriggersKey, false)}
                  onToggle={() => toggleNode(eventTriggersKey, false)}
                />
                {isExpanded(eventTriggersKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {eventTriggers.map((et) => (
                      <TreeObjectRow
                        key={et.name}
                        icon="sparkles"
                        label={et.name}
                        meta={et.event}
                        onClick={() =>
                          onOpenObjectDef(connId, {
                            objectKind: 'event_trigger',
                            database: session.activeDatabase,
                            schema: sch.name,
                            name: et.name,
                            event: et.event,
                            enabled: et.enabled,
                            definition: et.definition || `-- EVENT TRIGGER ${et.name} ON ${et.event}`,
                          })
                        }
                      />
                    ))}
                  </S.Stack>
                )}
              </>
            )}

            {/* Rules folder */}
            {rules.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Rules')}
                  count={rules.length}
                  open={isExpanded(rulesKey, false)}
                  onToggle={() => toggleNode(rulesKey, false)}
                />
                {isExpanded(rulesKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {rules.map((rl) => (
                      <TreeObjectRow
                        key={`${rl.tableName}:${rl.name}`}
                        icon="file-code"
                        label={rl.name}
                        meta={rl.tableName}
                        onClick={() =>
                          onOpenObjectDef(connId, {
                            objectKind: 'rule',
                            database: session.activeDatabase,
                            schema: sch.name,
                            name: rl.name,
                            tableName: rl.tableName,
                            definition: rl.definition || `-- RULE ${rl.name} ON ${rl.tableName}`,
                          })
                        }
                      />
                    ))}
                  </S.Stack>
                )}
              </>
            )}

            {/* Dictionaries folder */}
            {dictionaries.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Dictionaries')}
                  count={dictionaries.length}
                  open={isExpanded(dictionariesKey, false)}
                  onToggle={() => toggleNode(dictionariesKey, false)}
                />
                {isExpanded(dictionariesKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {dictionaries.map((d) => (
                      <TreeObjectRow
                        key={d.name}
                        icon="database"
                        label={d.name}
                        meta={d.status}
                        onClick={() =>
                          onOpenObjectDef(connId, {
                            objectKind: 'dictionary',
                            database: session.activeDatabase,
                            schema: sch.name,
                            name: d.name,
                            definition: `-- ClickHouse Dictionary ${d.database}.${d.name}\n-- Type: ${d.type ?? 'n/a'} · Status: ${d.status ?? 'n/a'} · Elements: ${d.elementCount ?? 0}\n-- Source: ${d.source ?? 'n/a'}`,
                          })
                        }
                      />
                    ))}
                  </S.Stack>
                )}
              </>
            )}

            {/* Schema Indexes folder */}
            {schemaIndexes.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Indexes')}
                  count={schemaIndexes.length}
                  open={isExpanded(schemaIndexesKey, false)}
                  onToggle={() => toggleNode(schemaIndexesKey, false)}
                />
                {isExpanded(schemaIndexesKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {schemaIndexes.map((ix) => {
                      const anchor = safeAnchorId(`${schemaIndexesKey}_${ix.name}`);
                      return (
                        <TreeObjectRow
                          key={ix.name}
                          icon="key"
                          label={ix.name}
                          meta={ix.tableName}
                          onClick={() =>
                            onOpenObjectDef(connId, {
                              objectKind: 'index',
                              database: session.activeDatabase,
                              schema: sch.name,
                              name: ix.name,
                              tableName: ix.tableName,
                              definition: ix.definition || `-- INDEX ${ix.name} ON ${ix.tableName}`,
                            })
                          }
                          menuAnchorId={anchor}
                          onOpenMenu={() =>
                            openAnchoredMenu(anchor, [
                              {
                                id: 'ix-def',
                                label: t('View Definition'),
                                onSelect: () =>
                                  onOpenObjectDef(connId, {
                                    objectKind: 'index',
                                    database: session.activeDatabase,
                                    schema: sch.name,
                                    name: ix.name,
                                    tableName: ix.tableName,
                                    definition: ix.definition || `-- INDEX ${ix.name} ON ${ix.tableName}`,
                                  }),
                              },
                              {
                                id: 'ix-copy',
                                label: t('Copy Name'),
                                dividerBefore: true,
                                onSelect: () => onCopyText(ix.name, ix.name),
                              },
                              {
                                id: 'ix-drop',
                                label: t('Drop Object'),
                                danger: true,
                                disabled: readOnly,
                                dividerBefore: true,
                                onSelect: () =>
                                  onDropObject(
                                    connId,
                                    session.activeDatabase,
                                    sch.name,
                                    ix.name,
                                    'index',
                                    ix.tableName,
                                  ),
                              },
                            ])
                          }
                        />
                      );
                    })}
                  </S.Stack>
                )}
              </>
            )}

            {/* Linked Servers folder */}
            {linkedServers.length > 0 && (
              <>
                <TreeFolderRow
                  label={t('Linked Servers')}
                  count={linkedServers.length}
                  open={isExpanded(linkedServersKey, false)}
                  onToggle={() => toggleNode(linkedServersKey, false)}
                />
                {isExpanded(linkedServersKey, false) && (
                  <S.Stack direction="col" gap={2} layout={{ pl: 10 }}>
                    {linkedServers.map((ls) => (
                      <TreeObjectRow
                        key={ls.name}
                        icon="server"
                        label={ls.name}
                        meta={ls.product}
                        onClick={() =>
                          onOpenObjectDef(connId, {
                            objectKind: 'linked_server',
                            database: session.activeDatabase,
                            schema: sch.name,
                            name: ls.name,
                            definition: `-- Linked Server: ${ls.name}\n-- Product: ${ls.product ?? 'n/a'}\n-- Provider: ${ls.provider ?? 'n/a'}\n-- Data Source: ${ls.dataSource ?? 'n/a'}\n-- Catalog: ${ls.catalog ?? 'n/a'}`,
                          })
                        }
                      />
                    ))}
                  </S.Stack>
                )}
              </>
            )}
          </S.Stack>
        )}
      </S.Stack>
    );
  };

  const renderSessionExplorer = (session: ActiveSession) => {
    const connId = session.connectionId;
    const readOnly = Boolean(session.connection.readOnly);

    if (session.family === 'redis') {
      const ksMap = new Map((session.redisInfo?.keyspace ?? []).map((k) => [k.db, k.keys]));
      return (
        <S.Stack direction="col" gap={6} layout={{ pl: 10, pt: 4, pb: 4 }}>
          <S.Select
            size="xs"
            value={session.activeDatabase}
            options={Array.from({ length: 16 }, (_, i) => {
              const count = ksMap.get(i);
              return {
                value: `DB ${i}`,
                label: count !== undefined ? `DB ${i} (${count})` : `DB ${i}`,
              };
            })}
            onChange={(val) => {
              const dbNum = Number(val.replace(/^DB\s*/i, '')) || 0;
              onSwitchDatabase(connId, `DB ${dbNum}`);
              onOpenRedisTab(connId, dbNum);
            }}
          />
          <S.Button variant="secondary" size="xs" onClick={() => onOpenRedisTab(connId)}>
            <Icon name="key" size={13} />
            {t('Open Redis Browser')}
          </S.Button>
        </S.Stack>
      );
    }

    if (session.family === 'mongodb') {
      const collections = session.mongoCollectionsByDb[session.activeDatabase] ?? [];
      const filteredCols = q
        ? collections.filter((c) => c.name.toLowerCase().includes(q))
        : collections;
      return (
        <S.Stack direction="col" gap={4} layout={{ pl: 10, pt: 4, pb: 4 }}>
          <S.Select
            size="xs"
            value={session.activeDatabase}
            options={session.databases.map((db) => ({ value: db.name, label: db.name }))}
            onChange={(val) => onSwitchDatabase(connId, val)}
          />
          <S.Stack direction="row" align="center" gap={6} layout={{ px: 4, pt: 2 }}>
            <S.Text variant="caption" tone="muted" weight="semibold" size="xs">
              {t('Collections')}
            </S.Text>
            <S.Badge tone="muted" variant="soft" size="xs">
              {String(collections.length)}
            </S.Badge>
            <Spacer />
            {!readOnly && (
              <S.Button
                variant="ghost"
                size="xs"
                title={t('Create Collection')}
                onClick={() => onCreateMongoCollection(connId, session.activeDatabase)}
              >
                <Icon name="plus" size={12} />
              </S.Button>
            )}
          </S.Stack>
          {filteredCols.map((col) => {
            const anchor = safeAnchorId(`mongo_${connId}_${session.activeDatabase}_${col.name}`);
            return (
              <TreeObjectRow
                key={col.name}
                icon="table"
                label={col.name}
                onClick={() => onOpenMongoCollection(connId, session.activeDatabase, col.name)}
                menuAnchorId={anchor}
                onOpenMenu={() =>
                  openAnchoredMenu(anchor, [
                    {
                      id: 'open',
                      label: t('Open Data'),
                      onSelect: () => onOpenMongoCollection(connId, session.activeDatabase, col.name, 'documents'),
                    },
                    {
                      id: 'schema',
                      label: t('Analyze Schema'),
                      onSelect: () => onOpenMongoCollection(connId, session.activeDatabase, col.name, 'schema'),
                    },
                    {
                      id: 'indexes',
                      label: t('Indexes'),
                      onSelect: () => onOpenMongoCollection(connId, session.activeDatabase, col.name, 'indexes'),
                    },
                    {
                      id: 'copy',
                      label: t('Copy Name'),
                      dividerBefore: true,
                      onSelect: () => onCopyText(col.name, col.name),
                    },
                    {
                      id: 'drop',
                      label: t('Drop Collection'),
                      danger: true,
                      disabled: readOnly,
                      dividerBefore: true,
                      onSelect: () => onDropMongoCollection(connId, session.activeDatabase, col.name),
                    },
                  ])
                }
              />
            );
          })}
          {filteredCols.length === 0 && (
            <S.Text variant="caption" tone="muted" size="xs" layout={{ px: 6 }}>
              {t('No results')}
            </S.Text>
          )}
        </S.Stack>
      );
    }

    if (session.family === 'graph') {
      const gSchema = session.graphSchemaByDb?.[session.activeDatabase];
      const labels = gSchema?.labels ?? [];
      const rels = gSchema?.relationshipTypes ?? [];
      const filteredLabels = q ? labels.filter((l) => l.label.toLowerCase().includes(q)) : labels;
      const filteredRels = q ? rels.filter((r) => r.toLowerCase().includes(q)) : rels;
      return (
        <S.Stack direction="col" gap={4} layout={{ pl: 10, pt: 4, pb: 4 }}>
          {session.databases.length > 1 && (
            <S.Select
              size="xs"
              value={session.activeDatabase}
              options={session.databases.map((db) => ({ value: db.name, label: db.name }))}
              onChange={(val) => onSwitchDatabase(connId, val)}
            />
          )}
          <S.Button variant="secondary" size="xs" onClick={() => onOpenGraphTab?.(connId)}>
            <Icon name="sparkles" size={13} />
            {t('Open Cypher Graph')}
          </S.Button>
          <S.Stack direction="row" align="center" gap={6} layout={{ px: 4, pt: 4 }}>
            <S.Text variant="caption" tone="muted" weight="semibold" size="xs">
              {t('Node Labels')}
            </S.Text>
            <S.Badge tone="muted" variant="soft" size="xs">
              {String(labels.length)}
            </S.Badge>
          </S.Stack>
          {filteredLabels.map((lbl) => (
            <TreeObjectRow
              key={`lbl:${lbl.label}`}
              icon="table"
              label={`:${lbl.label}`}
              meta={lbl.count}
              onClick={() =>
                onOpenGraphTab?.(
                  connId,
                  `MATCH (n:\`${lbl.label.replaceAll('`', '``')}\`) OPTIONAL MATCH (n)-[r]-(m) RETURN n, r, m LIMIT 25`,
                )
              }
            />
          ))}
          <S.Stack direction="row" align="center" gap={6} layout={{ px: 4, pt: 4 }}>
            <S.Text variant="caption" tone="muted" weight="semibold" size="xs">
              {t('Relationships')}
            </S.Text>
            <S.Badge tone="muted" variant="soft" size="xs">
              {String(rels.length)}
            </S.Badge>
          </S.Stack>
          {filteredRels.map((rel) => (
            <TreeObjectRow
              key={`rel:${rel}`}
              icon="arrow-right"
              label={rel}
              onClick={() =>
                onOpenGraphTab?.(
                  connId,
                  `MATCH (a)-[r:\`${rel.replaceAll('`', '``')}\`]->(b) RETURN a, r, b LIMIT 25`,
                )
              }
            />
          ))}
        </S.Stack>
      );
    }

    if (session.family === 'search') {
      const indices = session.searchIndices ?? [];
      const filteredIdx = q ? indices.filter((i) => i.name.toLowerCase().includes(q)) : indices;
      return (
        <S.Stack direction="col" gap={4} layout={{ pl: 10, pt: 4, pb: 4 }}>
          <S.Stack direction="row" align="center" gap={6} layout={{ px: 4 }}>
            <S.Text variant="caption" tone="muted" weight="semibold" size="xs">
              {t('Indices / Collections')}
            </S.Text>
            <S.Badge tone="muted" variant="soft" size="xs">
              {String(indices.length)}
            </S.Badge>
          </S.Stack>
          {filteredIdx.map((idx) => (
            <TreeObjectRow
              key={idx.name}
              icon="table"
              label={idx.name}
              meta={idx.docCount}
              onClick={() => onOpenSearchIndex?.(connId, idx.name)}
            />
          ))}
          {filteredIdx.length === 0 && (
            <S.Button variant="secondary" size="xs" onClick={() => onOpenSearchIndex?.(connId, '_all')}>
              <Icon name="search" size={13} />
              {t('Open Search Console')}
            </S.Button>
          )}
        </S.Stack>
      );
    }

    if (session.family === 'kv') {
      const namespaces = session.kvNamespaces ?? [];
      return (
        <S.Stack direction="col" gap={4} layout={{ pl: 10, pt: 4, pb: 4 }}>
          <S.Button
            variant="secondary"
            size="xs"
            onClick={() => onOpenKvTab?.(connId, session.activeDatabase)}
          >
            <Icon name="key" size={13} />
            {t('Open KV Browser')}
          </S.Button>
          {namespaces.length > 0 && (
            <>
              <S.Stack direction="row" align="center" gap={6} layout={{ px: 4, pt: 2 }}>
                <S.Text variant="caption" tone="muted" weight="semibold" size="xs">
                  {t('Namespaces')}
                </S.Text>
                <S.Badge tone="muted" variant="soft" size="xs">
                  {String(namespaces.length)}
                </S.Badge>
              </S.Stack>
              {namespaces.map((ns) => (
                <TreeObjectRow
                  key={ns.id}
                  icon="folder"
                  label={ns.name}
                  onClick={() => onOpenKvTab?.(connId, ns.id)}
                />
              ))}
            </>
          )}
        </S.Stack>
      );
    }

    if (session.family === 'mq') {
      const vhosts = session.mqVhosts ?? ['/'];
      return (
        <S.Stack direction="col" gap={4} layout={{ pl: 10, pt: 4, pb: 4 }}>
          <S.Button
            variant="secondary"
            size="xs"
            onClick={() => onOpenMqTab?.(connId, session.activeDatabase || '/')}
          >
            <Icon name="server" size={13} />
            {t('Open Broker Console')}
          </S.Button>
          <S.Stack direction="row" align="center" gap={6} layout={{ px: 4, pt: 2 }}>
            <S.Text variant="caption" tone="muted" weight="semibold" size="xs">
              {t('VHosts / Topics')}
            </S.Text>
            <S.Badge tone="muted" variant="soft" size="xs">
              {String(vhosts.length)}
            </S.Badge>
          </S.Stack>
          {vhosts.map((vh) => (
            <TreeObjectRow
              key={vh}
              icon="folder"
              label={vh}
              onClick={() => onOpenMqTab?.(connId, vh)}
            />
          ))}
        </S.Stack>
      );
    }

    // Relational Explorer: separate User Schemas & folded System Schemas
    const rawSchemas =
      session.schemas.length > 0 ? session.schemas : [{ name: session.activeSchema || 'main' }];
    const userSchemas = rawSchemas
      .filter((s) => !isSystemSchema(s))
      .sort((a, b) => {
        if (a.name === session.activeSchema || a.name === 'public' || a.name === 'main') return -1;
        if (b.name === session.activeSchema || b.name === 'public' || b.name === 'main') return 1;
        return a.name.localeCompare(b.name);
      });
    const systemSchemas = rawSchemas
      .filter((s) => isSystemSchema(s))
      .sort((a, b) => a.name.localeCompare(b.name));
    const sysGroupKey = `sys:${connId}:${session.activeDatabase}`;
    const sysOpen = isExpanded(sysGroupKey, false);

    return (
      <S.Stack direction="col" gap={4} layout={{ pl: 10, pt: 4, pb: 4, border: 'left' }}>
        {session.databases.length > 1 && (
          <S.Select
            size="xs"
            value={session.activeDatabase}
            options={session.databases.map((db) => ({ value: db.name, label: db.name }))}
            onChange={(val) => onSwitchDatabase(connId, val)}
          />
        )}

        {userSchemas.map((sch) => renderSchemaBranch(session, sch))}

        {systemSchemas.length > 0 && (
          <S.Stack direction="col" gap={2}>
            <TreeFolderRow
              label={t('System Schemas')}
              count={systemSchemas.length}
              open={sysOpen}
              onToggle={() => toggleNode(sysGroupKey, false)}
            />
            {sysOpen && (
              <S.Stack direction="col" gap={2} layout={{ pl: 8 }}>
                {systemSchemas.map((sch) => renderSchemaBranch(session, sch))}
              </S.Stack>
            )}
          </S.Stack>
        )}
      </S.Stack>
    );
  };

  const settingsAnchorId = 'ndb_sidebar_io_menu';

  return (
    <S.Stack
      direction="col"
      layout={{
        width: '100%',
        height: '100%',
        minHeight: 0,
        surface: 'subtle',
        border: 'none',
        radius: 'none',
      }}
    >
      <S.Stack direction="col" gap={6} layout={{ p: 8, flexShrink: 0, border: 'bottom' }}>
        <S.Input
          type="search"
          size="xs"
          placeholder={t('Search connections or objects...')}
          value={search}
          layout={{ width: '100%' }}
          onChange={(val) => setSearch(val)}
        />
        <S.Stack direction="row" align="center" gap={6}>
          <S.Button
            variant="primary"
            size="xs"
            layout={{ flex: 1 }}
            onClick={onNewConnection}
          >
            {`+ ${t('New')}`}
          </S.Button>
          <S.Button
            variant="secondary"
            size="xs"
            title={t('Open Local SQLite File')}
            onClick={onOpenSqliteFile}
          >
            <Icon name="folder" size={12} />
            SQLite
          </S.Button>
          <S.Button
            anchorId={settingsAnchorId}
            variant="ghost"
            size="xs"
            title={t('Import / Export Connections')}
            onClick={() =>
              openAnchoredMenu(settingsAnchorId, [
                { id: 'import-conns', label: t('Import JSON / DBeaver'), onSelect: onImportConnections },
                {
                  id: 'export-conns',
                  label: t('Export Connections JSON'),
                  disabled: connections.length === 0,
                  onSelect: onExportConnections,
                },
              ])
            }
          >
            <Icon name="settings" size={13} />
          </S.Button>
        </S.Stack>
      </S.Stack>

      <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
        {groupedConnections.length === 0 ? (
          <EmptyBox icon="database" title={t('No connections yet')} />
        ) : (
          <S.Stack direction="col" gap={6} layout={{ p: 6 }}>
            {groupedConnections.map(([groupName, groupConns]) => {
              const grpCollapsed = Boolean(groupName && collapsedGroups[groupName]);
              return (
                <S.Stack key={groupName || '__ungrouped'} direction="col" gap={2}>
                  {groupName && (
                    <S.Button
                      variant="ghost"
                      size="xs"
                      layout={{ width: '100%' }}
                      onClick={() =>
                        setCollapsedGroups((prev) => ({ ...prev, [groupName]: !prev[groupName] }))
                      }
                    >
                      <S.Stack direction="row" align="center" gap={5} layout={{ width: '100%' }}>
                        <Icon name={grpCollapsed ? 'chevron-right' : 'chevron-down'} size={12} />
                        <Icon name="folder" size={13} />
                        <S.Text variant="caption" tone="muted" weight="semibold" size="xs" truncate layout={{ flex: 1 }}>
                          {groupName}
                        </S.Text>
                        <S.Badge tone="muted" variant="soft" size="xs">
                          {String(groupConns.length)}
                        </S.Badge>
                      </S.Stack>
                    </S.Button>
                  )}

                  {!grpCollapsed &&
                    groupConns.map((conn) => {
                      const session = sessions[conn.id];
                      const isOnline = Boolean(session);
                      const isActive = activeConnectionId === conn.id;
                      const isBusy = connectingId === conn.id;
                      const connExpanded = isOnline && isExpanded(`conn:${conn.id}`, true);
                      const connAnchor = safeAnchorId(`conn_${conn.id}`);
                      return (
                        <S.Stack key={conn.id} direction="col" gap={2}>
                          <S.Stack direction="row" align="center" gap={2}>
                            <S.Button
                              variant="ghost"
                              size="sm"
                              active={isActive}
                              disabled={isBusy}
                              title={conn.name}
                              layout={{ flex: 1, minWidth: 0 }}
                              onClick={() => {
                                if (!isOnline) {
                                  onConnect(conn);
                                } else {
                                  onSelectConnection(conn.id);
                                  toggleNode(`conn:${conn.id}`, true);
                                }
                              }}
                            >
                              <S.Stack direction="row" align="center" gap={6} layout={{ width: '100%' }}>
                                <EnvColorDot color={conn.color} size={6} />
                                <EngineIcon engine={conn.engine} theme={theme} size={17} />
                                <S.Text variant="body" size="sm" weight={isActive ? 'semibold' : 'medium'} truncate layout={{ flex: 1 }}>
                                  {conn.name}
                                </S.Text>
                                {conn.readOnly && (
                                  <S.Badge tone="warning" variant="soft" size="xs">
                                    RO
                                  </S.Badge>
                                )}
                                {conn.sshTunnel.enabled && (
                                  <S.Badge tone="primary" variant="soft" size="xs">
                                    SSH
                                  </S.Badge>
                                )}
                                {isBusy ? (
                                  <Icon name="loader" size={12} />
                                ) : isOnline ? (
                                  <StatusDot tone="success" size={7} />
                                ) : null}
                              </S.Stack>
                            </S.Button>
                            <S.Button
                              anchorId={connAnchor}
                              variant="ghost"
                              size="xs"
                              title={t('Actions')}
                              onClick={() => openAnchoredMenu(connAnchor, buildConnMenuItems(conn))}
                            >
                              ···
                            </S.Button>
                            {isOnline && (
                              <S.Button
                                variant="ghost"
                                size="xs"
                                title={t('Disconnect')}
                                onClick={() => onDisconnect(conn.id)}
                              >
                                <Icon name="unplug" size={13} />
                              </S.Button>
                            )}
                          </S.Stack>

                          {connExpanded && session && renderSessionExplorer(session)}
                        </S.Stack>
                      );
                    })}
                </S.Stack>
              );
            })}
          </S.Stack>
        )}
      </S.ScrollArea>

      {/* Anchored Explorer Action Menu Popover */}
      <S.Popover
        anchor={activeMenu?.anchorId}
        open={Boolean(activeMenu)}
        width={220}
        maxHeight={380}
        onClose={() => setActiveMenu(null)}
      >
        {activeMenu && (
          <MenuList>
            {activeMenu.items.map((item) => (
              <React.Fragment key={item.id}>
                {item.dividerBefore && <S.Divider />}
                <MenuItem
                  label={item.label}
                  danger={item.danger}
                  disabled={item.disabled}
                  onClick={() => {
                    setActiveMenu(null);
                    item.onSelect();
                  }}
                />
              </React.Fragment>
            ))}
          </MenuList>
        )}
      </S.Popover>
    </S.Stack>
  );
}
