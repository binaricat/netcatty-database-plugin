/**
 * Reusable Semantic v2 UI Kit for Netcatty Database Workbench.
 * Translates the Netcatty Midnight/Snow visual hierarchy (hairline borders,
 * subtle layered surfaces, compact 24/28/34px controls, crisp typography)
 * into pure `@netcatty/plugin-sdk/semantic` primitives.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import type { LayoutProps } from '@netcatty/plugin-contract';
import React, { type ReactNode } from 'react';
import { Icon, type IconName } from '../Icon';

export type SemanticTone = 'default' | 'muted' | 'primary' | 'success' | 'warning' | 'danger';
export type SemanticSurface = NonNullable<LayoutProps['surface']>;

/** Flexible spacer that pushes subsequent toolbar/row items to the far edge. */
export function Spacer() {
  return <S.Box layout={{ flex: 1, minWidth: 4 }} />;
}

/** Crisp 7px status dot using solid semantic tone surfaces. */
export function StatusDot({
  tone = 'muted',
  size = 7,
}: {
  tone?: 'success' | 'warning' | 'danger' | 'primary' | 'muted';
  size?: number;
}) {
  return (
    <S.Box
      surface={tone}
      radius="full"
      layout={{ width: size, height: size, flexShrink: 0 }}
    />
  );
}

/** Compact workbench toolbar bar with subtle surface and hairline bottom border. */
export function Toolbar({
  children,
  wrap = true,
  subtle = true,
  borderBottom = true,
  px = 10,
  py = 6,
  gap = 6,
}: {
  children: ReactNode;
  wrap?: boolean;
  subtle?: boolean;
  borderBottom?: boolean;
  px?: number;
  py?: number;
  gap?: number;
}) {
  return (
    <S.Stack
      direction="row"
      align="center"
      gap={gap}
      wrap={wrap}
      layout={{
        px,
        py,
        flexShrink: 0,
        surface: subtle ? 'subtle' : 'background',
        border: borderBottom ? 'bottom' : 'none',
      }}
    >
      {children}
    </S.Stack>
  );
}

/** Labeled form field with optional hint or error caption. */
export function FormField({
  label,
  hint,
  error,
  required,
  flex,
  width,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  required?: boolean;
  flex?: number;
  width?: number | string;
  children: ReactNode;
}) {
  return (
    <S.Stack
      direction="col"
      gap={4}
      layout={{
        ...(flex !== undefined ? { flex } : {}),
        ...(width !== undefined ? { width } : {}),
        minWidth: 0,
      }}
    >
      <S.Stack direction="row" align="center" gap={4}>
        <S.Text variant="caption" tone="muted" weight="medium" size="xs">
          {label}
        </S.Text>
        {required && (
          <S.Text variant="caption" tone="danger" size="xs">
            *
          </S.Text>
        )}
      </S.Stack>
      {children}
      {error ? (
        <S.Text variant="caption" tone="danger" size="xs">
          {error}
        </S.Text>
      ) : hint ? (
        <S.Text variant="caption" tone="muted" size="xs">
          {hint}
        </S.Text>
      ) : null}
    </S.Stack>
  );
}

/** Inline banner for info / success / warning / danger status messages. */
export function StatusBanner({
  tone = 'default',
  title,
  message,
  icon,
  actions,
}: {
  tone?: 'default' | 'primary' | 'success' | 'warning' | 'danger';
  title?: string;
  message?: ReactNode;
  icon?: IconName;
  actions?: ReactNode;
}) {
  const surface: SemanticSurface =
    tone === 'danger'
      ? 'danger-soft'
      : tone === 'warning'
        ? 'warning-soft'
        : tone === 'success'
          ? 'success-soft'
          : tone === 'primary'
            ? 'primary-soft'
            : 'subtle';
  const textTone: SemanticTone = tone === 'default' ? 'default' : tone;
  return (
    <S.Stack
      direction="row"
      align="center"
      gap={8}
      layout={{
        px: 10,
        py: 7,
        surface,
        border: 'all',
        radius: 'none',
        flexShrink: 0,
      }}
    >
      {icon && <Icon name={icon} size={14} />}
      <S.Stack direction="col" gap={2} layout={{ flex: 1, minWidth: 0 }}>
        {title && (
          <S.Text variant="body" size="sm" weight="semibold" tone={textTone}>
            {title}
          </S.Text>
        )}
        {message !== undefined && message !== null && (
          typeof message === 'string' ? (
            <S.Text variant="caption" size="sm" tone={textTone} selectable>
              {message}
            </S.Text>
          ) : (
            message
          )
        )}
      </S.Stack>
      {actions && (
        <S.Stack direction="row" align="center" gap={6} layout={{ flexShrink: 0 }}>
          {actions}
        </S.Stack>
      )}
    </S.Stack>
  );
}

