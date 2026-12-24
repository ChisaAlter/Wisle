/**
 * Stylesheet installer for `dsh-cloud` using Wisle `--dsw-*` semantic design tokens.
 */

const STYLE_ID = 'dsh-cloud';

const CSS = `
.dshc-launcherLayer { position: relative; flex: none; display: flex; align-items: center; width: auto; min-width: 0; }
.dshc-launcherLayer[data-inset='true'] { padding-inline: 0; box-sizing: border-box; }
.dshc-launcherTrigger {
  display: inline-flex; align-items: center; justify-content: center; gap: 0; box-sizing: border-box;
  width: 28px; height: 28px; padding: 0;
  border: 0; border-radius: var(--dsh-ctrl-radius, var(--dsw-radius-sm));
  background: transparent; color: var(--dsw-alias-label-primary); font: inherit;
  font-size: 14px; line-height: 22px; cursor: pointer; overflow: visible; text-align: left; user-select: none;
  -webkit-app-region: no-drag;
  transition:
    background-color var(--ds-duration-micro, 140ms) var(--ds-ease-spring-smooth, ease),
    color var(--ds-duration-micro, 140ms) var(--ds-ease-spring-smooth, ease);
}
.dshc-launcherTrigger[data-signed-out='true'] { width: 28px; height: 28px; padding: 0; color: var(--dsw-alias-label-secondary); }
@media (hover: hover) {
  .dshc-launcherTrigger:hover {
    background: var(--dsh-sidebar-dock-btn-hover-bg, var(--dsw-alias-interactive-bg-hover));
    color: var(--dsw-alias-label-primary);
  }
}
.dshc-launcherTrigger[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
}
.dshc-launcherTrigger:active {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
  transition-duration: var(--ds-duration-instant, 80ms);
  transition-timing-function: var(--ds-ease-micro-press, ease);
}
.dshc-launcherTrigger:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
@media (prefers-reduced-motion: reduce) {
  .dshc-launcherTrigger { transition: none; }
}
.dshc-launcherRail { width: 36px; }
.dshc-launcherRail .dshc-launcherTrigger,
.dshc-launcherRail .dshc-launcherTrigger[data-signed-out='true'] {
  width: 36px; height: 36px; justify-content: center; padding: 0; gap: 0;
}
.dshc-avatarWrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex: none;
}
.dshc-avatarBadge {
  position: absolute;
  right: -1px;
  bottom: -1px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  corner-shape: round;
  pointer-events: none;
  box-shadow: 0 0 0 1.5px var(--dsh-sidebar-bg, var(--dsw-specific-sidebar-fill));
}
.dshc-avatarBadgeError {
  background: var(--dsw-alias-state-error-primary);
}
.dshc-avatarBadgeWarn {
  background: var(--dsw-alias-state-warn-primary);
}
@keyframes dshc-badge-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.85); }
}
.dshc-avatarBadgePulse {
  animation: dshc-badge-pulse 1.6s ease-in-out infinite;
}
@media (prefers-reduced-motion: reduce) {
  .dshc-avatarBadgePulse { animation: none; }
}
.dshc-avatar {
  flex: none; width: 22px; height: 22px; border-radius: var(--dsh-ctrl-radius, var(--dsw-radius-sm)); overflow: hidden;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 11px; font-weight: 600;
  background: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary-foreground);
}
.dshc-avatarSignedOut {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; border-radius: var(--dsh-ctrl-radius, var(--dsw-radius-sm));
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}
.dshc-avatarDeepSeek {
  background: var(--dsw-alias-bg-skeleton); color: var(--dsw-alias-label-secondary);
}
.dshc-avatarImg { width: 100%; height: 100%; object-fit: cover; display: block; }
.dshc-launcherLabel { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshc-noticeCard {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  max-width: 100%;
  padding: 10px 12px 10px 14px;
  margin-bottom: 4px;
  box-sizing: border-box;
  border-radius: var(--dsh-popover-radius, var(--dsw-radius-md));
  border: 0;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l2);
  --dsw-elevation-stroke: 0 0 0 0.5px var(--dsw-elevation-stroke-color);
  background: var(--dsw-specific-menu);
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter);
  box-shadow: var(--dsw-elevation-stroke), var(--dsh-popover-shadow);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
  text-align: left;
  -webkit-app-region: no-drag;
}
.dshc-noticeCard::before {
  content: '';
  position: absolute;
  left: 4px;
  top: 10px;
  bottom: 10px;
  width: 2.5px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-state-error-primary);
}
.dshc-noticeCard[data-cloud-notice-tone='warn']::before {
  background: var(--dsw-alias-state-warn-primary);
}
.dshc-noticeHead {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.dshc-noticeTitle {
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  min-width: 0;
  overflow-wrap: anywhere;
}
.dshc-noticeDismiss {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  margin: -2px -4px 0 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.dshc-noticeDismiss:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dshc-noticeDismiss:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -1px;
}
.dshc-noticeReason {
  font-size: 12px;
  line-height: 17px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.dshc-noticeActions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 2px;
}
.dshc-noticeBtn {
  min-height: 24px;
}
[data-dsh-sidebar-dock='true'] .dshc-noticeCard { margin-bottom: 0; }
:root[data-dsh-minimal] .dshc-noticeCard {
  outline: 1px solid var(--dsw-alias-border-l2);
  outline-offset: -1px;
}

.dshc-page {
  display: flex; flex-direction: column; gap: 16px; max-width: 640px; padding: 4px 0 16px;
  color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px;
}
.dshc-pageHeader { display: flex; flex-direction: column; gap: 4px; }
.dshc-pageTitle { margin: 0; font-size: 16px; line-height: 24px; font-weight: 600; }
.dshc-pageSub { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }

.dshc-card {
  display: flex; flex-direction: column; gap: 16px; padding: 16px 20px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-md);
  background: var(--dsh-panel-card-bg, var(--dsw-alias-settings-card-fill));
}
.dshc-cardWarn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, var(--dsw-alias-settings-card-stroke));
}
.dshc-cardHead { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.dshc-cardIdentity { display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1 1 240px; }
.dshc-cardAvatar {
  flex: none; width: 36px; height: 36px; border-radius: 50%; corner-shape: round; overflow: hidden;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 14px; font-weight: 600;
  background: var(--dsw-alias-bg-skeleton); color: var(--dsw-alias-label-secondary);
}
.dshc-cardAvatarBrand {
  background: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary-foreground);
}
.dshc-cardIdentityCopy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dshc-cardTitle { font-size: 14px; line-height: 22px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
.dshc-cardSub { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dshc-divider { border-top: 0.5px solid var(--dsw-alias-border-l2); }

.dshc-form { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.dshc-field { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dshc-fieldLabel { font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
.dshc-sectionTopGap { margin-top: 4px; }
.dshc-checkLabel {
  display: inline-flex; align-items: center; gap: 8px;
  font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); cursor: pointer;
}
.dshc-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.dshc-rowBetween { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; min-height: 32px; }
.dshc-col { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dshc-grow { flex: 1; min-width: 0; }
.dshc-fullInput { width: 100%; box-sizing: border-box; }
.dshc-serverOriginRow { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; flex-wrap: nowrap; }
.dshc-serverOriginRow > .dshc-grow { flex: 1 1 0%; width: auto; min-width: 0; }
.dshc-caption { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.dshc-secondary { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
.dshc-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; }
.dshc-ok { color: var(--dsw-alias-state-success-primary); font-size: 12px; line-height: 18px; }
.dshc-mono { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; }
.dshc-amount { font-size: 16px; line-height: 24px; font-weight: 500; font-variant-numeric: tabular-nums; }
.dshc-list { display: flex; flex-direction: column; gap: 8px; }
.dshc-listItem {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  padding: 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md);
}
.dshc-deviceBanner {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
}
.dshc-deviceBannerError {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
}
.dshc-statusPill {
  display: inline-flex; align-items: center; gap: 8px; font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dshc-link {
  color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px;
  text-decoration: none; padding: 4px 12px; border-radius: var(--dsw-radius-sm);
  border: 0.5px solid var(--dsw-alias-border-l3);
}
.dshc-link:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dshc-advancedBody { display: flex; flex-direction: column; gap: 14px; padding-top: 12px; }

.dshc-extras {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dshc-extrasRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 28px;
}
.dshc-extrasLead {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dshc-extrasControls {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.dshc-extrasTip {
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-label-tertiary);
  cursor: help;
}
.dshc-infoTipTrigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: help;
  vertical-align: middle;
}
.dshc-infoTipTrigger:hover {
  color: var(--dsw-alias-label-secondary);
}
.dshc-infoTipTrigger[aria-expanded='true'] {
  color: var(--dsw-alias-label-primary);
}
.dshc-infoTipTrigger:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dshc-infoTipPopover {
  position: fixed;
  z-index: 1000;
  box-sizing: border-box;
  max-width: min(320px, calc(100vw - 24px));
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsh-popover-shadow, var(--dsw-elevation-stroke, 0 4px 16px rgba(0, 0, 0, 0.16)));
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.dshc-infoTipTitle {
  margin: 0 0 4px;
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.dshc-infoTipBody {
  display: flex;
  flex-direction: column;
  gap: 6px;
  color: var(--dsw-alias-label-secondary);
}
.dshc-infoTipParagraph {
  margin: 0;
}
.dshc-infoTipList {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding-left: 14px;
}
.dshc-infoTipItem {
  margin: 0;
}
.dshc-routingCard {
  margin-top: 4px;
}
.dshc-grantForm {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dshc-grantRow1 {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) 96px;
  gap: 8px;
  align-items: center;
}
.dshc-grantRow2 {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
}
.dshc-tabLocation {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  gap: 4px;
}
.dshc-sessionCloudIcon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 14px;
  height: 14px;
  color: var(--dsw-alias-label-tertiary);
}
.dshc-sessionCloudIcon > svg {
  flex: none;
}
.dshc-sessionCloudIconOffline {
  opacity: 0.55;
}
[aria-selected='true'] .dshc-sessionCloudIcon {
  color: var(--dsw-alias-label-secondary);
}
/* Owner-provided visuals such as a teammate avatar already include their location. */
[data-slot='shell.titlebar.tabs.leading'] > [data-slot-item]:not(:empty) ~ [data-slot-item] > .dshc-tabLocation {
  display: none;
}
[data-dsh-session-tab][aria-selected='true'] .dshc-tabLocation {
  color: var(--dsw-alias-label-primary);
}
.dshc-heroTarget { display: inline-flex; align-items: center; min-width: 0; max-width: 100%; }
.dshc-heroTarget > * { min-width: 0; max-width: 100%; }
.dshc-machineTrigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  min-height: calc(24px + var(--dsh-content-font-delta-secondary, 0px));
  height: calc(24px + var(--dsh-content-font-delta-secondary, 0px));
  max-width: min(300px, 100%);
  padding: 0 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  font: inherit;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  line-height: calc(18px + var(--dsh-content-font-delta-secondary, 0px));
  font-weight: 400;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}
.dshc-machineTrigger > svg { flex: none; }
.dshc-machineTrigger:hover,
.dshc-machineTrigger[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dshc-machineTrigger:active {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
}
.dshc-machineTrigger:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
.dshc-machineTrigger[aria-busy='true'] {
  cursor: progress;
  color: var(--dsw-alias-label-primary);
}
.dshc-machineTrigger[aria-busy='true'] [data-state='ongoing'] {
  color: currentColor;
  flex-shrink: 0;
}
.dshc-machineName {
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-machineDot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex: none;
  background: var(--dsw-alias-label-tertiary);
}
.dshc-machineDotOnline { background: var(--dsw-alias-state-success-primary); }
.dshc-machineDotCloud { background: var(--dsw-alias-state-business-primary); }
.dshc-machineChevron { color: var(--dsw-alias-label-caption); flex: none; }
.dshc-machineMenu[role='menu'] {
  --dsh-menu-row-height: 28px;
  min-width: min(284px, calc(100vw - 24px));
  max-width: min(400px, calc(100vw - 24px));
}
.dshc-machineMenu [role='presentation']:has(> .dshc-sessionEnvHeader) {
  padding: 0;
}
.dshc-sessionEnvHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 4px 8px 6px;
}
.dshc-sessionEnvInfo {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.dshc-sessionEnvTitle {
  font-size: 13px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-sessionEnvSub {
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.dshc-machineMenu .dshc-menuRow > .dshc-menuRowTitle { flex: 0 1 auto; }
.dshc-machineMenu .dshc-menuRow .dshc-menuMeta { flex: none; }
.dshc-locationHint, .dshc-machineMenu .dshc-menuMeta {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 16px;
  white-space: nowrap;
}
.dshc-locationHint {
  white-space: normal;
  overflow-wrap: anywhere;
}
.dshc-menuRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-width: 0;
}
.dshc-menuRowTitle {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-menuRowTrailing {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.dshc-menuMeta {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 16px;
  font-weight: 400;
  white-space: nowrap;
}
.dshc-headerActions { display: inline-flex; align-items: center; gap: 4px; flex: none; }
.dshc-headerMenuTrigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  -webkit-app-region: no-drag;
  transition: background-color 140ms ease, color 140ms ease;
}
.dshc-headerMenuTrigger:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dshc-headerMenuTrigger[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
}
.dshc-headerMenuTrigger:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
.dshc-headerMenuLabel {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@container (max-width: 560px) {
  .dshc-headerMenuLabel {
    display: none;
  }
  .dshc-headerMenuTrigger {
    padding: 0 8px;
  }
}
.dshc-statGrid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.dshc-statBox {
  display: flex; flex-direction: column; gap: 4px; padding: 12px;
  border-radius: var(--dsw-radius-md); border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}
.dshc-serverFooter { display: flex; justify-content: flex-end; padding: 4px 4px 0; }
.dshc-serverLink {
  border: 0; background: transparent; padding: 4px 8px; border-radius: var(--dsw-radius-sm);
  font: inherit; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary);
  cursor: pointer; transition: color 0.15s ease, background 0.15s ease;
}
.dshc-serverLink:hover { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-hover); }
.dshc-modalDesc { margin: 0 0 12px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.dshc-btnPrimary[aria-busy='true']:disabled {
  opacity: 1;
  background: var(--dsw-alias-button-primary-hover);
  color: var(--dsw-alias-label-primary-foreground);
}
.dshc-btnPrimary[aria-busy='true']:disabled [data-state='ongoing'] {
  color: currentColor;
  flex-shrink: 0;
}
.dshc-btnPrimary:disabled:not([aria-busy='true']) {
  opacity: 1;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l3);
}
.dshc-serverModal[role='dialog'] { width: min(440px, 100%); max-height: 100%; }
.dshc-serverModalContent, .dshc-transferContent { overflow-y: auto; min-height: 0; }
.dshc-serverModal [data-dsh-modal-footer],
.dshc-modalFooter { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.dshc-modalFieldRow { padding: 4px 0; }
.dshc-serverModalBody { padding: 0; box-sizing: border-box; }
.dshc-subBox {
  display: flex; flex-direction: column; gap: 10px; padding: 12px;
  border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}
.dshc-progressTrack {
  width: 100%; height: 6px; border-radius: 999px; overflow: hidden;
  background: var(--dsw-alias-bg-skeleton);
}
.dshc-progressFill {
  height: 100%; border-radius: 999px;
  background: var(--dsw-alias-state-business-primary);
  transition: width 0.2s ease;
}
.dshc-infoBanner {
  padding: 8px 12px; border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px;
}
.dshc-transferModal[role='dialog'] { width: min(520px, 100%); max-height: 100%; }
.dshc-transferModeGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.dshc-transferModeCard {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  text-align: left;
  border-radius: var(--dsw-radius-md);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  cursor: pointer;
  transition: border-color 140ms ease, background-color 140ms ease;
}
.dshc-transferModeCard:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dshc-transferModeCard[aria-checked='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 7%, var(--dsw-alias-bg-layer-1));
}
.dshc-transferModeCard:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dshc-transferModeHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
}
.dshc-transferModeTitle {
  font-size: 13px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.dshc-transferModeRadio {
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l3);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-primary-foreground);
}
.dshc-transferModeCard[aria-checked='true'] .dshc-transferModeRadio {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-state-business-primary);
}
.dshc-transferModeDesc {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dshc-pathFieldRow {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
}
.dshc-pathFieldRow > .dshc-grow {
  flex: 1 1 0%;
  width: auto;
  min-width: 0;
}
.dshc-transferAdvanced {
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dshc-transferAdvancedFields {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 8px;
}
.dshc-snippetBox {
  margin: 0; padding: 12px; border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsh-codeblock-bg, var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-1)));
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere;
}
`;

/**
 * Inject the `dsh-cloud` stylesheet once into `document.head` and return a disposer.
 * @returns {() => void}
 */
export function installCloudStyles() {
  if (typeof document === 'undefined' || !document.head) return () => {};
  const existing = document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`);
  if (existing) return () => {};
  const style = document.createElement('style');
  style.dataset.plugin = 'dsh-cloud';
  style.dataset.pluginCss = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
  return () => style.remove();
}
