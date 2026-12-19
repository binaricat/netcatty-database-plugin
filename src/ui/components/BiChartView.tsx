/**
 * Host-rendered `S.BiChart` widget bridge + compact BI chart configuration bar.
 * Shared by `BiAnalyticsTab` and `SqlQueryTab` (both lazy-loaded chunks).
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { PluginBiChartProps } from '@netcatty/plugin-sdk/semantic';
import type { LayoutProps } from '@netcatty/plugin-contract';
import React from 'react';
import type { ColumnMeta } from '../../drivers/types';
import {
  BI_AGGREGATIONS,
  BI_CHART_TYPES,
  BI_VALUE_FORMATS,
  type BiAggregation,
  type BiChartConfig,
  type BiChartType,
  type BiChartValueFormat,
  type BiSortOrder,
  type BiTopN,
} from '../../bi/types';

export type BiChartViewProps = Omit<PluginBiChartProps, 'className' | 'style'> & {
  layout?: LayoutProps;
  height?: number;
};

/** Renders the official host-owned `S.BiChart` (`bi-chart`) widget from `@netcatty/plugin-sdk/semantic`. */
export function BiChartView(props: BiChartViewProps) {
  return <S.BiChart {...props} />;
}

const CHART_TYPE_LABELS: Record<BiChartType, string> = {
  bar: 'Bar',
  'horizontal-bar': 'H-Bar',
  'stacked-bar': 'Stacked',
  line: 'Line',
  area: 'Area',
  pie: 'Pie',
  donut: 'Donut',
  scatter: 'Scatter',
  funnel: 'Funnel',
  combo: 'Combo',
};

export interface BiChartControlsBarProps {
  config: BiChartConfig;
  columns: ColumnMeta[];
  compact?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onChange: (patch: Partial<BiChartConfig>) => void;
}

function ControlField({
  label,
  width,
  children,
}: {
  label: string;
  width?: number;
  children: React.ReactNode;
}) {
  return (
    <S.Stack direction="row" align="center" gap={5} layout={width ? { width } : undefined}>
      <S.Text variant="caption" tone="muted" size="xs" weight="medium">
        {label}
      </S.Text>
      {children}
    </S.Stack>
  );
}

export function BiChartControlsBar({
  config,
  columns,
  compact = false,
  t,
  onChange,
}: BiChartControlsBarProps) {
  const primaryY = config.yFields[0] ?? '';
  const secondaryY = config.yFields[1] ?? '';

  const columnOptions = columns.map((c) => ({ value: c.name, label: c.name }));

  return (
    <S.Stack
      direction="row"
      align="center"
      gap={compact ? 6 : 10}
      wrap
      layout={{ flexShrink: 0 }}
    >
      <ControlField label={t('Chart')}>
        <S.Select
          size="xs"
          value={config.type}
          options={BI_CHART_TYPES.map((ct) => ({ value: ct, label: t(CHART_TYPE_LABELS[ct]) }))}
          onChange={(val) => onChange({ type: val as BiChartType })}
        />
      </ControlField>

      <ControlField label={t('X / Dim')}>
        <S.Select
          size="xs"
          value={config.xField}
          options={columnOptions}
          onChange={(val) => onChange({ xField: val })}
        />
      </ControlField>

      <ControlField label={t('Y / Metric')}>
        <S.Select
          size="xs"
          value={primaryY}
          options={[{ value: '', label: t('(Row Count)') }, ...columnOptions]}
          onChange={(val) => {
            if (!val) {
              onChange({ yFields: [], aggregation: 'count' });
            } else {
              const rest = config.yFields.slice(1).filter((f) => f !== val);
              onChange({ yFields: [val, ...rest] });
            }
          }}
        />
      </ControlField>

      {config.type === 'combo' && columns.length >= 2 && (
        <ControlField label={t('Y2')}>
          <S.Select
            size="xs"
            value={secondaryY}
            options={[
              { value: '', label: t('None') },
              ...columns.filter((c) => c.name !== primaryY).map((c) => ({ value: c.name, label: c.name })),
            ]}
            onChange={(val) => {
              const base = primaryY ? [primaryY] : [];
              onChange({ yFields: val ? [...base, val] : base });
            }}
          />
        </ControlField>
      )}

      {config.type === 'stacked-bar' && columns.length >= 2 && (
        <ControlField label={t('Group')}>
          <S.Select
            size="xs"
            value={config.groupByField ?? ''}
            options={[
              { value: '', label: t('None') },
              ...columns.filter((c) => c.name !== config.xField).map((c) => ({ value: c.name, label: c.name })),
            ]}
            onChange={(val) => onChange({ groupByField: val || undefined })}
          />
        </ControlField>
      )}

      {config.type !== 'scatter' && (
        <ControlField label={t('Agg')}>
          <S.Select
            size="xs"
            value={config.aggregation}
            options={BI_AGGREGATIONS.map((agg) => ({ value: agg, label: agg.toUpperCase() }))}
            onChange={(val) => onChange({ aggregation: val as BiAggregation })}
          />
        </ControlField>
      )}

      {!compact && config.type !== 'scatter' && (
        <>
          <ControlField label={t('Sort')}>
            <S.Select
              size="xs"
              value={config.sort}
              options={[
                { value: 'value-desc', label: t('Value ↓') },
                { value: 'value-asc', label: t('Value ↑') },
                { value: 'label-asc', label: t('Label A-Z') },
                { value: 'none', label: t('Original') },
              ]}
              onChange={(val) => onChange({ sort: val as BiSortOrder })}
            />
          </ControlField>

          <ControlField label={t('Top')}>
            <S.Select
              size="xs"
              value={String(config.topN)}
              options={[
                { value: '10', label: '10' },
                { value: '20', label: '20' },
                { value: '50', label: '50' },
                { value: '0', label: t('All') },
              ]}
              onChange={(val) => onChange({ topN: Number(val) as BiTopN })}
            />
          </ControlField>

          <ControlField label={t('Format')}>
            <S.Select
              size="xs"
              value={config.valueFormat}
              options={BI_VALUE_FORMATS.map((fmt) => ({ value: fmt, label: fmt }))}
              onChange={(val) => onChange({ valueFormat: val as BiChartValueFormat })}
            />
          </ControlField>
        </>
      )}
    </S.Stack>
  );
}