/** Docked right aside drawer shell (or standalone modal surface) with sticky header/footer. */
export function DrawerShell({
  title,
  subtitle,
  icon,
  badge,
  width = 430,
  standalone = false,
  headerActions,
  footer,
  onClose,
  closeLabel = 'Close',
  children,
}: {
  title: string;
  subtitle?: string;
  icon?: IconName;
  badge?: string;
  width?: number | string;
  standalone?: boolean;
  headerActions?: ReactNode;
  footer?: ReactNode;
  onClose?: () => void;
  closeLabel?: string;
  children: ReactNode;
}) {
  return (
    <S.Stack
      direction="col"
      layout={{
        width: standalone ? '100%' : width,
        height: '100%',
        flexShrink: 0,
        surface: 'card',
        border: standalone ? 'none' : 'left',
      }}
    >
      <S.Stack
        direction="row"
        align="center"
        gap={8}
        layout={{
          px: 14,
          py: 10,
          flexShrink: 0,
          surface: 'subtle',
          border: 'bottom',
        }}
      >
        {icon && <Icon name={icon} size={15} />}
        <S.Stack direction="col" gap={1} layout={{ flex: 1, minWidth: 0 }}>
          <S.Stack direction="row" align="center" gap={6}>
            <S.Text variant="h3" size="md" weight="semibold" truncate>
              {title}
            </S.Text>
            {badge && (
              <S.Badge tone="primary" variant="soft" size="xs">
                {badge}
              </S.Badge>
            )}
          </S.Stack>
          {subtitle && (
            <S.Text variant="caption" tone="muted" size="xs" truncate>
              {subtitle}
            </S.Text>
          )}
        </S.Stack>
        {headerActions}
        {onClose && (
          <S.Button
            variant="ghost"
            size="xs"
            title={closeLabel}
            onClick={onClose}
          >
            <Icon name="x" size={14} />
          </S.Button>
        )}
      </S.Stack>

      <S.ScrollArea axis="y" layout={{ flex: 1, minHeight: 0 }}>
        <S.Stack direction="col" gap={12} layout={{ p: 14 }}>
          {children}
        </S.Stack>
      </S.ScrollArea>

      {footer && (
        <S.Stack
          direction="row"
          align="center"
          justify="end"
          gap={8}
          layout={{
            px: 14,
            py: 10,
            flexShrink: 0,
            surface: 'subtle',
            border: 'top',
          }}
        >
          {footer}
        </S.Stack>
      )}
    </S.Stack>
  );
}

/** Section header row with title, optional count pill, and right-aligned actions. */
export function SectionHeader({
  title,
  count,
  subtitle,
  actions,
}: {
  title: string;
  count?: number | string;
  subtitle?: string;
  actions?: ReactNode;
}) {
  return (
    <S.Stack direction="row" align="center" gap={8} layout={{ flexShrink: 0 }}>
      <S.Text variant="h3" size="sm" weight="semibold">
        {title}
      </S.Text>
      {count !== undefined && (
        <S.Badge tone="muted" variant="soft" size="xs">
          {String(count)}
        </S.Badge>
      )}
      {subtitle && (
        <S.Text variant="caption" tone="muted" size="xs" truncate>
          {subtitle}
        </S.Text>
      )}
      <Spacer />
      {actions && (
        <S.Stack direction="row" align="center" gap={6}>
          {actions}
        </S.Stack>
      )}
    </S.Stack>
  );
}

