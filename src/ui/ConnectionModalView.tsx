/**
 * Standalone Netcatty modal view (`com.binaricat.netcatty-database.connection`)
 * reusing the full multi-engine Netcatty Database `ConnectionDrawer`.
 */

import * as S from '@netcatty/plugin-sdk/semantic';
import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { PluginContext } from '@netcatty/plugin-sdk';
import { createUiTranslator } from './i18n';
import type { ModalBridge } from './sessionManager';
import { WorkbenchStorage } from './storage';
import { ConnectionDrawer } from './components/ConnectionDrawer';
import { EmptyBox } from './semanticKit';
import type { SavedConnection } from './types';
import {
  canStandaloneModalConnect,
  saveStandaloneModalConnection,
} from './viewOpen';

export function ConnectionModalView({
  context,
  modalBridge,
}: {
  context: PluginContext;
  modalBridge: ModalBridge;
}) {
  const storage = useMemo(() => new WorkbenchStorage(context), [context]);
  const [theme, setTheme] = useState(context.environment.theme || 'dark');
  const [locale, setLocale] = useState(context.environment.locale || 'en');
  const [doneMessage, setDoneMessage] = useState<string | null>(null);
  const hasBridgeHandler = useSyncExternalStore(
    modalBridge.subscribe,
    modalBridge.hasSaveHandler,
    modalBridge.hasSaveHandler,
  );
  const canConnect = canStandaloneModalConnect(context.views, hasBridgeHandler);

  useEffect(() => {
    const sub = context.environment.onDidChange((ev) => {
      setTheme(ev.theme || 'dark');
      setLocale(ev.locale || 'en');
    });
    return () => sub.dispose();
  }, [context.environment]);

  const t = useMemo(() => createUiTranslator(locale), [locale]);

  const handleSave = async (
    conn: SavedConnection,
    password: string | undefined,
    connectNow: boolean,
    sqliteBytes?: Uint8Array,
  ) => {
    await saveStandaloneModalConnection({
      context,
      storage,
      modalBridge,
      t,
      conn,
      password,
      connectNow,
      sqliteBytes,
    });
    setDoneMessage(`${conn.name} saved.`);
  };

  return (
    <S.Stack
      direction="col"
      layout={{ width: '100%', height: '100%', surface: 'background', radius: 'none' }}
    >
      {doneMessage ? (
        <EmptyBox
          icon="check"
          title={doneMessage}
          actionLabel={t('New Connection')}
          onAction={() => setDoneMessage(null)}
        />
      ) : (
        <ConnectionDrawer
          context={context}
          theme={theme}
          t={t}
          editingConnection={null}
          standalone
          canConnect={canConnect}
          onClose={() => setDoneMessage('Closed')}
          onSave={handleSave}
        />
      )}
    </S.Stack>
  );
}
