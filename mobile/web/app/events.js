// app/events.js — Layer 0 typed synchronous runtime event bus and command registry.

/**
 * Canonical fire-and-forget render and lifecycle events dispatched across
 * mobile/web/app/ layers. All listeners execute synchronously in registration
 * order so microtask, focus, back navigation, and WebView snapshot timing
 * remain deterministic.
 */
export const AppEvents = Object.freeze({
  RENDER_SCREEN: 'render:screen',
  RENDER_WORKSPACE: 'render:workspace',
  WORKSPACE_OPEN: 'workspace:open',
  WORKSPACE_CLOSE: 'workspace:close',
  RENDER_SETTINGS: 'render:settings',
  RENDER_SETTINGS_FOR_SESSION: 'render:settings-for-session',
  RENDER_SHEET: 'render:sheet',
  RENDER_DIALOG: 'render:dialog',
  RENDER_LIGHTBOX: 'render:lightbox',
  RENDER_HEADER: 'render:header',
  RENDER_COMPOSER: 'render:composer',
  RENDER_SLASH_POP: 'render:slash-pop',
  RENDER_LOG: 'render:log',
  READ_VISIBLE_RESULT: 'session:read-visible-result',
  RENDER_APPROVAL: 'render:approval',
  RENDER_SESSIONS: 'render:sessions',
  RENDER_DRAWER: 'render:drawer',
  RENDER_BLANK_HERO: 'render:blank-hero',
  RENDER_CLOUD_DOCK: 'render:cloud-dock',
  RENDER_SAVED_COMPUTERS: 'render:saved-computers',
  TOAST_DISMISS: 'toast:dismiss',
  NAV_SCHEDULE: 'nav:schedule',
  NATIVE_SNAPSHOT: 'native:snapshot',
  WHALE_THEME: 'whale:theme',
  WHALE_RESET: 'whale:reset',
  DRAWER_SET_OPEN: 'drawer:set-open',
  HEADER_SYNC_SUBAGENT: 'header:sync-subagent',
  HEADER_SYNC_APPROVAL_INBOX: 'header:sync-approval-inbox',
  SCAN_CLOSE: 'scan:close',
  BOTS_STEP_BACK: 'bots:step-back',
  BOTS_CLOUD_DEVICES_CHANGED: 'bots:cloud-devices-changed',
  NEW_SESSION_UPDATE: 'new-session:update',
  NEW_SESSION_START_CHOOSER: 'new-session:start-chooser',
  NEW_SESSION_CLEAR_VIEW: 'new-session:clear-view',
  NEW_SESSION_START_FOLDER_CREATE: 'new-session:start-folder-create',
  NEW_SESSION_START_WORKSPACE_RENAME: 'new-session:start-workspace-rename',
  COMPOSER_INSERT_MENTION: 'composer:insert-mention',
  DIALOG_CONFIRM_ACTION: 'dialog:confirm-action',
  DIALOG_COPY_GIT_ERROR: 'dialog:copy-git-error',
  FILES_OPEN_PANE: 'files:open-pane',
  FILES_RESET_WORK_PANES: 'files:reset-work-panes',
  WORK_RECONNECTED: 'work:reconnected',
  WORK_DISCONNECTED: 'work:disconnected',
  WORK_OPEN_CHANGES_TAB: 'work:open-changes-tab',
  SETTINGS_OPEN: 'settings:open',
  SETTINGS_CLOSE: 'settings:close',
  PICKER_OPEN: 'picker:open',
  SHEET_CLOSE_GIT_LAYER: 'sheet:close-git-layer',
  CONNECT_CLEAR_APPROVAL: 'connect:clear-approval',
  CONNECT_FORCE_LOGOUT: 'connect:force-logout',
  SESSION_START_CONFIRM: 'session:start-confirm',
  SESSION_START_RENAME: 'session:start-rename',
  SESSION_OPEN_HISTORY: 'session:open-history',
  GIT_MAYBE_CONFIRM: 'git:maybe-confirm',
});

/**
 * Canonical request/response commands registered by Layer 2 features during
 * app boot (Layer 3) and invoked synchronously or awaited across layers.
 */
