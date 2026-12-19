/**
 * Theme-aware 76-Engine brand icon & environment color indicator primitives.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import React from 'react';
import { Icon } from '../../Icon';
import { driverById, type DriverId } from '../../driverRegistry';
import type { EnvColor } from '../types';

export function resolveThemeVariant(theme: string | undefined): 'dark' | 'light' {
  const t = (theme ?? 'dark').toLowerCase();
  return t.includes('light') || t.includes('snow') ? 'light' : 'dark';
}

export function EngineIcon({
  engine,
  theme,
  size = 20,
}: {
  engine: DriverId;
  theme?: string;
  size?: number;
}) {
  const profile = driverById(engine);
  const variant = resolveThemeVariant(theme);
  if (!profile?.icon) {
    return (
      <S.Box layout={{ width: size, height: size, flexShrink: 0 }}>
        <Icon name="database" size={Math.max(14, size - 4)} />
      </S.Box>
    );
  }
  return (
    <S.Image
      src={`asset:assets/icons/${profile.icon}-${variant}.png`}
      alt={profile.label}
      width={size}
      height={size}
      fit="contain"
      layout={{ flexShrink: 0 }}
    />
  );
}

const ENV_SURFACE: Record<Exclude<EnvColor, 'none'>, 'primary' | 'success' | 'warning' | 'danger' | 'accent'> = {
  blue: 'primary',
  emerald: 'success',
  amber: 'warning',
  rose: 'danger',
  purple: 'accent',
};

export function EnvColorDot({ color, size = 7 }: { color: EnvColor; size?: number }) {
  if (color === 'none') return null;
  return (
    <S.Box
      surface={ENV_SURFACE[color]}
      radius="full"
      layout={{ width: size, height: size, flexShrink: 0 }}
    />
  );
}
