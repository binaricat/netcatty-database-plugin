import * as S from '@netcatty/plugin-sdk/semantic';
import { CodeBlock } from './ui/semanticKit';
import { SqlPreview } from './SqlPreview';
import React, { useState } from 'react';
import type { DatabaseSchemaResult } from './databaseTypes';
import type { Translate } from './i18n';

export function StructureMetadata({
  object,
  t,
}: {
  object: DatabaseSchemaResult['tables'][number];
  t: Translate;
}) {
  const [section, setSection] = useState<'definition' | 'indexes' | 'foreignKeys' | 'triggers'>('definition');
  const [page, setPage] = useState(0);
  const entries =
    section === 'definition'
      ? object.definition
        ? [{ name: object.name, text: object.definition }]
        : []
      : section === 'indexes'
        ? object.indexes?.map((i) => ({
            name: i.name,
            text: [
              i.unique ? 'UNIQUE' : 'INDEX',
              i.columns.map((c) => (c.name ?? '(expression)') + (c.descending ? ' DESC' : ' ASC')).join(', '),
              i.partial ? 'PARTIAL' : '',
              i.definition ?? '',
            ]
              .filter(Boolean)
              .join('\n'),
          }))
        : section === 'foreignKeys'
          ? object.foreignKeys?.map((f) => ({
              name: `${f.columns.map((c) => c.from).join(', ')} → ${f.targetTable}`,
              text:
                f.columns.map((c) => `${c.from} → ${f.targetTable}.${c.to ?? '(primary key)'}`).join('\n') +
                `\nON UPDATE ${f.onUpdate}\nON DELETE ${f.onDelete}\nMATCH ${f.match}`,
            }))
          : object.triggers?.map((tr) => ({ name: tr.name, text: tr.definition }));
  const current = Math.min(page, Math.max(0, (entries?.length ?? 0) - 1));
  return (
    <S.Collapsible title={t('Object details')}>
      <S.Stack direction="col" gap={8}>
        <S.Stack direction="row" align="center" gap={6} wrap>
          <S.Select
            size="xs"
            value={section}
            options={[
              { value: 'definition', label: t('Definition') },
              { value: 'indexes', label: `${t('Indexes')} (${object.indexes?.length ?? '?'})` },
              { value: 'foreignKeys', label: `${t('Foreign keys')} (${object.foreignKeys?.length ?? '?'})` },
              { value: 'triggers', label: `${t('Triggers')} (${object.triggers?.length ?? '?'})` },
            ]}
            onChange={(value) => {
              setSection(value as typeof section);
              setPage(0);
            }}
          />
          {(entries?.length ?? 0) > 1 && (
            <>
              <S.Button variant="secondary" size="xs" disabled={current === 0} onClick={() => setPage(current - 1)}>
                {t('Previous')}
              </S.Button>
              <S.Text variant="caption" tone="muted" size="xs">
                {`${current + 1} / ${entries!.length}`}
              </S.Text>
              <S.Button
                variant="secondary"
                size="xs"
                disabled={current + 1 >= entries!.length}
                onClick={() => setPage(current + 1)}
              >
                {t('Next')}
              </S.Button>
            </>
          )}
        </S.Stack>
        {entries?.length ? (
          <S.Stack direction="col" gap={6}>
            <S.Text variant="body" size="sm" weight="semibold">
              {entries[current].name}
            </S.Text>
            {section === 'foreignKeys' ? (
              <CodeBlock code={entries[current].text.slice(0, 8192)} />
            ) : (
              <SqlPreview segmentBudget={24} label={t('Object metadata')} sql={entries[current].text.slice(0, 8192)} />
            )}
          </S.Stack>
        ) : (
          <S.Text variant="caption" tone="muted" size="sm">
            {t(entries ? 'No objects in this category.' : 'Structure unavailable')}
          </S.Text>
        )}
      </S.Stack>
    </S.Collapsible>
  );
}