export const AppCommands = Object.freeze({
  CONNECT_PAIR: 'connect:pair',
  CONNECT_CLOUD: 'connect:cloud',
  CONNECT_SAVED: 'connect:saved',
  CONNECT_RESUME: 'connect:resume',
  CONNECT_RESYNC: 'connect:resync',
  CONNECT_LOGOUT_CLOUD: 'connect:logout-cloud',
  CONNECT_SWITCH_CLOUD_SPACE: 'connect:switch-cloud-space',
  CONNECT_CLOUD_BUNDLE_IMPORTED: 'connect:cloud-bundle-imported',
  CONNECT_SHELL: 'connect:shell',
  CONNECT_DRAFT_STORE: 'connect:draft-store',
  SESSION_OPEN: 'session:open',
  SESSION_CALL: 'session:call',
  SESSION_SEND_PROMPT: 'session:send-prompt',
  SESSION_CANCEL_RUN: 'session:cancel-run',
  SESSION_RUN_HOST_COMMAND: 'session:run-host-command',
  SESSION_ANSWER_LEGACY_APPROVAL: 'session:answer-legacy-approval',
  SESSION_RESPOND_APPROVAL: 'session:respond-approval',
  SHEET_APPROVAL_BUTTONS: 'sheet:approval-buttons',
  SESSION_RESPOND_QUESTION: 'session:respond-question',
  SESSION_PULL_HISTORY: 'session:pull-history',
  SESSION_REFRESH_CATALOG: 'session:refresh-catalog',
  SESSION_REFRESH_PROJECTIONS: 'session:refresh-projections',
  SESSION_FORK: 'session:fork',
  SESSION_MOVE: 'session:move',
  SESSION_LOAD_HISTORY_PAGE: 'session:load-history-page',
  SESSION_UNARCHIVE: 'session:unarchive',
  SESSION_RUN_CONFIRM: 'session:run-confirm',
  SESSION_SUBMIT_RENAME: 'session:submit-rename',
  NEW_SESSION_CREATE_WORKSPACE: 'new-session:create-workspace',
  NEW_SESSION_BROWSE_DIRECTORY: 'new-session:browse-directory',
  NEW_SESSION_CHOOSE_WORKSPACE: 'new-session:choose-workspace',
  NEW_SESSION_CREATE_BROWSED: 'new-session:create-browsed',
  NEW_SESSION_RETRY_CREATED: 'new-session:retry-created',
  NEW_SESSION_SUBMIT_FOLDER_CREATE: 'new-session:submit-folder-create',
  NEW_SESSION_SUBMIT_WORKSPACE_RENAME: 'new-session:submit-workspace-rename',
  DRAWER_LOAD_SUBAGENT_CATALOG: 'drawer:load-subagent-catalog',
  LOG_LOAD_OLDER: 'log:load-older',
  LOG_UPDATE_QUEUE_ITEM: 'log:update-queue-item',
  SETTINGS_CHANGE_MODE: 'settings:change-mode',
  SETTINGS_CHANGE_MODEL: 'settings:change-model',
  SETTINGS_LOAD_MODEL_PANE: 'settings:load-model-pane',
  GIT_REFRESH: 'git:refresh',
  GIT_CURRENT_QUICK: 'git:current-quick',
  GIT_ACTION: 'git:action',
  GIT_BUSY_LABEL: 'git:busy-label',
  GIT_LOAD_BRANCHES: 'git:load-branches',
  GIT_RUN_PRIMARY: 'git:run-primary',
  GIT_SWITCH_BRANCH: 'git:switch-branch',
  GIT_CREATE_BRANCH: 'git:create-branch',
  GIT_LOAD_COMMIT_FILES: 'git:load-commit-files',
  SHEETS_TRIGGER: 'sheets:trigger',
  BOTS_OVERLAY_ELEMENT: 'bots:overlay-element',
  BOTS_HAS_SUBVIEW: 'bots:has-subview',
});

/** @type {Map<string, Set<(payload?: any) => void>>} */
const listeners = new Map();

/** @type {Map<string, (...args: any[]) => any>} */
const handlers = new Map();

/**
 * Subscribe synchronously to a named runtime event.
 * @param {string} event
 * @param {(payload?: any) => void} listener
 * @returns {() => void}
 */
export function on(event, listener) {
  let bucket = listeners.get(event);
  if (!bucket) {
    bucket = new Set();
    listeners.set(event, bucket);
  }
  bucket.add(listener);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) listeners.delete(event);
  };
}

/**
 * Emit a named runtime event synchronously to all registered listeners.
 * @param {string} event
 * @param {any} [payload]
 */
export function emit(event, payload) {
  const bucket = listeners.get(event);
  if (!bucket) return;
  for (const listener of bucket) {
    listener(payload);
  }
}

/**
 * Register a single command handler for a named cross-layer command.
 * @param {string} command
 * @param {(...args: any[]) => any} fn
 */
export function handle(command, fn) {
  handlers.set(command, fn);
}

/**
 * Invoke a registered cross-layer command handler synchronously (or returning its Promise).
 * Returns `undefined` if no handler is registered yet.
 * @param {string} command
 * @param {...any} args
 * @returns {any}
 */
export function invoke(command, ...args) {
  const fn = handlers.get(command);
  if (!fn) return undefined;
  return fn(...args);
}
