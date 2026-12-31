import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { deriveTargetUxState } from '../../../../../src/shared/env-contract/target-state.js';
import {
  IconCheck,
  IconChevronRight,
  IconCloud,
  IconDesktop,
  IconLocal,
  IconPeer,
  TargetKindIcon,
} from '../icons.jsx';
import {
  getTargetDisplayName,
  getTargetSubtitle,
  isCreditsExhausted,
  useCloudV2State,
} from '../store.js';

import { TargetDestinations, listCloudDestinations } from './TargetDestinations.jsx';
import { switchFailureText, transferStageLabel } from '../switch-feedback.js';
import { targetMenuLayout, targetSubmenuLayout } from '../target-menu-layout.js';
import { resolveTargetAxes } from '../transfer-records.js';
import { resolveSessionTargetView } from '../peer-session.js';

function focusMenuItem(menu, key) {
  const items = [...menu.querySelectorAll('button:enabled')];
  if (!items.length) {
    menu.focus();
    return;
  }
  const current = items.indexOf(document.activeElement);
  const last = items.length - 1;
  const next = {
    Home: 0,
    End: last,
    ArrowUp: current <= 0 ? last : current - 1,
    ArrowDown: current === last ? 0 : current + 1,
  };
  items[next[key]]?.focus();
}

function moveFocus(event) {
  if (event.nativeEvent?.isComposing) return;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  focusMenuItem(event.currentTarget, event.key);
}

/**
 * Shared target trigger in the New Session row and active composer dock.
 * Strictly enforces click-again-to-close with synced `aria-expanded`.
 */
