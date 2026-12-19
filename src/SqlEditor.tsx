import * as S from '@netcatty/plugin-sdk/semantic';
import { SqlFormatControls } from './SqlFormatControls';
import React from 'react';
import type { Translate } from './i18n';
import { MAX_SQL_LENGTH } from './sqlDisplay';

export function SqlEditor({
  sql,
  disabled,
  onChange,
  t,
  formatScope,
  locale = 'en',
}: {
  formatScope?: string;
  locale?: string;
  sql: string;
  disabled: boolean;
  onChange: (sql: string) => void;
  t: Translate;
}) {
  return (
    <S.Stack direction="col" gap={6}>
      <S.Text variant="caption" tone="muted" size="xs" weight="medium">
        {t('SQL editor')}
      </S.Text>
      <S.Box border="all" radius="md" overflow="hidden">
        <S.CodeEditor
          value={sql}
          language="sql"
          readOnly={disabled}
          lineNumbers="on"
          minimap={false}
          placeholder={t('SQL statement')}
          height={180}
          onChange={({ value }) => onChange(value.slice(0, MAX_SQL_LENGTH))}
        />
      </S.Box>
      {formatScope && (
        <SqlFormatControls
          scope={formatScope}
          locale={locale}
          sql={sql}
          disabled={disabled}
          composing={false}
          onChange={onChange}
        />
      )}
    </S.Stack>
  );
}
