import * as S from '@netcatty/plugin-sdk/semantic';
import { Spacer } from './ui/semanticKit';
import React, { useState } from 'react';
import type { DatabaseQueryResult } from './databaseTypes';
import type { Translate } from './i18n';
import { resultRows } from './resultGridModel';
import { resultCellDisplay } from './resultCellDisplay';

export function InspectedCellValue({ value, offset, t }: { value: unknown; offset: number; t: Translate }) {
  const display = resultCellDisplay(value);
  return (
    <S.Stack direction="col" gap={4}>
      <S.Text variant="caption" size="xs" weight="medium" tone="muted">
        {display.escaped ? t('JSON-escaped cell value') : t('Full cell value')}
      </S.Text>
      {display.escaped && (
        <S.Text variant="caption" tone="muted" size="xs">
          {t('Display escaping only; raw exports retain the original value.')}
        </S.Text>
      )}
      <S.Textarea readOnly value={display.text.slice(offset, offset + 4000)} rows={6} />
    </S.Stack>
  );
}

function GridCellText({ value, t }: { value: unknown; t: Translate }) {
  const display = resultCellDisplay(value);
  const body =
    value === ''
      ? t('Empty string')
      : display.text.slice(0, 256) + (display.text.length > 256 ? '…' : '');
  const tone = value === null || value === '' ? 'muted' : typeof value === 'number' ? 'primary' : 'default';
  return (
    <S.Text variant="mono" size="xs" tone={tone} truncate>
      {display.escaped ? `${t('JSON-escaped')} · ${body}` : body}
    </S.Text>
  );
}

