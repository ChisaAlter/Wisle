'use strict';

// 启动器绑定层：设置保存、事件绑定与 DOMContentLoaded 引导。
// 启动器按功能拆分的经典脚本：与页面其余脚本共享同一全局作用域，跨文件函数与状态在调用时解析。

async function saveSettings(control) {
  const api = pageShell();
  if (!api) {
    return;
  }
  const nextChecked = control.checked;
  const controls = /** @type {HTMLInputElement[]} */ (['opt-quit', 'opt-auto', 'opt-ask', 'opt-tray'].map((id) => $(id)).filter(Boolean));
  controls.forEach((node) => { node.disabled = true; });
  control.setAttribute('aria-busy', 'true');
  try {
    /** @type {Record<string, any>} */
    const patch = {
      autoStartDesktop: /** @type {HTMLInputElement} */ ($('opt-auto')).checked,
      askOnUpdate: /** @type {HTMLInputElement} */ ($('opt-ask')).checked,
    };
    const quitRow = /** @type {HTMLElement | null} */ ($('opt-quit')?.closest('.switch-row'));
    if ($('opt-quit') && (!quitRow || !quitRow.hidden)) {
      patch.quitAfterStart = /** @type {HTMLInputElement} */ ($('opt-quit')).checked;
    }
    const trayRow = $('row-opt-tray');
    if (trayRow && !trayRow.hidden) {
      patch.closeToTray = /** @type {HTMLInputElement} */ ($('opt-tray')).checked;
    }
    const result = await api.saveLauncherConfig(patch);
    if (result?.ok === false) throw new Error(result.message || result.error || '设置未能保存，请重试。');
  } catch (error) {
    control.checked = !nextChecked;
    setHint(errText(error, '设置保存失败，请重试。'));
  } finally {
    controls.forEach((node) => { node.disabled = false; });
    control.removeAttribute('aria-busy');
  }
}

/** @param {boolean} busy */
function setImportToolbarBusy(busy) {
  importBusy = busy;
  for (const id of ['btn-pick-source', 'btn-scan', 'btn-pick-skill']) {
    const button = /** @type {HTMLButtonElement | null} */ ($(id));
    if (button) button.disabled = busy;
  }
  $('import-extra-skill-dirs')?.querySelectorAll('button[data-remove-skill-dir]').forEach((node) => {
    /** @type {HTMLButtonElement} */ (node).disabled = busy;
  });
  for (const id of ['btn-import-select-all', 'btn-import-select-none', 'import-overwrite', 'import-attachments']) {
    const control = /** @type {HTMLButtonElement | HTMLInputElement | null} */ ($(id));
    if (control) control.disabled = busy || isSlimImportBlocked();
  }
}

/** @param {any} api */
function bindImportToolbar(api) {
  $('btn-pick-source')?.addEventListener('click', async () => {
    const picked = await api?.pickImportSource();
    if (picked) {
      importSourceHome = picked;
      importListRendered = false;
      attachmentsTouched = false;
      await refreshImport();
    }
  });
  $('btn-pick-skill')?.addEventListener('click', async () => {
    const picked = await api?.pickSkillDir();
    if (picked && !extraSkillDirs.includes(picked)) {
      extraSkillDirs.push(picked);
      await refreshImport();
    }
  });
  $('import-extra-skill-dirs')?.addEventListener('click', async (event) => {
    const target = /** @type {Element | null} */ (event.target);
    const btn = /** @type {HTMLButtonElement | null} */ (target?.closest?.('[data-remove-skill-dir]'));
    if (!btn || btn.disabled) return;
    const dir = btn.dataset.removeSkillDir;
    const idx = dir ? extraSkillDirs.indexOf(dir) : -1;
    if (idx !== -1) {
      extraSkillDirs.splice(idx, 1);
      await refreshImport();
    }
  });
  $('btn-scan')?.addEventListener('click', () => refreshImport());
  document.querySelectorAll('.import-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = /** @type {HTMLElement} */ (btn).dataset.importPreset;
      if (preset) setImportPreset(preset);
    });
  });
  for (const id of ['btn-import-handoff', 'btn-import-footer-handoff']) {
    const btn = /** @type {HTMLButtonElement | null} */ ($(id));
    if (btn) btn.addEventListener('click', () => void handoffToDesktop('import', btn));
  }
}

