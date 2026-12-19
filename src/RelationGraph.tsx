import * as S from '@netcatty/plugin-sdk/semantic';
import { StatusBanner } from './ui/semanticKit';
import React, { useMemo, useState } from 'react';
import type { DatabaseSchemaResult } from './databaseTypes';
import { buildRelationGraph } from './relationGraphModel';

/** Read-only relationship overview, not a draggable ER editor. */
export function RelationGraph({ schema, locale }: { schema: DatabaseSchemaResult; locale?: string }) {
  const zh = locale?.toLowerCase().startsWith('zh'),
    tr = (en: string, cn: string) => (zh ? cn : en);
  const parsed = useMemo(() => {
    try {
      return { model: buildRelationGraph(schema) };
    } catch {
      return { model: null };
    }
  }, [schema]);
  const [tablePage, setTablePage] = useState(0),
    [edgePage, setEdgePage] = useState(0);
  if (!parsed.model) {
    return (
      <StatusBanner
        tone="danger"
        message={tr(
          'Relationship metadata is invalid or exceeds display limits.',
          '关系元数据无效或超过显示限制。'
        )}
      />
    );
  }
  const { nodes, edges, unknownForeignKeyTables } = parsed.model,
    tp = Math.min(tablePage, Math.max(0, Math.ceil(nodes.length / 4) - 1)),
    ep = Math.min(edgePage, Math.max(0, Math.ceil(edges.length / 6) - 1));
  const paging = (page: number, count: number, per: number, set: (n: number) => void) => (
    <S.Stack direction="row" align="center" gap={6}>
      <S.Button variant="secondary" size="xs" disabled={page === 0} onClick={() => set(page - 1)}>
        {tr('Previous', '上一页')}
      </S.Button>
      <S.Text variant="caption" tone="muted" size="xs">
        {`${page + 1} / ${Math.max(1, Math.ceil(count / per))}`}
      </S.Text>
      <S.Button
        variant="secondary"
        size="xs"
        disabled={(page + 1) * per >= count}
        onClick={() => set(page + 1)}
      >
        {tr('Next', '下一页')}
      </S.Button>
    </S.Stack>
  );
  return (
    <S.Stack direction="col" gap={10}>
      <S.Text variant="h3" size="md" weight="semibold">
        {tr('Read-only table relationships', '只读表关系')}
      </S.Text>
      <S.Text variant="caption" tone="muted" size="xs">
        {tr(
          'Reported foreign keys only. No inferred links or cardinality; this is not a draggable ER editor.',
          '仅展示报告的外键，不推断关联或基数；这不是可拖拽 ER 编辑器。'
        )}
      </S.Text>
      {unknownForeignKeyTables.length > 0 && (
        <StatusBanner
          tone="warning"
          message={`${tr('Foreign-key metadata unavailable for', '以下对象缺少外键元数据')}: ${unknownForeignKeyTables.join(', ')}`}
        />
      )}
      <S.Grid columns={2} gap={8}>
        {nodes.slice(tp * 4, tp * 4 + 4).map((n) => (
          <S.Card key={n.name} padding={10}>
            <S.Stack direction="col" gap={4}>
              <S.Text variant="h3" size="sm" weight="semibold">
                {`${n.name} (${n.kind})`}
              </S.Text>
              <S.Text variant="caption" tone="muted" size="xs">
                {`${tr('Primary key order', '主键顺序')}: ${
                  n.primaryKeyColumns === null
                    ? tr('unknown', '未知')
                    : n.primaryKeyColumns.length
                      ? n.primaryKeyColumns.join(' → ')
                      : tr('none reported', '未报告主键')
                }`}
              </S.Text>
              {n.columns.slice(0, 8).map((c) => (
                <S.Text key={c.name} variant="mono" size="xs">
                  {`${c.primaryKey ? 'PK · ' : ''}${c.name} · ${c.type || tr('type unknown', '类型未知')}`}
                </S.Text>
              ))}
              {n.columns.length > 8 && (
                <S.Text variant="caption" tone="muted" size="xs">
                  {`${tr('Additional columns not shown', '其余列未显示')}: ${n.columns.length - 8}`}
                </S.Text>
              )}
            </S.Stack>
          </S.Card>
        ))}
      </S.Grid>
      {paging(tp, nodes.length, 4, setTablePage)}
      <S.Text variant="h3" size="sm" weight="semibold">
        {`${tr('Foreign-key relations', '外键关联')} (${edges.length})`}
      </S.Text>
      {!edges.length && (
        <S.Text variant="caption" tone="muted" size="sm">
          {tr(
            'No foreign keys in available metadata. Missing metadata does not prove absence.',
            '可用元数据中没有外键；元数据缺失不代表不存在。'
          )}
        </S.Text>
      )}
      {edges.slice(ep * 6, ep * 6 + 6).map((e) => (
        <S.Card key={e.id} padding={10}>
          <S.Stack direction="col" gap={4}>
            <S.Text variant="body" size="sm" weight="semibold">
              {`${e.source} → ${e.target}`}
            </S.Text>
            {e.targetStatus === 'unknown-target' && (
              <S.Text variant="caption" tone="warning" size="xs">
                {tr('Target absent from this schema snapshot', '此结构快照中无目标对象')}
              </S.Text>
            )}
            <S.ScrollArea axis="y" layout={{ maxHeight: 140 }}>
              <S.Stack direction="col" gap={2}>
                {e.pairs.slice(0, 8).map((p, i) => (
                  <S.Text key={i} variant="mono" size="xs">
                    {`${i + 1}. ${p.from}${!p.sourceKnown ? ' (?)' : ''} → ${
                      p.to ?? tr('implicit target column, unresolved', '隐式目标列，未解析')
                    }${p.targetKnown === false ? ' (?)' : ''}`}
                  </S.Text>
                ))}
              </S.Stack>
            </S.ScrollArea>
            {e.pairs.length > 8 && (
              <S.Text variant="caption" tone="muted" size="xs">
                {`${tr('Additional paired columns not shown', '其余配对列未显示')}: ${e.pairs.length - 8}`}
              </S.Text>
            )}
            <S.Text variant="caption" tone="muted" size="xs">
              {`ON UPDATE ${e.onUpdate} · ON DELETE ${e.onDelete} · MATCH ${e.match}`}
            </S.Text>
          </S.Stack>
        </S.Card>
      ))}
      {paging(ep, edges.length, 6, setEdgePage)}
    </S.Stack>
  );
}
