/**
 * Standalone Netcatty modal view (`com.binaricat.netcatty-database.connection`)
 * reusing the full 22-engine Netcatty Database `ConnectionDrawer`.
 */

import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { PluginContext } from '@netcatty/plugin-sdk';
import { createUiTranslator } from './i18n';
import type { ModalBridge } from './sessionManager';
import { WorkbenchStorage } from './storage';
import { ConnectionDrawer } from './components/ConnectionDrawer';
import { resolveThemeVariant } from './components/EngineBadge';
import type { SavedConnection } from './types';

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
  const canConnect = useSyncExternalStore(modalBridge.subscribe, modalBridge.hasSaveHandler, modalBridge.hasSaveHandler);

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
    if (modalBridge.hasSaveHandler()) {
      await modalBridge.requestSaveAndConnect(conn, password, connectNow, sqliteBytes);
    } else {
      if (connectNow) throw new Error(t('Open the Database workbench to connect. Saving is available here.'));
      const existing = await storage.loadConnections();
      let hasPassword = conn.hasPassword;
      if (password !== undefined) {
        hasPassword = await storage.savePassword(conn.id, password);
      }
      const saved = { ...conn, hasPassword };
      await storage.saveConnections(existing.some((c) => c.id === conn.id)
        ? existing.map((c) => c.id === conn.id ? saved : c) : [...existing, saved]);
    }
    setDoneMessage(`${conn.name} saved.`);
  };

  return (
    <div
      className="ndb-workbench ndb-modal-surface"
      data-plugin-chrome="full-bleed"
      data-theme={resolveThemeVariant(theme)}
    >
      {doneMessage ? (
        <div className="ndb-empty-center">
          <p>{doneMessage}</p>
          <button
            type="button"
            className="ndb-btn ndb-btn-primary"
            onClick={() => setDoneMessage(null)}
          >
            {t('New Connection')}
          </button>
        </div>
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
    </div>
  );
}
