const CONNECTION_SUB_PANES = new Set(['云端空间', '账号与账单', '高级网络与迁移']);

/**
 * Resolve the parent settings pane when stepping back from a settings sub-pane.
 * @param {any} state
 */
export function stepBackSettingsPane(state) {
  if (!state?.settingsPane) return '';
  if (state.settingsParentPane) return state.settingsParentPane;
  if (state.settingsParentPane === undefined && CONNECTION_SUB_PANES.has(state.settingsPane)) {
    return '连接详情';
  }
  return '';
}

/** @type {ReadonlyArray<readonly [string, string]>} */
const BACK_MODAL_TARGETS = [
  ['lightbox', 'lightbox'],
  ['sessionConfirm', 'sessionConfirm'],
  ['confirmAction', 'confirmAction'],
  ['workspaceRename', 'workspaceRename'],
  ['folderCreate', 'folderCreate'],
  ['sessionRename', 'sessionRename'],
  ['queueEdit', 'queueEdit'],
  ['gitDialog', 'git'],
];

/** @type {ReadonlyArray<readonly [string, string]>} */
const BACK_SURFACE_TARGETS = [
  ['sessionPanel', 'sessionPanel'],
  ['history', 'history'],
  ['sessionMenu', 'sessionMenu'],
  ['workspaceMenu', 'workspaceMenu'],
  ['approvalInboxOpen', 'approvalInbox'],
  ['subagentSheet', 'subagents'],
  ['pickerSheet', 'picker'],
  ['attachOpen', 'attachment'],
  ['sessionsOpen', 'sessions'],
  ['workspaceOpen', 'workspace'],
];

/**
 * Find the first truthy state key in priority order and return its target name.
 * @param {any} state
 * @param {ReadonlyArray<readonly [string, string]>} entries
 */
function firstMatchingTarget(state, entries) {
  for (const [key, target] of entries) {
    if (state[key]) return target;
  }
  return '';
}

/** Navigation is projected from owned UI state, never from host payloads. */
export function backTarget(state) {
  const modalTarget = firstMatchingTarget(state, BACK_MODAL_TARGETS);
  if (modalTarget) return modalTarget;
  if (state.newSession) return state.newSession.step === 'browse' ? 'directory' : 'newSession';
  const surfaceTarget = firstMatchingTarget(state, BACK_SURFACE_TARGETS);
  if (surfaceTarget) return surfaceTarget;
  if (state.settingsOpen) {
    if (!state.settingsPane) return 'settings';
    return stepBackSettingsPane(state) ? 'settingsSubPane' : 'settingsPane';
  }
  if (state.drawerOpen) return 'drawer';
  if (state.route === 'scan' || state.route === 'permission') return 'scan';
  return 'root';
}

/** A single disposable history barrier avoids serializing tasks or replaying writes. */
export function createNavigation({ history, listen, hasSurface, onBack, isBlocked = () => false, canTrack = () => true, getSurfaceKey = hasSurface }) {
  const token = `surface-${Date.now()}-${Math.random()}`;
  let armed = false;
  let pending = false;
  let pruning = false;
  let requestedKey;
  let superseded = false;

  function sync() {
    if (pending) {
      if (getSurfaceKey() !== requestedKey) superseded = true;
      return;
    }
    if (!canTrack()) return;
    if (hasSurface() && !armed) {
      history.pushState({ dshdSurface: token }, '');
      armed = true;
    } else if (!hasSurface() && armed) {
      pending = true;
      pruning = true;
      requestedKey = getSurfaceKey();
      history.back();
    }
  }

  listen((event) => {
    const wasArmed = armed;
    armed = false;
    pending = false;
    if (event.state?.dshdSurface) {
      // Skip a stale forward/reload barrier instead of creating a second root.
      pending = true;
      pruning = true;
      requestedKey = getSurfaceKey();
      history.back();
      return;
    } else if (wasArmed && !pruning && !superseded && (requestedKey === undefined || requestedKey === getSurfaceKey()) && hasSurface() && !isBlocked()) {
      onBack();
    }
    pruning = false;
    superseded = false;
    requestedKey = undefined;
    sync();
  });

  if (history.state?.dshdSurface) {
    pending = true;
    pruning = true;
    requestedKey = getSurfaceKey();
    history.back();
  }

  return {
    sync,
    back() {
      if (pending || isBlocked()) return 'busy';
      if (!hasSurface()) return 'root';
      if (armed) {
        pending = true;
        requestedKey = getSurfaceKey();
        history.back();
      } else {
        onBack();
        sync();
      }
      return 'handled';
    },
  };
}