/** @param {HTMLElement | null} button @param {string} progressId */
function bindRuntimeCancelButton(button, progressId) {
  if (!button) return;
  button.addEventListener('click', async () => {
    const apiNow = pageShell();
    const restore = launcherButtonBusy(button, '正在取消…', '取消中…');
    try {
      const result = await apiNow?.cancelRuntimeInstall?.();
      if (result?.ok === false) {
        setHint(errText(result, '无法取消安装，请稍后重试。'));
        return;
      }
      const progress = $(progressId);
      if (progress) progress.textContent = '正在取消…';
    } catch (error) {
      setHint(errText(error, '取消安装失败，请重试。'));
    } finally {
      restore();
    }
  });
}

function bindForegroundRefresh() {
  let lastFocusRefreshAt = 0;
  const FOREGROUND_REFRESH_THROTTLE_MS = 1500;
  const refreshOnForeground = () => {
    if (document.visibilityState === 'hidden') return;
    const now = Date.now();
    if (now - lastFocusRefreshAt < FOREGROUND_REFRESH_THROTTLE_MS) return;
    lastFocusRefreshAt = now;
    void refreshStatus();
    /** @type {any} */ (window).__launcherComponents?.refresh?.(false, false);
  };
  window.addEventListener('focus', refreshOnForeground);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshOnForeground();
    }
  });
}

function bindRoutePopovers() {
  for (const [chipId, popId] of [
    ['versions-route-btn', 'versions-route-pop'],
    ['rail-route-btn', 'rail-route-pop'],
  ]) {
    const chip = $(chipId);
    if (!chip) continue;
    chip.addEventListener('click', (event) => {
      event.stopPropagation();
      const pop = $(popId);
      const opening = pop ? pop.hidden : false;
      closeRoutePops();
      setRoutePop(chip, pop, opening);
    });
  }
  document.addEventListener('click', (event) => {
    const target = /** @type {Element | null} */ (event.target);
    const wrap = target && typeof target.closest === 'function' ? target.closest('.route-pop-wrap') : null;
    const trigger = target && typeof target.closest === 'function' ? target.closest('[aria-haspopup="listbox"]') : null;
    if (trigger && wrap && (trigger.id === 'rail-route-btn' || trigger.id === 'versions-route-btn')) return;
    closeRoutePops(wrap || undefined);
  });
}