export function ComposerTargetTrigger({
  store,
  controller,
  sessionId,
  sessionTarget,
  entityKind = 'session',
  entityId = sessionId || 'hero_new',
  botAutomationState,
  displayName = '',
  mode,
}) {
  const effectiveMode = mode || (sessionId ? 'active' : 'hero');
  const isHero = effectiveMode === 'hero';
  const triggerId = `dshc_composer_${sessionId || 'hero_new'}`;
  const heroIssue = useCloudV2State(store, (s) => !sessionId && s.issues.hero_new);

  const menuOpen = useCloudV2State(store, (s) => s.targetMenuOpen && s.targetMenuTriggerId === triggerId);
  const heroTarget = useCloudV2State(store, (s) => s.heroTarget);
  const creatingBlank = useCloudV2State(store, (s) => s.creatingBlank);
  const entityTarget = useCloudV2State(store, (s) => (sessionId ? s.entityTargets[sessionId] ?? null : null));
  const lifecycleInfo = useCloudV2State(store, (s) => (sessionId ? s.entityLifecycles[entityId] ?? null : null));
  const otherClouds = useCloudV2State(store, (s) => s.otherClouds);
  const offlineTargets = useCloudV2State(store, (s) => s.offlineTargets);
  const targetStates = useCloudV2State(store, (s) => s.targetStates);
  const connections = useCloudV2State(store, (s) => s.connections);
  const targets = useCloudV2State(store, (s) => s.targets);
  const devices = useCloudV2State(store, (s) => s.devices);

  const baseTarget = !sessionId
    ? heroTarget
    : (entityTarget || sessionTarget || { kind: 'local', connectionId: 'local', displayName: '本机' });
  const liveTarget = baseTarget?.targetKey
    ? targets.find((t) => t.targetKey === baseTarget.targetKey) ?? null
    : null;
  const currentTarget = resolveSessionTargetView(baseTarget, liveTarget, devices);
  const targetConn = currentTarget?.connectionId
    ? connections.find((c) => c.connectionId === currentTarget.connectionId) ?? null
    : null;

  const kind = currentTarget?.kind || 'local';
  const isCloud = kind !== 'local' && kind !== 'peer-device';
  const uxState = isCloud
    ? deriveTargetUxState(resolveTargetAxes({ target: currentTarget, connection: targetConn, targetStates, offlineTargets }))
    : null;
  const lifecycle = lifecycleInfo?.lifecycle || 'ACTIVE';
  const isBusy = lifecycle === 'SWITCHING';
  const isConfirming = lifecycle === 'CONFIRMING';
  const isUnhealthy = lifecycle === 'COMMITTED_UNHEALTHY';
  const isRemoteOwned = lifecycle === 'REMOTE_OWNED';
  const isOffline = kind === 'peer-device' && currentTarget?.online === false;
  const disabled = creatingBlank || isBusy || isConfirming || isUnhealthy || isRemoteOwned || isOffline;

  const targetDisplayName = getTargetDisplayName(currentTarget, otherClouds);
  const dstDisplayName = lifecycleInfo?.dstDisplayName
    || lifecycleInfo?.transfer?.dstDisplayName
    || getTargetDisplayName(lifecycleInfo?.dstKind ?? lifecycleInfo?.transfer?.dstKind, otherClouds);
  const label = creatingBlank ? '正在创建会话…' : isBusy
    ? transferStageLabel(lifecycleInfo, dstDisplayName)
    : isConfirming
      ? '正在确认切换结果…'
      : isUnhealthy
        ? `${targetDisplayName} · 暂未就绪`
        : uxState?.label
          ? `${targetDisplayName} · ${uxState.label}`
          : targetDisplayName;

  const dotClass = isBusy
    ? null
    : isConfirming || isUnhealthy || uxState?.tone === 'warn'
      ? 'dshc-machineDot warn'
      : isOffline || (uxState && uxState.kind !== 'active' && uxState.kind !== 'unknown')
        ? 'dshc-machineDot'
        : kind === 'primary-cloud'
          ? 'dshc-machineDot cloud'
          : kind === 'other-cloud'
            ? 'dshc-machineDot external'
            : 'dshc-machineDot online';

  const handleClick = useCallback((e) => {
    e.stopPropagation();
    if (disabled) return;
    const { left, top, bottom } = e.currentTarget.getBoundingClientRect();
    store.openTargetMenu({
      triggerId,
      entityId,
      entityKind,
      botAutomationState,
      mode: effectiveMode,
      displayName,
      currentTarget,
      anchorRect: { left, top, bottom },
    });
  }, [botAutomationState, currentTarget, disabled, displayName, effectiveMode, entityId, entityKind, store, triggerId]);

  const trigger = (
    <button
      type="button"
      className="dshc-machineTrigger"
      data-dshc-draft-target={isHero ? '' : undefined}
      data-dshc-target-trigger={triggerId}
      aria-haspopup="menu"
      aria-expanded={menuOpen ? 'true' : 'false'}
      aria-busy={isBusy || isConfirming ? 'true' : 'false'}
      aria-label={isBusy || isConfirming ? label : isHero ? `切换运行环境，当前：${label}` : '切换运行环境'}
      title={label}
      disabled={disabled}
      onClick={handleClick}
      aria-description={label}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!menuOpen) handleClick(event);
        else {
          const menu = document.querySelector('[data-dshc-popover="primary"]');
          if (menu) focusMenuItem(menu, event.key === 'ArrowUp' ? 'End' : 'Home');
        }
      }}
    >
      <span className="dshc-machineIcon">
        {isBusy ? (
          <span className="dshc-spinner dshc-spinner--sm" />
        ) : isHero && kind === 'local' ? (
          <IconDesktop size={16} />
        ) : (
          <TargetKindIcon kind={kind} size={isHero ? 16 : 14} />
        )}
      </span>
      <span className="dshc-machineName">{label}</span>
      {!isHero && dotClass ? <span className={dotClass} aria-hidden="true" /> : null}
    </button>
  );
  const transfer = lifecycleInfo?.transfer;
  const canCancel = isBusy && transfer?.canCancel === true && transfer?.cancelling !== true && controller;
  if (!canCancel && !heroIssue) return trigger;
  return (
    <span className="dshc-trigger-row">
      {trigger}
      {canCancel && (
        <button type="button" className="dshc-btn-sm ghost" data-dshc-action="cancel-switch"
          onClick={() => void controller.cancelTransfer(transfer.opId, entityId)}>取消</button>
      )}
      {heroIssue && (
        <span className="dshc-inline-issue" data-dshc-issue="hero_new">
          <span role="alert" title={heroIssue.text}>{heroIssue.text}</span>
          <button className="dshc-btn-sm ghost" type="button" onClick={() => store.setIssue('hero_new')}>关闭</button>
        </span>
      )}
    </span>
  );
}