/** Compact KPI metric tile matching Netcatty subtle card polish. */
export function KpiTile({
  label,
  value,
  sub,
  tone = 'default',
}: {
  label: string;
  value: string | number;
  sub?: string;
  tone?: SemanticTone;
}) {
  return (
    <S.Box
      surface="subtle"
      border="all"
      radius="none"
      layout={{ px: 10, py: 8, flex: 1, minWidth: 110 }}
    >
      <S.Stack direction="col" gap={3}>
        <S.Text variant="caption" tone="muted" size="xs" truncate>
          {label}
        </S.Text>
        <S.Text variant="mono" size="lg" weight="semibold" tone={tone} truncate>
          {String(value)}
        </S.Text>
        {sub && (
          <S.Text variant="caption" tone="muted" size="xs" truncate>
            {sub}
          </S.Text>
        )}
      </S.Stack>
    </S.Box>
  );
}

/** Read-only monospace code / JSON / SQL snippet block. */
export function CodeBlock({
  code,
  maxHeight = 240,
}: {
  code: string;
  maxHeight?: number;
}) {
  return (
    <S.ScrollArea
      axis="both"
      layout={{
        maxHeight,
        p: 8,
        surface: 'subtle',
        border: 'all',
        radius: 'none',
      }}
    >
      <S.Text variant="mono" size="xs" selectable>
        {code}
      </S.Text>
    </S.ScrollArea>
  );
}

/** Vertical menu list for Popover dropdowns & context menus. */
export function MenuList({ children }: { children: ReactNode }) {
  return (
    <S.Stack direction="col" gap={2} layout={{ p: 4 }}>
      {children}
    </S.Stack>
  );
}

/** Single menu row inside a Popover MenuList. */
export function MenuItem({
  label,
  icon,
  shortcut,
  danger,
  disabled,
  active,
  onClick,
}: {
  label: string;
  icon?: IconName;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <S.Button
      variant={danger ? 'destructive' : 'ghost'}
      size="xs"
      active={active}
      disabled={disabled}
      layout={{ width: '100%' }}
      onClick={onClick}
    >
      <S.Stack direction="row" align="center" gap={6} layout={{ width: '100%' }}>
        {icon && <Icon name={icon} size={13} />}
        <S.Text variant="body" size="sm" truncate layout={{ flex: 1 }}>
          {label}
        </S.Text>
        {shortcut && (
          <S.Text variant="mono" size="xs" tone="muted">
            {shortcut}
          </S.Text>
        )}
      </S.Stack>
    </S.Button>
  );
}

/** Compact key-value metadata table wrapper. */
export function KeyValueTable({
  rows,
  keyLabel = 'Property',
  valueLabel = 'Value',
}: {
  rows: Array<{ key: string; value: string | number | boolean | null }>;
  keyLabel?: string;
  valueLabel?: string;
}) {
  return (
    <S.Box surface="card" border="all" radius="none" overflow="hidden">
      <S.Table
        compact
        striped
        layout={{ border: 'none', radius: 'none' }}
        columns={[
          { key: 'k', label: keyLabel },
          { key: 'v', label: valueLabel },
        ]}
        rows={rows.map((r) => ({ k: r.key, v: r.value === null ? 'NULL' : String(r.value) }))}
      />
    </S.Box>
  );
}

/** Centered empty state card with icon, title, description, and optional action button. */
export function EmptyBox({
  icon = 'database',
  title,
  description,
  actionLabel,
  onAction,
}: {
  icon?: IconName;
  title: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <S.Stack
      direction="col"
      align="center"
      justify="center"
      gap={8}
      layout={{ p: 24, flex: 1, minHeight: 120 }}
    >
      <S.Box surface="subtle" border="all" radius="none" layout={{ p: 10 }}>
        <Icon name={icon} size={18} />
      </S.Box>
      <S.Text variant="h3" size="md" weight="semibold">
        {title}
      </S.Text>
      {description && (
        <S.Text variant="caption" tone="muted" size="sm">
          {description}
        </S.Text>
      )}
      {actionLabel && onAction && (
        <S.Button variant="primary" size="sm" onClick={onAction}>
          {actionLabel}
        </S.Button>
      )}
    </S.Stack>
  );
}