function bind() {
  const api = pageShell();
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => activateTab(tab.dataset.tab));
  });
  const mainNav = document.querySelector('nav.tabs[role="tablist"]');
  if (mainNav) {
    bindTablist(mainNav, {
      orientation: 'vertical',
      activate: (tab) => activateTab(tab.dataset.tab),
    });
  }
  const importCats = document.querySelector('.import-cats[role="tablist"]');
  if (importCats) {
    bindTablist(importCats, {
      orientation: 'horizontal',
      activate: (tab) => showImportCat(tab.dataset.importCat),
    });
  }
  document.querySelectorAll('[data-goto]').forEach((link) => {
    link.addEventListener('click', () => activateTab(link.dataset.goto));
  });
  $('btn-start').addEventListener('click', () => void runDesktopAction('startDesktop'));
  if ($('btn-stop')) {
    $('btn-stop').addEventListener('click', () => void runDesktopAction('stopDesktop', 'stopping'));
  }
  if ($('btn-check-update')) {
    $('btn-check-update').addEventListener('click', () => checkUpdateNow());
  }
  if ($('btn-home-update')) {
    $('btn-home-update').addEventListener('click', () => {
      if (updateCenterApi()) {
        const next = { available: 'download', paused: 'resume', ready: 'install' }[centerView?.phase];
        void openUpdateCenter(next);
        return;
      }
      const latest = lastUpdateCheck?.latest || lastUpdateCheck?.stableVersion || '';
      const tag = latest ? (String(latest).startsWith('v') ? String(latest) : `v${latest}`) : '';
      if (tag) {
        void installTag(tag, 'update');
      }
    });
  }
  if ($('btn-check-update-versions')) {
    $('btn-check-update-versions').addEventListener('click', () => checkUpdateNow());
  }
  bindRoutePopovers();
  $('btn-skip').addEventListener('click', () => void runDesktopAction('skipUserPlugins'));
  $('btn-retry-full').addEventListener('click', () => void runDesktopAction('retryFullPlugins'));
  for (const id of ['btn-disable-suspects', 'btn-recover-plugins']) {
    $(id).addEventListener('click', () => void askPluginRecovery(window.launcherRecovery.startupRecoveryGuidance(lastStatus)));
  }
  bindImportToolbar(api);
  const uninstallBtn = $('btn-uninstall-app');
  if (uninstallBtn) {
    uninstallBtn.addEventListener('click', async () => {
      // The Windows uninstaller asks for its own confirmation.
      const usesSettings = uninstallBtn.dataset.uninstallMode === 'settings' || uninstallBtn.textContent === '打开应用设置';
      const restore = launcherButtonBusy(uninstallBtn, usesSettings ? '正在打开应用设置…' : '正在启动卸载程序…');
      try {
        const result = await api?.uninstallApp();
        if (result && result.ok === false) {
          setHint(uninstallErrorHint(result));
          return;
        }
        setHint(result?.message || (result?.openedSettings
          ? '已打开「设置 → 应用」，请在列表中卸载 Wisle。'
          : ''), { fade: true });
      } catch (error) {
        setHint(errText(error, '无法启动卸载程序，请在系统应用管理中卸载 Wisle。'));
      } finally {
        restore();
      }
    });
  }
  $('app-confirm-ok').addEventListener('click', () => settleConfirm(true));
  $('app-confirm-cancel').addEventListener('click', () => settleConfirm(false));
  $('app-confirm').addEventListener('click', (event) => {
    if (event.target === $('app-confirm')) {
      settleConfirm(false);
    }
  });
  document.addEventListener('keydown', (event) => {
    if (confirmResolve) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        settleConfirm(false);
      } else if (event.key === 'Tab') {
        const feedbackActions = [...document.querySelectorAll('.shell-feedback-stack .shell-feedback-close, .shell-feedback-stack .shell-feedback-task-summary, .shell-feedback-stack .shell-feedback-action, .shell-feedback-stack #btn-install-cancel, .shell-feedback-stack #btn-version-install-cancel, .shell-feedback-stack #btn-import-cancel')];
        const focusables = [$('app-confirm-cancel'), $('app-confirm-ok'), ...feedbackActions]
          .filter((button) => !button.disabled && button.checkVisibility());
        if (!focusables.length) focusables.push($('app-confirm').querySelector('.modal-card'));
        const idx = focusables.indexOf(document.activeElement);
        const next = event.shiftKey
          ? (idx <= 0 ? focusables.length - 1 : idx - 1)
          : (idx < 0 || idx === focusables.length - 1 ? 0 : idx + 1);
        event.preventDefault();
        focusables[next].focus();
      }
      return;
    }
    if (event.key === 'Escape') {
      const activeWrap = document.activeElement?.closest('.route-pop-wrap');
      const isPopOpen = (/** @type {Element | null | undefined} */ wrap) => (
        /** @type {HTMLElement | null} */ (wrap?.querySelector('.route-pop'))?.hidden === false
      );
      const openWrap = isPopOpen(activeWrap)
        ? activeWrap
        : [...document.querySelectorAll('.route-pop-wrap')].find(isPopOpen);
      if (!openWrap) return;
      const chip = /** @type {HTMLElement | null} */ (openWrap.querySelector('[aria-haspopup="listbox"]'));
      const hadFocusInside = Boolean(document.activeElement && openWrap.contains(document.activeElement));
      closeRoutePops(undefined, { restoreFocus: hadFocusInside });
      event.preventDefault();
      if (hadFocusInside) chip?.focus?.();
    }
  });
  document.querySelectorAll('[data-import-cat]').forEach((button) => {
    button.addEventListener('click', () => showImportCat(button.dataset.importCat));
  });
  $('import-board-body').addEventListener('click', (event) => {
    const fold = event.target.closest('[data-import-fold]');
    if (!fold || !$('import-sessions').contains(fold)) {
      return;
    }
    event.preventDefault();
    const key = fold.dataset.importFold;
    const expanded = fold.getAttribute('aria-expanded') !== 'false';
    setSessionGroupExpanded(key, !expanded);
  });
  $('import-board-body').addEventListener('change', (event) => {
    const cluster = event.target.closest('[data-import-cluster]');
    if (cluster && event.target === cluster) {
      const key = cluster.dataset.importCluster;
      $('import-sessions').querySelectorAll('input[name="session-rel"]').forEach((node) => {
        if (!node.disabled && sessionGroupKey(node.value) === key) {
          node.checked = cluster.checked;
        }
      });
    }
    syncSessionClusters();
    syncImportSummary();
  });
  $('import-overwrite').addEventListener('change', syncImportSummary);
  $('import-attachments').addEventListener('change', () => {
    attachmentsTouched = true;
    syncImportSummary();
  });
  $('btn-import-select-all').addEventListener('click', () => {
    setGroupChecked(IMPORT_CATS[importCat].name, true);
    syncSessionClusters();
    syncImportSummary();
  });
  $('btn-import-select-none').addEventListener('click', () => {
    setGroupChecked(IMPORT_CATS[importCat].name, false);
    syncSessionClusters();
    syncImportSummary();
  });
  const importRunBtn = /** @type {HTMLButtonElement} */ ($('btn-import'));
  const importCancelBtn = /** @type {HTMLButtonElement} */ ($('btn-import-cancel'));
  const importResult = /** @type {HTMLParagraphElement} */ ($('import-result'));
  let importOpSeq = 0;
  let activeImportOpId = '';
  let importConfirming = false;
  let restoreImportCancel = null;
  const clearImportCancelFeedback = () => {
    if (!restoreImportCancel) return;
    restoreImportCancel();
    restoreImportCancel = null;
  };
  importRunBtn.addEventListener('click', async () => {
    if (importConfirming || importRunBtn.disabled) return;
    const overwrite = /** @type {HTMLInputElement} */ ($('import-overwrite')).checked;
    if (overwrite === true) {
      importConfirming = true;
      let confirmed = false;
      try {
        confirmed = await appConfirm({
          title: '覆盖已有内容并导入？',
          body: '已勾选「覆盖已有」，导入会覆盖同名会话、设置、技能、插件及关联凭据，且无法恢复。',
          confirmText: '覆盖并导入',
          cancelText: '取消',
          danger: true,
        });
      } finally {
        importConfirming = false;
      }
      if (!confirmed) return;
    }
    const opSeq = ++importOpSeq;
    const myOpId = `ui-import-${Date.now().toString(36)}-${opSeq}`;
    activeImportOpId = myOpId;
    setImportToolbarBusy(true);
    const restoreImport = launcherButtonBusy(importRunBtn, '正在导入…');
    importProgressPanel.show({ reset: true });
    importCancelBtn.hidden = false;
    importCancelBtn.disabled = false;
    importResult.textContent = '正在导入…';
    try {
      if (!api || typeof api.runImport !== 'function') {
        importResult.textContent = '导入暂不可用，请重试或重启启动器。';
        hintUnlessShown('import-result', importResult.textContent);
        return;
      }
      const result = await api?.runImport({
        ...scanOptions(),
        opId: myOpId,
        overwrite: /** @type {HTMLInputElement} */ ($('import-overwrite')).checked,
        importAttachments: /** @type {HTMLInputElement} */ ($('import-attachments')).checked,
        selectedRels: checkedValues('session-rel'),
        selectedSkillIds: checkedValues('skill-id'),
        selectedPluginNames: checkedValues('plugin-name'),
        selectedMcpIds: checkedValues('mcp-id'),
        selectedSettingIds: checkedValues('setting-id'),
        selectedPresetIds: checkedValues('preset-id'),
      });
      if (opSeq === importOpSeq) {
        importResult.textContent = summarizeImport(result);
        importResult.scrollTop = 0;
        if (result?.ok === false && !result.cancelled) {
          if (!importResult.checkVisibility()) {
            void appNotice({ title: '导入未完成', body: importResult.textContent || '', tone: 'error' });
          }
        }
      }
    } catch (error) {
      if (opSeq === importOpSeq) {
        console.warn('[launcher] import failed', error);
        importResult.textContent = '导入失败，请重试。';
        hintUnlessShown('import-result', importResult.textContent);
      }
    } finally {
      if (opSeq === importOpSeq) {
        restoreImport();
        setImportToolbarBusy(false);
        clearImportCancelFeedback();
        importCancelBtn.hidden = true;
        activeImportOpId = '';
        importProgressPanel.show({ active: false });
        if (typeof syncImportSlimState === 'function') syncImportSlimState();
      }
    }
  });
  importCancelBtn.addEventListener('click', async () => {
    restoreImportCancel = launcherButtonBusy(importCancelBtn, '正在取消…', '取消中…');
    // Capture the op we're cancelling BEFORE awaiting. `activeImportOpId`
    // is shared mutable state the run handler clears on completion — reading
    // it after an await could name a different (or no) operation.
    const cancellingOpId = activeImportOpId;
    // A cancellation outcome may only reach the UI while the op that
    // requested it still owns the import state. If A's cancel resolves after
    // A finished (or B started), writing it would overwrite a terminal
    // summary or a different operation's live progress.
    const stillOwns = () => cancellingOpId !== '' && activeImportOpId === cancellingOpId && importRunBtn.disabled === true;
    try {
      // Name the op we're cancelling so the service can refuse to abort a
      // different operation it owns (e.g. a slim plugin retry holding the
      // same slot).
      const reply = await api?.cancelImport?.({ opId: cancellingOpId });
      // A resolved refusal ({ok:false}) is still a refusal — the service
      // declined to abort (wrong owner, already done, or non-import work).
      // Surface it instead of silently showing a cancel that did nothing.
      if (reply && reply.ok === false && stillOwns()) {
        console.warn('[launcher] cancel import rejected', reply.error);
        importResult.textContent = '无法取消导入，请稍后重试。';
        hintUnlessShown('import-result', importResult.textContent);
        clearImportCancelFeedback();
      }
    } catch (error) {
      // A rejected cancellation is itself a terminal diagnostic — surface it
      // instead of leaving an unhandled rejection and a stuck-looking state.
      if (stillOwns()) {
        console.warn('[launcher] cancel import failed', error);
        importResult.textContent = '无法取消导入，请稍后重试。';
        hintUnlessShown('import-result', importResult.textContent);
        clearImportCancelFeedback();
      }
    }
  });
  if (typeof api?.onImportProgress === 'function') {
    api.onImportProgress((payload) => {
      // Late events from an earlier operation must not overwrite a terminal
      // summary; only accept progress while the run is still in flight, and
      // only when the event carries THIS operation's identity. An event with
      // no `op` is unowned and can never be attributed to the active run —
      // reject it too rather than let an unrelated emitter overwrite state.
      if (importRunBtn.disabled === false) {
        return;
      }
      if (typeof payload?.op !== 'string' || !payload.op || payload.op !== activeImportOpId) {
        return;
      }
      const text = importProgressText(payload);
      if (text) {
        importResult.textContent = text;
      }
    });
  }
  $('btn-refresh-releases').addEventListener('click', () => refreshReleases());
  $('btn-refresh-plugins').addEventListener('click', () => refreshPlugins());
  ['opt-quit', 'opt-auto', 'opt-ask', 'opt-tray'].forEach((id) => {
    $(id).addEventListener('change', (event) => saveSettings(event.currentTarget));
  });
  if (api?.onShowTab) {
    api.onShowTab((payload) => {
      if (payload?.tab) {
        activateTab(payload.tab);
      }
    });
  }
  if (api?.onDesktopFailed) {
    api.onDesktopFailed((payload) => {
      desktopActionError = payload?.error || '桌面端启动失败，请查看启动诊断或重试。';
      activateTab('home');
      setHint('');
      void refreshStatus();
      void refreshPlugins();
    });
  }
  if (api?.onDesktopReady) {
    api.onDesktopReady(() => {
      desktopActionError = '';
      setHint('');
      void refreshStatus();
      /** @type {any} */ (window).__launcherComponents?.refresh?.(false, false);
    });
  }
  if (api?.onDesktopStopped) {
    api.onDesktopStopped(() => {
      setHint('');
      void refreshStatus();
      /** @type {any} */ (window).__launcherComponents?.refresh?.(false, false);
    });
  }
  bindForegroundRefresh();
  if (api?.onLauncherHint) {
    api.onLauncherHint((payload) => {
      if (payload?.importResume) {
        setHint('上次导入已中断，临时文件已清理，可重新导入（已有项将跳过）。');
      } else {
        // Cold-start gate outcome (failed/incomplete update flow): hints are
        // shown verbatim, everything else falls back to the shared rendering.
        renderUpdateCheck(payload?.check);
        showUpdateFailure('');
        if (payload?.check?.hint || payload?.check?.status === 'error') reportUpdateNotice(updateCheckNotice(payload.check));
      }
      void refreshStatus();
    });
  }
  // Main-process confirmations (unverified installer, update asks) render on
  // this same app-confirm card instead of a native messagebox.
  if (api?.onAppConfirm) {
    api.onAppConfirm((payload) => {
      const id = payload && payload.id;
      void appConfirm({
        title: payload?.title,
        body: payload?.body,
        confirmText: payload?.confirmText || undefined,
        cancelText: payload?.cancelText || undefined,
        danger: payload?.danger === true,
      }).then((ok) => {
        void api.respondAppConfirm?.({ id, ok });
      });
    });
  }
  if (api?.updateCenter) {
    api.updateCenter.onState((view) => adoptUpdateCenter(view));
    void api.updateCenter.state().then(adoptUpdateCenter).catch((error) => { console.warn('[src/renderer/launcher.js] background operation failed', error); });
  }
  if (api?.onUpdateProgress) {
    api.onUpdateProgress((payload) => {
      const text = installPhaseText(payload);
      const prefix = installBusy ? 'install-progress' : 'update-progress';
      paintProgress(prefix, payload);
      const line = $(prefix);
      if (line && text) {
        line.textContent = text;
      }
      if (payload?.phase === 'error' && !installBusy && !updateBusy) setHint(text);
    });
  }
  if ($('btn-install-runtime')) {
    $('btn-install-runtime').addEventListener('click', () => installRuntime());
  }
  bindRuntimeCancelButton($('btn-install-cancel'), 'install-progress');
  bindRuntimeCancelButton($('btn-version-install-cancel'), 'update-progress');
}