/**
 * Shared CAPY-minimal floating cascading target menu (232px primary + 196px submenu).
 * Mounted once in `shell.overlay` and driven by `CloudV2Store` so BOTH
 * Composer (`conversation.composer.dock.leading`) and Whale (`BotSidebarCard`)
 * share the exact same popover geometry, diagonal hover bridge, 140ms timer,
 * viewport auto-flip, keyboard navigation, and `SwitchTransactionController`.
 */
export function TargetSwitcherPopover({ store, controller, onOpenSettings }) {
  const open = useCloudV2State(store, (s) => s.targetMenuOpen);
  const mode = useCloudV2State(store, (s) => s.targetMenuMode);
  const entityId = useCloudV2State(store, (s) => s.targetMenuEntityId);
  const entityKind = useCloudV2State(store, (s) => s.targetMenuEntityKind);
  const automation = useCloudV2State(store, (s) => s.targetMenuBotAutomation);
  const displayName = useCloudV2State(store, (s) => s.targetMenuDisplayName);
  const triggerId = useCloudV2State(store, (s) => s.targetMenuTriggerId);
  const anchorRect = useCloudV2State(store, (s) => s.targetMenuAnchorRect);
  const currentTarget = useCloudV2State(store, (s) => s.targetMenuCurrentTarget);
  const activeSubmenu = useCloudV2State(store, (s) => s.activeSubmenu);
  const connections = useCloudV2State(store, (s) => s.connections);
  const devices = useCloudV2State(store, (s) => s.devices);
  const otherClouds = useCloudV2State(store, (s) => s.otherClouds);
  const credits = useCloudV2State(store, (s) => s.credits);
  const signedIn = useCloudV2State(store, (s) => s.signedIn);
  const targetStates = useCloudV2State(store, (s) => s.targetStates);
  const offlineTargets = useCloudV2State(store, (s) => s.offlineTargets);
  const targets = useCloudV2State(store, (s) => s.targets);
  const reservation = useCloudV2State(store, s => s.targets.find(t =>
    t.connectionId === s.primaryConnectionId && t.kind === 'primary-cloud')?.transferHoldMilliCredits);

  const popRef = useRef(null);
  const subRef = useRef(null);
  const closeTimerRef = useRef(null);
  const focusSubmenuOnOpenRef = useRef(false);
  const returnToRow = useRef(null);
  const [layout, setLayout] = useState({});
  const stacked = layout.side === null;

  const clearSubmenuTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleSubmenuClose = useCallback(() => {
    clearSubmenuTimer();
    if (subRef.current?.contains(document.activeElement)) return;
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      store.setActiveSubmenu(null);
    }, 140);
  }, [clearSubmenuTimer, store]);

  useEffect(() => clearSubmenuTimer, [clearSubmenuTimer, open]);

  const backToPrimary = useCallback(() => {
    clearSubmenuTimer();
    returnToRow.current = store.getState().activeSubmenu;
    store.setActiveSubmenu(null);
  }, [clearSubmenuTimer, store]);

  useLayoutEffect(() => {
    if (activeSubmenu || !returnToRow.current) return;
    popRef.current?.querySelector(`[data-dshc-submenu="${returnToRow.current}"]`)?.focus();
    returnToRow.current = null;
  }, [activeSubmenu]);

  useLayoutEffect(() => {
    if (!open) return;
    const menu = popRef.current;
    const submenu = subRef.current;
    const trigger = triggerId
      ? document.querySelector(`[data-dshc-target-trigger="${CSS.escape(triggerId)}"]`)
      : null;
    const reposition = () => {
      // Sidebar rows can unmount as soon as their own menu closes.
      const anchor = trigger?.getBoundingClientRect() ?? anchorRect;
      if (!anchor) return;
      const next = targetMenuLayout({
        anchor,
        width: menu.offsetWidth,
        height: menu.scrollHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        above: Boolean(trigger),
      });
      const row = activeSubmenu ? menu.querySelector(`[data-dshc-submenu="${activeSubmenu}"]`) : null;
      const secondary = row && submenu
        ? targetSubmenuLayout(next, row.offsetTop - menu.scrollTop, submenu.scrollHeight, window.innerHeight)
        : null;
      setLayout({ ...next, secondary });
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    observer.observe(menu);
    if (trigger) observer.observe(trigger);
    if (submenu) observer.observe(submenu);
    menu.addEventListener('scroll', reposition);
    window.addEventListener('resize', reposition);
    return () => {
      observer.disconnect();
      menu.removeEventListener('scroll', reposition);
      window.removeEventListener('resize', reposition);
    };
  }, [open, anchorRect, triggerId, activeSubmenu]);

  useLayoutEffect(() => {
    if (!open) return;
    const menu = popRef.current;
    const item = menu.querySelector('[aria-checked="true"]:enabled') ?? menu.querySelector('button:enabled');
    item?.focus();
  }, [open, triggerId]);

  useLayoutEffect(() => {
    if (!activeSubmenu || !layout.secondary || (!focusSubmenuOnOpenRef.current && !stacked)) return;
    focusSubmenuOnOpenRef.current = false;
    const menu = subRef.current;
    if (menu && !menu.contains(document.activeElement)) focusMenuItem(menu, 'Home');
  }, [activeSubmenu, layout.secondary, stacked]);

  // Resizing a scrollable list keeps DOM focus but can clip its current item.
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (subRef.current?.contains(focused) || popRef.current?.contains(focused)) {
      focused.scrollIntoView({ block: 'nearest' });
    }
  }, [layout.primary?.maxHeight, layout.secondary?.maxHeight, stacked]);

  useEffect(() => {
    if (!open) return;
    const findTrigger = () => (triggerId
      ? document.querySelector(`[data-dshc-target-trigger="${CSS.escape(triggerId)}"]`)
      : null);
    const dismissOutside = (event) => {
      const trigger = findTrigger();
      if (popRef.current?.contains(event.target) || subRef.current?.contains(event.target) || trigger?.contains(event.target)) return;
      store.closeTargetMenu();
    };
    const escape = (event) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event.repeat) return;
      event.preventDefault();
      event.stopPropagation();
      if (store.getState().activeSubmenu) backToPrimary();
      else {
        store.closeTargetMenu();
        findTrigger()?.focus();
      }
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open, triggerId, store, backToPrimary]);

  if (!open) return null;

  const isHero = mode === 'hero';
  const curKind = currentTarget?.kind || 'local';
  const isExhausted = isCreditsExhausted(credits, signedIn);
  const reservationShortfall = signedIn && credits.loaded && Number.isFinite(credits.remaining)
    && reservation > 0 && credits.remaining < reservation / 1000;
  const transferBlock = isExhausted ? '点数不足' :
    reservationShortfall ? `需预留 ${reservation / 1000} 点` : null;
  const liveCurTarget = currentTarget?.targetKey
    ? targets.find((t) => t.targetKey === currentTarget.targetKey) ?? null
    : null;
  const resolvedCurTarget = resolveSessionTargetView(currentTarget, liveCurTarget, devices);
  const curConn = resolvedCurTarget?.connectionId
    ? connections.find((c) => c.connectionId === resolvedCurTarget.connectionId) ?? null
    : null;
  const isCurCloud = curKind !== 'local' && curKind !== 'peer-device';
  const curUx = isCurCloud
    ? deriveTargetUxState(resolveTargetAxes({ target: resolvedCurTarget, connection: curConn, targetStates, offlineTargets }))
    : null;
  const headName = getTargetDisplayName(resolvedCurTarget, otherClouds);
  const headSub = curUx?.label ? `${getTargetSubtitle(curKind)} · ${curUx.label}` : getTargetSubtitle(curKind);
  const dotCls = curUx?.tone === 'warn'
    ? 'dshc-machineDot warn'
    : curKind === 'peer-device' || (curUx && curUx.kind !== 'active' && curUx.kind !== 'unknown')
      ? 'dshc-machineDot'
      : curKind === 'primary-cloud'
        ? 'dshc-machineDot cloud'
        : curKind === 'other-cloud'
          ? 'dshc-machineDot external'
          : 'dshc-machineDot online';

  const { hasMultipleClouds } = listCloudDestinations({ connections, otherClouds, signedIn });
  const peerDevices = devices.filter((device) => !device.current);

  const handlePickTarget = async (destKind, extra = {}) => {
    clearSubmenuTimer();
    const trigger = triggerId
      ? popRef.current?.ownerDocument.querySelector(`[data-dshc-target-trigger="${CSS.escape(triggerId)}"]`)
      : null;
    trigger?.focus({ preventScroll: true });
    store.closeTargetMenu();
    if (destKind === 'primary-cloud' && !signedIn) {
      onOpenSettings?.();
      return;
    }
    const sameTarget = destKind === curKind
      && (!extra.connectionId || extra.connectionId === currentTarget?.connectionId)
      && (!extra.spaceId || extra.spaceId === currentTarget?.spaceId);
    if (sameTarget) return;
    const issueEntityId = entityId || 'hero_new';
    if (destKind === 'peer-device' && isHero) {
      const res = await store.createPeerSession({
        deviceId: extra.connectionId,
        ...(extra.spaceId ? { spaceId: extra.spaceId } : {}),
      });
      if (res?.ok !== true) {
        const code = res?.lastErrorCode ?? res?.code ?? res?.errorCode;
        store.setIssue(issueEntityId, switchFailureText(res, '无法在目标设备新建会话'), undefined, code ? { code } : undefined);
      } else {
        store.setIssue(issueEntityId);
      }
      return;
    }
    const skipAccountSwitch = !isHero && isCurCloud && (destKind === 'primary-cloud' || destKind === 'other-cloud');
    if (destKind === 'primary-cloud' && extra.connectionId && !skipAccountSwitch) {
      const snap = store.getState();
      const conn = snap.connections.find((c) => c.connectionId === extra.connectionId);
      if (extra.connectionId !== snap.primaryConnectionId) {
        const res = await store.authenticate({ action: 'selectAccount', connectionId: extra.connectionId });
        if (res?.ok !== true) {
          const code = res?.lastErrorCode ?? res?.code ?? res?.errorCode;
          store.setIssue(issueEntityId, switchFailureText(res), undefined, code ? { code } : undefined);
          return;
        }
      }
      const latestConn = store.getState().connections.find((c) => c.connectionId === extra.connectionId) ?? conn;
      if (extra.spaceId && latestConn && latestConn.spaceId !== extra.spaceId) {
        const res = await store.authenticate({ action: 'selectSpace', connectionId: extra.connectionId, spaceId: extra.spaceId });
        if (res?.ok !== true) {
          const code = res?.lastErrorCode ?? res?.code ?? res?.errorCode;
          store.setIssue(issueEntityId, switchFailureText(res), undefined, code ? { code } : undefined);
          return;
        }
      }
    }
    if (isHero) {
      void store.chooseHeroTarget({ kind: destKind, ...extra }, entityId === 'hero_new' ? null : entityId);
      return;
    }
    if (extra.otherCloudId && !skipAccountSwitch) store.setSelectedOtherCloudId(extra.otherCloudId);
    void controller.switchEntity({
      entityId,
      entityKind,
      displayName,
      srcTarget: currentTarget || { kind: curKind },
      ...(entityKind === 'bot' ? { botAutomationState: automation } : {}),
      dstTarget: {
        kind: destKind,
        ...(extra.connectionId ? { connectionId: extra.connectionId } : {}),
        ...(extra.spaceId ? { spaceId: extra.spaceId } : {}),
        ...(extra.otherCloudId ? { otherCloudId: extra.otherCloudId } : {}),
        ...(extra.displayName ? { displayName: extra.displayName } : {}),
      },
    });
  };

  const openSubmenu = (event, kind) => {
    if (stacked || event.pointerType !== 'mouse') return;
    clearSubmenuTimer();
    store.setActiveSubmenu(kind);
  };

  const enterSubmenu = (event, kind) => {
    event.preventDefault();
    event.stopPropagation();
    clearSubmenuTimer();
    if (activeSubmenu === kind) {
      focusMenuItem(subRef.current, 'Home');
    } else {
      focusSubmenuOnOpenRef.current = true;
      store.setActiveSubmenu(kind);
    }
  };

  const submenuProps = (kind) => ({
    'data-dshc-submenu': kind,
    'aria-haspopup': 'menu',
    'aria-expanded': activeSubmenu === kind,
    onPointerMove: (event) => {
      // Keyboard activation can put the menu under a stationary cursor.
      openSubmenu(event, kind);
    },
    onClick: (event) => enterSubmenu(event, kind),
    onKeyDown: (event) => {
      if (!event.nativeEvent.isComposing && event.key === 'ArrowRight') enterSubmenu(event, kind);
    },
  });

  return (
    <>
      <div
        ref={popRef}
        className="dshc-popover"
        role="menu"
        aria-label="切换运行环境"
        data-dshc-popover="primary"
        style={layout.primary}
        data-replaced={stacked && activeSubmenu ? 'true' : undefined}
        onKeyDown={moveFocus}
        onMouseLeave={stacked ? undefined : scheduleSubmenuClose}
        onMouseEnter={clearSubmenuTimer}
      >
        <div className="dshc-pop-head">
          <div className="dshc-pop-head-top">
            <span className="dshc-pop-head-name">{headName}</span>
            {!isHero && <span className={dotCls} aria-hidden="true" />}
          </div>
          <div className="dshc-pop-head-sub">{headSub}</div>
        </div>
        <div className="dshc-pop-divider" />

        {isHero ? (
          <>
            <button
              type="button"
              className="dshc-menu-row"
              role="menuitemradio"
              aria-checked={curKind === 'local'}
              data-dshc-pick="local"
              onPointerMove={(event) => openSubmenu(event, null)}
              onClick={() => void handlePickTarget('local')}
            >
              <span className="dshc-menu-icon"><IconDesktop size={16} /></span>
              <span className="dshc-menu-label">本机</span>
              {curKind === 'local' ? (
                <span className="dshc-menu-trailing dshc-menu-trailing--accent"><IconCheck size={14} /></span>
              ) : null}
            </button>
            {hasMultipleClouds ? (
              <button
                type="button"
                className={`dshc-menu-row${activeSubmenu === 'clouds' ? ' submenu-active' : ''}`}
                role="menuitem"
                data-dshc-pick="primary-cloud"
                {...submenuProps('clouds')}
              >
                <span className="dshc-menu-icon"><IconCloud size={16} /></span>
                <span className="dshc-menu-label">云端</span>
                <span className="dshc-menu-trailing"><IconChevronRight size={12} /></span>
              </button>
            ) : (
              <button
                type="button"
                className="dshc-menu-row"
                role="menuitemradio"
                aria-checked={curKind === 'primary-cloud'}
                data-dshc-pick="primary-cloud"
                disabled={isExhausted}
                onPointerMove={(event) => openSubmenu(event, null)}
                onClick={() => void handlePickTarget('primary-cloud')}
              >
                <span className="dshc-menu-icon"><IconCloud size={16} /></span>
                <span className="dshc-menu-label">{signedIn ? '云端' : '登录 Wisle 云端'}</span>
                {isExhausted ? (
                  <span className="dshc-menu-trailing">点数不足</span>
                ) : curKind === 'primary-cloud' ? (
                  <span className="dshc-menu-trailing dshc-menu-trailing--accent"><IconCheck size={14} /></span>
                ) : null}
              </button>
            )}
          </>
        ) : (
          <>
            {curKind !== 'local' ? (
              <button
                type="button"
                className="dshc-menu-row"
                role="menuitem"
                data-dshc-pick="local"
                onPointerMove={(event) => openSubmenu(event, null)}
                onClick={() => void handlePickTarget('local')}
              >
                <span className="dshc-menu-icon"><IconLocal size={16} /></span>
                <span className="dshc-menu-label">移回本机</span>
              </button>
            ) : null}
            {curKind === 'local' ? (
              hasMultipleClouds ? (
                <button
                  type="button"
                  className={`dshc-menu-row${activeSubmenu === 'clouds' ? ' submenu-active' : ''}`}
                  role="menuitem"
                  data-dshc-pick="primary-cloud"
                  {...submenuProps('clouds')}
                >
                  <span className="dshc-menu-icon"><IconCloud size={16} /></span>
                  <span className="dshc-menu-label">移到云端</span>
                  <span className="dshc-menu-trailing"><IconChevronRight size={12} /></span>
                </button>
              ) : (
                <button
                  type="button"
                  className="dshc-menu-row"
                  role="menuitem"
                  data-dshc-pick="primary-cloud"
                  disabled={Boolean(transferBlock)}
                  onPointerMove={(event) => openSubmenu(event, null)}
                  onClick={() => void handlePickTarget('primary-cloud')}
                >
                  <span className="dshc-menu-icon"><IconCloud size={16} /></span>
                  <span className="dshc-menu-label">{signedIn ? '移到云端' : '登录 Wisle 云端'}</span>
                  {transferBlock && <span className="dshc-menu-trailing">{transferBlock}</span>}
                </button>
              )
            ) : hasMultipleClouds ? (
              <button
                type="button"
                className={`dshc-menu-row${activeSubmenu === 'clouds' ? ' submenu-active' : ''}`}
                role="menuitem"
                {...submenuProps('clouds')}
              >
                <span className="dshc-menu-icon"><IconCloud size={16} /></span>
                <span className="dshc-menu-label">移到云端</span>
                <span className="dshc-menu-trailing"><IconChevronRight size={12} /></span>
              </button>
            ) : null}
          </>
        )}

        {peerDevices.length > 0 ? (
          <button
            type="button"
            className={`dshc-menu-row${activeSubmenu === 'devices' ? ' submenu-active' : ''}`}
            role="menuitem"
            {...submenuProps('devices')}
          >
            <span className="dshc-menu-icon"><IconPeer size={16} /></span>
            <span className="dshc-menu-label">{isHero ? '其他设备' : '移到其他设备'}</span>
            <span className="dshc-menu-trailing"><IconChevronRight size={12} /></span>
          </button>
        ) : null}
      </div>

      {activeSubmenu ? (
        <div
          ref={subRef}
          className="dshc-popover dshc-popover--submenu"
          role="menu"
          aria-label="选择目标设备或云端"
          data-dshc-popover="submenu"
          tabIndex={-1}
          style={layout.secondary}
          onMouseEnter={clearSubmenuTimer}
          onMouseLeave={stacked ? undefined : scheduleSubmenuClose}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key !== 'ArrowLeft') return moveFocus(event);
            event.preventDefault();
            event.stopPropagation();
            backToPrimary();
          }}
        >
          {stacked && (
            <button type="button" role="menuitem" className="dshc-menu-row dshc-menu-back" onClick={backToPrimary}>
              <span className="dshc-menu-icon"><IconChevronRight size={12} /></span>
              返回运行环境
            </button>
          )}
          <TargetDestinations store={store} isHero={isHero} transferBlock={transferBlock} onPick={(...args) => void handlePickTarget(...args)} />
        </div>
      ) : null}
    </>
  );
}
