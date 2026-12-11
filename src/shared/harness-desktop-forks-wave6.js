'use strict';

/**
 * Wave 6 upstream fork markers for Whale UI workbench tabs, workspace actions, and workbench file jumps.
 * @type {Array<{ file: string, includes?: string[], excludes?: string[] }>}
 */
const WAVE6_FORK_FILE_MARKERS = [
  // Whale UI workbench tabs (`surfaces.whale-ui`), workspace actions (`open-file`/`open-diff`/`save-file`), and workbench file jumps.
  {
    file: 'packages/client/ui-surfaces/src/client/stores.ts',
    includes: ["'whale-ui'", 'openWhaleUi'],
  },
  {
    file: 'packages/client/ui-surfaces/src/client/apply.ts',
    includes: ['export interface WhaleUiOwnerProps', "'surfaces.whale-ui'", 'subscribeOpenWorkbenchFile'],
  },
  {
    file: 'packages/client/ui-surfaces/src/client/SurfacesRoot.tsx',
    includes: ["'surfaces.whale-ui'", "case 'whale-ui':", "if (kind === 'whale-ui')"],
  },
  {
    file: 'packages/client/ui-surfaces/src/client/SurfaceTabs.tsx',
    includes: ["case 'whale-ui':", "t('card.whaleUi')"],
  },
  {
    file: 'packages/client/ui-surfaces/src/client/persist.ts',
    includes: ["case 'whale-ui':", 'instanceId: record.instanceId'],
  },
  {
    file: 'packages/client/ui-surfaces/src/client/locales.ts',
    includes: ["'card.whaleUi': '交互视图'", "'card.whaleUi': 'Interactive View'"],
  },
  {
    file: 'packages/client/ui-surfaces/tests/whale-ui-surface.client.spec.tsx',
    includes: ["describe('surfaces.whale-ui'"],
  },
  {
    file: 'packages/client/ui-surfaces/src/client/index.ts',
    includes: ['WhaleUiOwnerProps'],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/openui.ts',
    includes: [
      "import type {} from '@deepseek-ai/dsh-client-ui-surfaces/client'",
      'export interface WhaleUiPanelTarget',
      'export function validateWorkspaceSavePath',
    ],
  },
  {
    file: 'packages/client/ui-chat/tsconfig.client.json',
    includes: ['"path": "../ui-surfaces"'],
  },
  {
    file: 'packages/extensions/cordis-client-runner/src/client/slot-catalog.ts',
    includes: ["key: 'surfaces.whale-ui'", "'client-ui-chat WhaleUiSurfaceView'"],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/OpenUiFrame.tsx',
    includes: [
      "case 'open-file':",
      "case 'open-diff':",
      "case 'save-file':",
      'data-whale-ui-save-confirm',
      "t('openui.pinToPanel')",
      "t('openui.popOut')",
    ],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/OpenUiFrame.module.css',
    includes: ['.saveBar', '.controls', '.root[data-in-surface]'],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/WhaleUiPanel.tsx',
    includes: ['pinWhaleUiToPanel', 'popOutWhaleUi', "t('openui.pinToPanel')"],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/WhaleUiSurfaceView.tsx',
    includes: ['export function WhaleUiSurfaceView', 'data-whale-ui-surface', 'inSurface'],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/AssistantNodeView.tsx',
    includes: ['openWorkspaceFile', 'saveWorkspaceFile', 'pinWhaleUiToPanel'],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/WhaleUiPanelToolView.tsx',
    includes: ['openWorkspaceFile', 'saveWorkspaceFile', 'pinWhaleUiToPanel'],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/register-node-renderers.ts',
    includes: ["ctx.slots.inject('surfaces.whale-ui'", 'WhaleUiSurfaceView', 'saveWorkspaceFile'],
  },
  {
    file: 'packages/client/ui-chat/src/client/locale.ts',
    includes: ["'openui.pinToPanel': 'Pin to panel'", "'openui.saveDestination': 'Destination'"],
  },
  {
    file: 'packages/client/ui-chat/tests/whale-ui-actions.client.spec.tsx',
    includes: ["describe('Whale UI workspace actions and Pin/Pop out'"],
  },
];

module.exports = { WAVE6_FORK_FILE_MARKERS };
