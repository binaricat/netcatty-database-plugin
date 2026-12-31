import * as S from '@netcatty/plugin-sdk/semantic';
import React from 'react';

// Static licensed SVG resources are decoded by the host; no SVG code enters the host tree.
export type IconName =
  | 'database'
  | 'plus'
  | 'file-code'
  | 'play'
  | 'square'
  | 'x'
  | 'chevron-right'
  | 'chevron-down'
  | 'table'
  | 'eye'
  | 'search'
  | 'refresh'
  | 'sparkles'
  | 'bar-chart-2'
  | 'unplug'
  | 'folder'
  | 'key'
  | 'check'
  | 'alert-circle'
  | 'loader'
  | 'arrow-right'
  | 'panel-left'
  | 'shield'
  | 'lock'
  | 'unlock'
  | 'settings'
  | 'server'
  | 'book-open'
  | 'history';

export function Icon({ name, size = 15 }: { name: IconName; size?: number }) {
  return (
    <S.Image
      src={`asset:assets/ui/${name}.svg`}
      alt=""
      width={size}
      height={size}
      fit="contain"
      layout={{ flexShrink: 0 }}
    />
  );
}
