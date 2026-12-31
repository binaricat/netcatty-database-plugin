/**
 * Netcatty Database Plugin Entrypoint — Full Multi-Database IDE Workbench (SDK v2 Semantic).
 */

import React, { Suspense, lazy } from 'react';
import { definePlugin } from '@netcatty/plugin-sdk';
import { bindEnvironment, registerHostReactView } from '@netcatty/plugin-sdk/semantic-gpui';
import { DatabaseWorkbench } from './ui/DatabaseWorkbench';
import { createModalBridge } from './ui/sessionManager';

const ConnectionModalView = lazy(() =>
  import('./ui/ConnectionModalView').then((m) => ({ default: m.ConnectionModalView })),
);

export default definePlugin({
  activate(context) {
    bindEnvironment(context.views, context.environment, context.clipboard);
    const modalBridge = createModalBridge();
    context.subscriptions.add(
      registerHostReactView(
        context.views,
        'com.binaricat.netcatty-database.workbench',
        () => <DatabaseWorkbench context={context} modalBridge={modalBridge} />,
      ),
    );
    context.subscriptions.add(
      registerHostReactView(
        context.views,
        'com.binaricat.netcatty-database.connection',
        () => (
          <Suspense fallback={null}>
            <ConnectionModalView context={context} modalBridge={modalBridge} />
          </Suspense>
        ),
      ),
    );
  },
});
