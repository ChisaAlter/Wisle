'use strict';

// Pure view-model and formatting helpers for the Update Center overlay.
// Loaded before `update-center.js` in the browser and re-exported by it in Node.

(() => {
  /** @type {any} */
  const i18n = typeof module !== 'undefined' && module.exports
    ? require('../shared/shell-i18n')
    : (typeof window !== 'undefined' ? /** @type {any} */ (window).shellI18n : null);

  /**
   * @param {string} key
   * @param {string} fallback
   * @param {Record<string, unknown>} [vars]
   * @param {unknown} [locale]
   * @returns {string}
   */
  function tr(key, fallback, vars, locale) {
    if (i18n && typeof i18n.t === 'function') {
      return i18n.t(key, vars, locale);
    }
    if (!vars) return fallback;
    return fallback.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => (
      Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== undefined && vars[name] !== null
        ? String(vars[name])
        : match
    ));
  }

  /** @param {unknown} bytes */
  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
    if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(value >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
    if (value >= 1024) return `${Math.round(value / 1024)} KB`;
    return `${value} B`;
  }

  /**
   * @param {number} seconds
   * @param {unknown} [locale]
   */
  function formatEta(seconds, locale) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    if (seconds < 60) {
      return tr('updateCenter.eta.seconds', '剩余约 {value} 秒', { value: Math.max(1, Math.round(seconds)) }, locale);
    }
    if (seconds < 3600) {
      return tr('updateCenter.eta.minutes', '剩余约 {value} 分钟', { value: Math.ceil(seconds / 60) }, locale);
    }
    return tr(
      'updateCenter.eta.hoursMinutes',
      '剩余约 {hours} 小时 {minutes} 分钟',
      { hours: Math.floor(seconds / 3600), minutes: Math.ceil((seconds % 3600) / 60) },
      locale,
    );
  }

  /** @param {number | null | undefined} ms */
  function formatClock(ms) {
    if (!ms) return '';
    const date = new Date(ms);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }

  /** @param {unknown} value */
  function formatDate(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
    return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
  }

  /**
   * @param {any} view
   * @param {string} id
   */
  function routeLabel(view, id) {
    return view.routes?.find((/** @type {any} */ route) => route.id === id)?.label || id;
  }

  /**
   * @param {any} view
   * @param {unknown} [locale]
   */
  function sizeLine(view, locale) {
    const plan = view.plan;
    if (!plan?.downloadBytes) return '';
    return tr('updateCenter.sizeLine', '需下载 {size}', { size: formatBytes(plan.downloadBytes) }, locale);
  }

  /**
   * @param {any} view
   * @param {any} progress
   * @param {string} prefix
   * @param {unknown} [locale]
   */
  function buildProgressLine(view, progress, prefix, locale) {
    if (!progress?.total) return { percent: null, text: prefix, state: 'indeterminate' };
    const percent = Math.min(100, Math.floor((progress.received / progress.total) * 100));
    const parts = [`${formatBytes(progress.received)} / ${formatBytes(progress.total)}`];
    if (view.phase === 'downloading' && progress.bytesPerSecond > 0) parts.push(`${formatBytes(progress.bytesPerSecond)}/s`);
    if (view.phase === 'downloading') parts.push(formatEta(progress.etaSeconds, locale));
    if (view.phase === 'downloading' && progress.resumedFrom > 0) {
      parts.push(tr('updateCenter.resumedFrom', '从 {size} 处继续', { size: formatBytes(progress.resumedFrom) }, locale));
    }
    if (progress.retrying) {
      parts.push(tr(
        'updateCenter.retrying',
        '连接中断，正在重试（{attempt}/{maxAttempts}）',
        { attempt: progress.retrying.attempt, maxAttempts: progress.retrying.maxAttempts },
        locale,
      ));
    }
    return { percent, text: [prefix, ...parts].filter(Boolean).join(' · '), state: view.phase === 'paused' ? 'paused' : 'active' };
  }

  /** @param {unknown} error */
  function cleanErrorMessage(error) {
    const raw = (error && typeof error === 'object' && 'message' in error)
      ? /** @type {{ message?: unknown }} */ (error).message
      : error;
    return String(raw ?? '')
      .replace(/^Error invoking remote method '[^']*':\s*/i, '')
      .replace(/^Error:\s*/, '')
      .trim();
  }

  /**
   * Maps a rejected Update Center command ID to its error operation, cleaned
   * message, and retry action.
   * @param {string} id
   * @param {any} arg
   * @param {unknown} error
   */
  function describeCommandError(id, arg, error) {
    const commandId = String(id || 'check');
    const operationMap = /** @type {Record<string, string>} */ ({
      check: 'check',
      download: 'download',
      downloadFull: 'download',
      resume: 'download',
      install: 'install',
      installVersion: 'install',
      setRoute: 'setRoute',
      setAutoDownload: 'setAutoDownload',
      pause: 'pause',
      cancel: 'cancel',
    });
    const operation = operationMap[commandId] || commandId;
    /** @type {{ id: string, arg?: any }} */
    const retry = arg !== undefined ? { id: commandId, arg } : { id: commandId };
    return {
      operation,
      message: cleanErrorMessage(error) || '原因未知，请重试。',
      retry,
    };
  }

  /**
   * @param {string} id
   * @param {string} label
   * @param {any} retry
   */
  function buildRetryAction(id, label, retry) {
    /** @type {any} */
    const action = { id, label, kind: 'primary' };
    if (retry?.arg !== undefined) action.arg = retry.arg;
    return action;
  }

  /**
   * @param {any} view
   * @param {any} target
   * @param {any} error
   * @param {unknown} [locale]
   */
  function describeErrorActions(view, target, error, locale) {
    if (error.operation === 'download') {
      const retryId = error.retry?.id || 'resume';
      const retryLabel = retryId === 'downloadFull'
        ? tr('updateCenter.action.redownloadFull', '重新下载完整包', undefined, locale)
        : (error.canResume
          ? tr('updateCenter.action.resume', '继续下载', undefined, locale)
          : tr('updateCenter.action.redownload', '重新下载', undefined, locale));
      const actions = [];
      if (view.plan?.method === 'delta' && retryId !== 'downloadFull') {
        actions.push({ id: 'downloadFull', label: tr('updateCenter.action.downloadFull', '完整下载', undefined, locale), kind: 'link' });
      }
      actions.push(buildRetryAction(retryId, retryLabel, error.retry));
      return actions;
    }
    if (error.operation === 'install') {
      if (error.retry?.id === 'install' || error.retry?.id === 'installVersion') {
        return [buildRetryAction(error.retry.id, tr('updateCenter.action.retryInstall', '重试安装', undefined, locale), error.retry)];
      }
      return [{ id: target ? 'resume' : 'check', label: tr('updateCenter.action.redownloadAndInstall', '重新下载并安装', undefined, locale), kind: 'primary' }];
    }
    return [buildRetryAction(error.retry?.id || 'check', tr('updateCenter.action.retry', '重试', undefined, locale), error.retry)];
  }

  /**
   * @param {any} view
   * @param {any} target
   * @param {string} versionLine
   * @param {(prefix: string) => any} progressLine
   * @param {any} out
   * @param {unknown} [locale]
   */
  function describeErrorPhase(view, target, versionLine, progressLine, out, locale) {
    const error = view.error || {};
    out.headline = target
      ? `v${target.version}`
      : tr('updateCenter.headline.idle', '当前版本 v{version}', { version: view.current }, locale);
    out.subline = target ? versionLine : '';
    if (error.operation === 'download' && view.progress?.total) {
      out.progress = { ...progressLine(tr('updateCenter.progress.stopped', '已停止', undefined, locale)), state: 'paused' };
    }
    const problemActions = [];
    if (error.suggestRoute) {
      problemActions.push({
        id: 'setRoute',
        arg: error.suggestRoute,
        label: tr('updateCenter.action.switchRoute', '改用 {route} 线路', { route: routeLabel(view, error.suggestRoute) }, locale),
        kind: 'secondary',
      });
    }
    const leadMap = /** @type {Record<string, [string, string]>} */ ({
      check: ['updateCenter.error.check', '检查更新失败'],
      download: ['updateCenter.error.download', '下载未完成'],
      install: ['updateCenter.error.install', '未能启动安装程序'],
      setRoute: ['updateCenter.error.setRoute', '切换线路失败'],
      setAutoDownload: ['updateCenter.error.setAutoDownload', '自动下载设置保存失败'],
      pause: ['updateCenter.error.pause', '暂停下载失败'],
      cancel: ['updateCenter.error.cancel', '取消下载失败'],
    });
    const leadEntry = leadMap[String(error.operation || '')] || ['updateCenter.error.generic', '更新失败'];
    const lead = tr(leadEntry[0], leadEntry[1], undefined, locale);
    const message = String(error.message || tr('updateCenter.error.unknownReason', '原因未知，请重试。', undefined, locale)).trim();
    const effectiveLocale = locale || (i18n && typeof i18n.getLocale === 'function' ? i18n.getLocale() : 'zh');
    let networkHint = '';
    if (error.network) {
      const hintBody = tr('updateCenter.error.networkHint', '网络异常或线路不可达，请检查网络或切换线路。', undefined, locale)
        .replace(/^[。.]+/, '')
        .trim();
      if (hintBody) {
        const sep = effectiveLocale === 'en'
          ? (/[.!?]$/.test(message) ? ' ' : '. ')
          : (/[。！？]$/.test(message) ? '' : '。');
        networkHint = `${sep}${hintBody}`;
      }
    }
    out.problem = {
      tone: 'error',
      text: tr('updateCenter.error.format', '{lead}：{message}{networkHint}', { lead, message, networkHint }, locale),
      actions: problemActions,
    };
    out.actions = describeErrorActions(view, target, error, locale);
  }

  /**
   * @param {any} view
   * @param {any} target
   * @param {string} versionLine
   * @param {string} readyVersionLine
   * @param {(prefix: string) => any} progressLine
   * @param {any} out
   * @param {unknown} [locale]
   */
  function describeActivePhase(view, target, versionLine, readyVersionLine, progressLine, out, locale) {
    switch (view.phase) {
      case 'available':
        out.headline = tr('updateCenter.headline.available', '新版本 v{version}', { version: target.version }, locale);
        out.subline = versionLine;
        out.actions = [];
        if (view.plan?.method === 'delta') {
          out.actions.push({
            id: 'downloadFull',
            label: tr('updateCenter.action.downloadFullSize', '完整下载（{size}）', { size: formatBytes(view.plan.fullBytes) }, locale),
            kind: 'link',
          });
        }
        out.actions.push({ id: 'download', label: tr('updateCenter.action.download', '下载更新', undefined, locale), kind: 'primary' });
        return true;
      case 'downloading':
        out.headline = tr('updateCenter.headline.downloading', '正在下载 v{version}', { version: target.version }, locale);
        out.subline = versionLine;
        out.progress = progressLine(view.explicit ? '' : tr('updateCenter.progress.background', '后台下载', undefined, locale));
        out.actions = [
          { id: 'cancel', label: tr('updateCenter.action.cancelDownload', '取消下载', undefined, locale), kind: 'link' },
          { id: 'pause', label: tr('updateCenter.action.pause', '暂停', undefined, locale), kind: 'primary' },
        ];
        return true;
      case 'paused':
        out.headline = tr('updateCenter.headline.paused', '已暂停 v{version}', { version: target.version }, locale);
        out.subline = versionLine;
        // Pausing the checksum request creates no partial file. An
        // indeterminate (full-width) bar would imply work was still in progress.
        if (view.progress?.total) out.progress = progressLine(tr('updateCenter.progress.paused', '已暂停', undefined, locale));
        out.actions = [
          { id: 'cancel', label: tr('updateCenter.action.cancelDownload', '取消下载', undefined, locale), kind: 'link' },
          { id: 'resume', label: tr('updateCenter.action.resume', '继续下载', undefined, locale), kind: 'primary' },
        ];
        return true;
      case 'verifying':
        out.headline = tr('updateCenter.headline.verifying', '正在验证 v{version}', { version: target?.version || '' }, locale);
        out.subline = versionLine;
        out.progress = {
          percent: null,
          text: tr('updateCenter.progress.verifying', '正在验证安装包…', undefined, locale),
          state: 'indeterminate',
        };
        out.actions = [{ id: 'install', label: tr('updateCenter.action.verifying', '正在验证…', undefined, locale), kind: 'primary', disabled: true }];
        return true;
      case 'ready':
        out.headline = tr('updateCenter.headline.ready', 'v{version} 已准备好', { version: target.version }, locale);
        out.badge = { text: tr('updateCenter.badge.ready', '可安装', undefined, locale), tone: 'ready' };
        out.subline = readyVersionLine;
        out.actions = [
          { id: 'close', label: tr('updateCenter.action.later', '稍后', undefined, locale), kind: 'secondary' },
          {
            id: 'install',
            label: view.platform === 'darwin'
              ? tr('updateCenter.action.openDmg', '打开安装包', undefined, locale)
              : tr('updateCenter.action.installNow', '安装并重启', undefined, locale),
            kind: 'primary',
          },
        ];
        if (view.error?.manual) {
          out.problem = {
            tone: 'info',
            text: view.error.message || tr('updateCenter.error.manualInstall', '请在打开的安装包中完成更新。', undefined, locale),
            actions: [],
          };
        }
        return true;
      case 'installing':
        out.headline = tr('updateCenter.headline.installing', '正在安装 v{version}', { version: target?.version || '' }, locale);
        out.subline = tr('updateCenter.subline.installing', '正在启动安装程序，Wisle 将自动重启并完成更新。', undefined, locale);
        out.progress = {
          percent: null,
          text: tr('updateCenter.progress.launchingInstaller', '正在启动安装程序…', undefined, locale),
          state: 'indeterminate',
        };
        out.actions = [{ id: 'install', label: tr('updateCenter.action.installing', '正在安装…', undefined, locale), kind: 'primary', disabled: true }];
        return true;
      default:
        return false;
    }
  }

  /**
   * Copy and actions for one snapshot. Actions are { id, label, kind } where
   * kind is primary | secondary | link | danger.
   * @param {any} view
   * @param {unknown} [locale]
   */
  function describe(view, locale) {
    const target = view.target;
    /** @type {any} */
    const out = {
      headline: '', badge: null, subline: '', progress: null, problem: null, actions: [], notes: Boolean(target),
    };
    const releasedDate = target ? formatDate(target.publishedAt) : '';
    const baseVersionParts = target
      ? [
        releasedDate && tr('updateCenter.releasedAt', '发布于 {date}', { date: releasedDate }, locale),
        tr('updateCenter.currentShort', '当前 v{version}', { version: view.current }, locale),
      ].filter(Boolean)
      : [];
    const readyVersionLine = baseVersionParts.join(' · ');
    const versionLine = target
      ? [...baseVersionParts, sizeLine(view, locale)].filter(Boolean).join(' · ')
      : '';
    /** @param {string} prefix */
    const progressLine = (prefix) => buildProgressLine(view, view.progress, prefix, locale);

    if (view.phase === 'idle' || view.phase === 'current') {
      out.headline = view.phase === 'current'
        ? tr('updateCenter.headline.current', '已是最新版本 v{version}', { version: view.current }, locale)
        : tr('updateCenter.headline.idle', '当前版本 v{version}', { version: view.current }, locale);
      out.subline = view.checkedAt
        ? tr('updateCenter.subline.checkedAt', '上次检查 {time} · 线路 {route}', {
          time: formatClock(view.checkedAt),
          route: routeLabel(view, view.route),
        }, locale)
        : '';
      out.actions = [{ id: 'check', label: tr('updateCenter.action.check', '检查更新', undefined, locale), kind: 'primary' }];
    } else if (view.phase === 'checking') {
      out.headline = tr('updateCenter.headline.checking', '正在检查更新…', undefined, locale);
      out.subline = tr('updateCenter.subline.checking', '当前 v{version} · 线路 {route}', {
        version: view.current,
        route: routeLabel(view, view.route),
      }, locale);
      out.actions = [{ id: 'check', label: tr('updateCenter.action.checking', '正在检查…', undefined, locale), kind: 'primary', disabled: true }];
    } else if (view.phase === 'error') {
      describeErrorPhase(view, target, versionLine, progressLine, out, locale);
    } else if (!describeActivePhase(view, target, versionLine, readyVersionLine, progressLine, out, locale)) {
      out.headline = tr('updateCenter.headline.idle', '当前版本 v{version}', { version: view.current }, locale);
      out.actions = [{ id: 'check', label: tr('updateCenter.action.check', '检查更新', undefined, locale), kind: 'primary' }];
    }
    return out;
  }

  const exportsObj = { tr, describe, describeCommandError, cleanErrorMessage, formatBytes, formatEta };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportsObj;
  }
  if (typeof window !== 'undefined') {
    /** @type {any} */ (window).whaleUpdateCenterModel = exportsObj;
  }
})();
