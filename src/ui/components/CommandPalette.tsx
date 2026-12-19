/**
 * Sleek Netcatty-style Command Palette (Cmd/Ctrl+K) (P0-3).
 * Fuzzy-searches across Connections, Tables/Views/Collections, Open Tabs, and Actions.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import React, { useMemo, useState } from 'react';
import { Icon, type IconName } from '../../Icon';
import { Spacer } from '../semanticKit';

export interface CommandPaletteItem {
  id: string;
  group: 'action' | 'tab' | 'connection' | 'object';
  title: string;
  subtitle?: string;
  badge?: string;
  shortcut?: string;
  icon: IconName;
  onSelect: () => void;
}

export function fuzzyScore(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const target = text.toLowerCase();
  const idx = target.indexOf(q);
  if (idx === 0) return 1000 - target.length;
  if (idx > 0) return 600 - idx;
  // Subsequence match
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let i = 0; i < target.length && qi < q.length; i++) {
    if (target[i] === q[qi]) {
      qi++;
      consecutive++;
      score += 10 + consecutive * 5;
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? score : 0;
}

export function filterPaletteItems(
  items: readonly CommandPaletteItem[],
  query: string,
): CommandPaletteItem[] {
  const q = query.trim();
  if (!q) return items.slice(0, 40);
  const scored: Array<{ item: CommandPaletteItem; score: number }> = [];
  for (const item of items) {
    const s = Math.max(
      fuzzyScore(q, item.title),
      item.subtitle ? Math.floor(fuzzyScore(q, item.subtitle) * 0.7) : 0,
      item.badge ? Math.floor(fuzzyScore(q, item.badge) * 0.6) : 0,
    );
    if (s > 0) scored.push({ item, score: s });
  }
  scored.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title));
  return scored.slice(0, 40).map((s) => s.item);
}

export interface CommandPaletteProps {
  open: boolean;
  items: CommandPaletteItem[];
  anchorId?: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onClose: () => void;
}

const GROUP_LABELS: Record<CommandPaletteItem['group'], string> = {
  action: 'Actions',
  tab: 'Open Tabs',
  connection: 'Connections',
  object: 'Tables & Views',
};

export function CommandPalette({
  open,
  items,
  anchorId = 'ndb-palette-anchor',
  t,
  onClose,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const filtered = useMemo(() => filterPaletteItems(items, query), [items, query]);
  const safeIndex = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0;

  if (!open) return null;

  const executeItem = (item: CommandPaletteItem | undefined) => {
    if (!item) return;
    setQuery('');
    setActiveIndex(0);
    onClose();
    item.onSelect();
  };

  // Group filtered items preserving order
  let flatIdx = 0;
  const groups: Array<{
    group: CommandPaletteItem['group'];
    entries: Array<{ item: CommandPaletteItem; index: number }>;
  }> = [];
  const byGroup = new Map<
    CommandPaletteItem['group'],
    Array<{ item: CommandPaletteItem; index: number }>
  >();
  for (const item of filtered) {
    const arr = byGroup.get(item.group) ?? [];
    arr.push({ item, index: flatIdx++ });
    byGroup.set(item.group, arr);
  }
  for (const g of ['action', 'tab', 'connection', 'object'] as const) {
    const entries = byGroup.get(g);
    if (entries && entries.length > 0) groups.push({ group: g, entries });
  }

  return (
    <S.Popover
      open={open}
      anchor={anchorId}
      width={540}
      maxHeight={460}
      onClose={onClose}
    >
      <S.Stack direction="col" layout={{ surface: 'card', radius: 'none' }}>
        <S.Stack
          direction="row"
          align="center"
          gap={8}
          layout={{ px: 10, py: 8, border: 'bottom', surface: 'subtle' }}
        >
          <S.Input
            type="search"
            size="sm"
            placeholder={t('Search connections, tables, tabs, or actions...')}
            value={query}
            layout={{ flex: 1 }}
            onChange={(val) => {
              setQuery(val);
              setActiveIndex(0);
            }}
            onSubmit={() => executeItem(filtered[safeIndex])}
          />
          <S.Badge tone="muted" variant="outline" size="xs">
            ESC
          </S.Badge>
          <S.Button variant="ghost" size="xs" title={t('Close')} onClick={onClose}>
            <Icon name="x" size={13} />
          </S.Button>
        </S.Stack>

        <S.ScrollArea axis="y" layout={{ maxHeight: 380 }}>
          {filtered.length === 0 ? (
            <S.Stack direction="col" align="center" justify="center" layout={{ p: 20 }}>
              <S.Text variant="caption" tone="muted" size="sm">
                {t('No matching commands or objects')}
              </S.Text>
            </S.Stack>
          ) : (
            <S.Stack direction="col" gap={6} layout={{ p: 8 }}>
              {groups.map(({ group, entries }) => (
                <S.Stack key={group} direction="col" gap={2}>
                  <S.Box layout={{ px: 6, py: 2 }}>
                    <S.Text variant="caption" tone="muted" weight="semibold" size="xs">
                      {t(GROUP_LABELS[group])}
                    </S.Text>
                  </S.Box>
                  {entries.map(({ item, index }) => {
                    const active = index === safeIndex;
                    return (
                      <S.Button
                        key={item.id}
                        variant="ghost"
                        size="sm"
                        active={active}
                        layout={{ width: '100%' }}
                        onClick={() => executeItem(item)}
                      >
                        <S.Stack direction="row" align="center" gap={8} layout={{ width: '100%' }}>
                          <Icon name={item.icon} size={14} />
                          <S.Stack direction="col" gap={1} layout={{ flex: 1, minWidth: 0 }}>
                            <S.Text variant="body" size="sm" weight="medium" truncate>
                              {item.title}
                            </S.Text>
                            {item.subtitle && (
                              <S.Text variant="caption" tone="muted" size="xs" truncate>
                                {item.subtitle}
                              </S.Text>
                            )}
                          </S.Stack>
                          <Spacer />
                          {item.badge && (
                            <S.Badge tone="muted" variant="soft" size="xs">
                              {item.badge}
                            </S.Badge>
                          )}
                          {item.shortcut && (
                            <S.Badge tone="muted" variant="outline" size="xs">
                              {item.shortcut}
                            </S.Badge>
                          )}
                        </S.Stack>
                      </S.Button>
                    );
                  })}
                </S.Stack>
              ))}
            </S.Stack>
          )}
        </S.ScrollArea>
      </S.Stack>
    </S.Popover>
  );
}
