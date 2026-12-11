'use strict';

/**
 * Wave 6 upstream fork markers for Whale UI workbench tabs and workbench file jumps.
 * @type {Array<{ file: string, includes?: string[], excludes?: string[] }>}
 */
const WAVE6_FORK_FILE_MARKERS = [
  // Whale UI workbench tabs (`surfaces.whale-ui`) and workbench file jumps.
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
    file: 'packages/client/ui-chat/src/client/chat/whale-ui.ts',
    includes: [
      "import type {} from '@deepseek-ai/dsh-client-ui-surfaces/client'",
      'export interface WhaleUiPanelTarget',
      'export function readWhaleUiState',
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
    file: 'packages/client/ui-chat/src/client/chat/WhaleUiFrame.tsx',
    includes: [
      'export function WhaleUiFrame',
      "t('whaleUi.pinToPanel')",
      'whaleUiViewer',
    ],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/WhaleUiFrame.module.css',
    includes: ['.controls', '.root[data-in-surface]'],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/WhaleUiPanel.tsx',
    includes: ['pinWhaleUiToPanel', "t('whaleUi.pinToPanel')"],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/WhaleUiSurfaceView.tsx',
    includes: ['export function WhaleUiSurfaceView', 'data-whale-ui-surface', 'inSurface'],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/AssistantNodeView.tsx',
    includes: ['pinWhaleUiToPanel', 'sendWhaleUiAction'],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/WhaleUiPanelToolView.tsx',
    includes: ['pinWhaleUiToPanel', 'sendWhaleUiAction'],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/register-node-renderers.ts',
    includes: ["ctx.slots.inject('surfaces.whale-ui'", 'WhaleUiSurfaceView', 'pinWhaleUiToPanel'],
  },
  {
    file: 'packages/client/ui-chat/src/client/locale.ts',
    includes: ["'whaleUi.pinToPanel': 'Pin to panel'"],
  },
  {
    file: 'packages/client/ui-chat/tests/whale-ui-actions.client.spec.tsx',
    includes: ["describe('Whale UI Pin to panel'"],
  },
];

module.exports = { WAVE6_FORK_FILE_MARKERS };