document.addEventListener('DOMContentLoaded', () => {
  if (typeof window.watchShellTheme === 'function') {
    window.watchShellTheme();
  }
  const i18n = /** @type {any} */ (window).shellI18n;
  if (i18n) {
    if (typeof i18n.hydrate === 'function') i18n.hydrate(document);
    if (typeof i18n.watchLocale === 'function') i18n.watchLocale(pageShell());
    /** @type {any} */ (window).InfoTip?.refresh?.(document);
    if (typeof i18n.subscribe === 'function') {
      i18n.subscribe(() => {
        /** @type {any} */ (window).InfoTip?.refresh?.(document);
        const g = /** @type {any} */ (globalThis);
        if (lastStatus) {
          renderHomeStatus(lastStatus);
          renderInstallCard(lastStatus);
          renderRouteControls(lastStatus);
          if (typeof g.renderVersionsHead === 'function') g.renderVersionsHead(lastStatus);
          syncLauncherState(lastStatus);
          if (typeof g.lastConfig !== 'undefined' && g.lastConfig) syncSettingsControls(lastStatus, g.lastConfig);
        }
        if (centerView) renderCenterNotice(centerView);
        else if (g.lastUpdateCheck) renderUpdateCheck(g.lastUpdateCheck);
        if (g.lastReleasesPayload && typeof g.renderReleases === 'function') g.renderReleases(g.lastReleasesPayload);
      });
    }
  }
  bind();
  mountFeedbackSurfaces();
  /** @type {any} */ (window).__launcherComponents?.mountHome($('home-components'), pageShell());
  mountComponents();
  void refreshStatus();
});
