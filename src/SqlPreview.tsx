import * as S from '@netcatty/plugin-sdk/semantic';
import React, { useMemo } from 'react';
import { tokenizeSql } from './sqlDisplay';

const tokenTone = (kind: string): 'default' | 'muted' | 'primary' | 'success' | 'warning' => {
  if (kind === 'keyword') return 'primary';
  if (kind === 'comment') return 'muted';
  if (kind === 'string') return 'success';
  if (kind === 'number') return 'warning';
  return 'default';
};

/** Read-only SQL, semantic text nodes only. Never HTML, editable overlay or execution. */
export function SqlPreview({
  sql,
  label,
  segmentBudget = 128,
}: {
  sql: string;
  label: string;
  segmentBudget?: number;
}) {
  const tokens = useMemo(() => tokenizeSql(sql, segmentBudget), [sql, segmentBudget]);
  return (
    <S.Stack direction="col" gap={4}>
      {label ? (
        <S.Text variant="caption" tone="muted" size="xs" weight="medium">
          {label}
        </S.Text>
      ) : null}
      <S.ScrollArea
        axis="both"
        layout={{ maxHeight: 240, p: 8, surface: 'subtle', border: 'all', radius: 'md' }}
      >
        <S.Text variant="mono" size="xs" selectable>
          {tokens.map((token, i) =>
            token.kind === 'plain' ? (
              token.text
            ) : (
              <S.Text key={i} variant="mono" size="xs" tone={tokenTone(token.kind)}>
                {token.text}
              </S.Text>
            )
          )}
        </S.Text>
      </S.ScrollArea>
    </S.Stack>
  );
}