export function ResultGrid({
  result,
  t,
  columnTypes,
  onRowAction,
  busy = false,
}: {
  result: DatabaseQueryResult;
  t: Translate;
  columnTypes?: { name: string; type: string }[];
  onRowAction?: (index: number) => void;
  busy?: boolean;
}) {
  const [filter, setFilter] = useState('');
  const [page, setPage] = useState(0);
  const [columnPage, setColumnPage] = useState(0);
  const [sort, setSort] = useState<number | null>(null);
  const [descending, setDescending] = useState(false);
  const [selected, setSelected] = useState<{ row: number; column: number } | null>(null);
  const [cellPage, setCellPage] = useState(0);
  const rows = resultRows(result.rows, filter, sort, descending);
  const current = Math.min(page, Math.max(0, Math.ceil(rows.length / 20) - 1));
  const colPage = Math.min(columnPage, Math.max(0, Math.ceil(result.columns.length / 8) - 1));
  const start = colPage * 8;
  const visibleColumns = result.columns.slice(start, start + 8);
  const cell = selected ? result.rows[selected.row]?.[selected.column] : undefined;
  const cellText = resultCellDisplay(cell).text;
  const cellOffset = Math.min(cellPage, Math.max(0, Math.ceil(cellText.length / 4000) - 1)) * 4000;
  return (
    <S.Stack direction="col" gap={8}>
      <S.Stack direction="row" align="center" gap={6} wrap>
        <S.Input
          size="xs"
          type="search"
          placeholder={t('Filter returned rows')}
          value={filter}
          layout={{ width: 220 }}
          onChange={(value) => {
            setFilter(value.slice(0, 128));
            setPage(0);
          }}
        />
        <Spacer />
        <S.Stack direction="row" align="center" gap={4}>
          <S.Button
            variant="secondary"
            size="xs"
            title={t('Previous rows')}
            disabled={current === 0}
            onClick={() => setPage(current - 1)}
          >
            ‹
          </S.Button>
          <S.Text variant="caption" tone="muted" size="xs">
            {t('Page {page} / {pages}', { page: current + 1, pages: Math.max(1, Math.ceil(rows.length / 20)) })}
          </S.Text>
          <S.Button
            variant="secondary"
            size="xs"
            title={t('Next rows')}
            disabled={(current + 1) * 20 >= rows.length}
            onClick={() => setPage(current + 1)}
          >
            ›
          </S.Button>
        </S.Stack>
        {result.columns.length > 8 && (
          <S.Stack direction="row" align="center" gap={4}>
            <S.Button
              variant="secondary"
              size="xs"
              title={t('Previous columns')}
              disabled={colPage === 0}
              onClick={() => setColumnPage(colPage - 1)}
            >
              ‹
            </S.Button>
            <S.Text variant="caption" tone="muted" size="xs">
              {`${t('Columns')} ${start + 1}–${Math.min(start + 8, result.columns.length)} / ${result.columns.length}`}
            </S.Text>
            <S.Button
              variant="secondary"
              size="xs"
              title={t('Next columns')}
              disabled={start + 8 >= result.columns.length}
              onClick={() => setColumnPage(colPage + 1)}
            >
              ›
            </S.Button>
          </S.Stack>
        )}
      </S.Stack>

      <S.ScrollArea axis="both" layout={{ surface: 'card', border: 'all', radius: 'md' }}>
        <S.Stack direction="col" gap={0}>
          <S.Grid
            columns={visibleColumns.length + 1}
            gap={4}
            layout={{ px: 8, py: 6, surface: 'subtle', border: 'bottom' }}
          >
            <S.Text variant="caption" tone="muted" size="xs" weight="semibold">
              #
            </S.Text>
            {visibleColumns.map((name, offset) => {
              const colType = columnTypes?.find((c) => c.name === name)?.type;
              return (
                <S.Stack key={offset} direction="col" gap={2}>
                  <S.Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const col = start + offset;
                      setDescending(sort === col ? !descending : false);
                      setSort(col);
                      setPage(0);
                    }}
                  >
                    {`${name}${sort === start + offset ? (descending ? ' ↓' : ' ↑') : ''}`}
                  </S.Button>
                  {colType && (
                    <S.Text variant="caption" tone="muted" size="xs">
                      {colType}
                    </S.Text>
                  )}
                </S.Stack>
              );
            })}
          </S.Grid>

          {rows.slice(current * 20, current * 20 + 20).map(({ row, index }) => (
            <S.Grid
              key={index}
              columns={visibleColumns.length + 1}
              gap={4}
              layout={{ px: 8, py: 4, border: 'bottom' }}
            >
              <S.Box>
                {onRowAction ? (
                  <S.Button
                    variant="ghost"
                    size="xs"
                    disabled={busy}
                    title={t('Edit or delete row {row}', { row: index + 1 })}
                    onClick={() => onRowAction(index)}
                  >
                    {`${index + 1} · ${t('Edit')}`}
                  </S.Button>
                ) : (
                  <S.Text variant="mono" tone="muted" size="xs">
                    {String(index + 1)}
                  </S.Text>
                )}
              </S.Box>
              {row.slice(start, start + 8).map((value, offset) => (
                <S.Button
                  key={offset}
                  variant="ghost"
                  size="xs"
                  title={t('Inspect row {row}, column {column}', { row: index + 1, column: start + offset + 1 })}
                  onClick={() => {
                    setSelected({ row: index, column: start + offset });
                    setCellPage(0);
                  }}
                >
                  <GridCellText value={value} t={t} />
                </S.Button>
              ))}
            </S.Grid>
          ))}

          {!rows.length && (
            <S.Box layout={{ p: 12 }}>
              <S.Text variant="caption" tone="muted" size="sm">
                {t('No rows returned. Try a different filter.')}
              </S.Text>
            </S.Box>
          )}
        </S.Stack>
      </S.ScrollArea>

      {selected && (
        <S.Card padding={10}>
          <S.Stack direction="col" gap={8}>
            <S.Stack direction="row" align="center" gap={8}>
              <S.Text variant="body" size="sm" weight="semibold">
                {`${t('Cell inspector')} · ${result.columns[selected.column]} · ${cell === null ? 'NULL' : typeof cell}`}
              </S.Text>
              <Spacer />
              <S.Button variant="secondary" size="xs" onClick={() => setSelected(null)}>
                {t('Close')}
              </S.Button>
            </S.Stack>
            <InspectedCellValue value={cell} offset={cellOffset} t={t} />
            {cellText.length > 4000 && (
              <S.Stack direction="row" align="center" gap={6}>
                <S.Button variant="secondary" size="xs" disabled={cellOffset === 0} onClick={() => setCellPage(cellPage - 1)}>
                  {t('Previous')}
                </S.Button>
                <S.Text variant="caption" tone="muted" size="xs">
                  {`${cellOffset + 1}–${Math.min(cellOffset + 4000, cellText.length)} / ${cellText.length}`}
                </S.Text>
                <S.Button
                  variant="secondary"
                  size="xs"
                  disabled={cellOffset + 4000 >= cellText.length}
                  onClick={() => setCellPage(cellPage + 1)}
                >
                  {t('Next')}
                </S.Button>
              </S.Stack>
            )}
          </S.Stack>
        </S.Card>
      )}
    </S.Stack>
  );
}
