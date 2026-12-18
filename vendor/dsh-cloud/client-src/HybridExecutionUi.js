/**
 * Hybrid execution UI slots facade:
 * - `sidebar.session.row.badge` and `shell.titlebar.tabs.leading`: session execution location
 * - `conversation.composer.dock.leading`: compact bottom-left runtime anchor (本机 · 工作区 / 云端 / SSH / 迁移)
 * - `conversation.session.header.actions`: compact Menu trigger on cloud sessions only (null for local)
 * - `shell.overlay`: root-level modal & SafeToast host for handoff/bundle migration
 * - `contextMenus` (`session` & `sessionHeader`): unified "云端协同" submenu
 */

export { CloudOutlineIcon } from './HybridIcons.js';
export { createHeroTargetSelector } from './HeroTargetSelector.js';
export {
  createCloudSessionController,
  createCloudSessionMenuContribution,
  createCloudSessionOverlayHost,
  createSessionHandoffActions,
  createSessionRowBadge,
} from './hybrid-session-controller.js';
