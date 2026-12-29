export const INFO_TIP_CSS = `
/* ---- Progressive-disclosure InfoTip (ⓘ) ---- */
.dsh-acp-infotip-trigger {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  corner-shape: round;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  vertical-align: middle;
  transition: background-color 140ms ease, color 140ms ease;
}
.dsh-acp-infotip-trigger[aria-expanded="true"] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}
@media (hover: hover) {
  .dsh-acp-infotip-trigger:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}
.dsh-acp-infotip-trigger:disabled {
  opacity: 0.45;
  cursor: default;
}
.dsh-acp-infotip-popover {
  position: fixed;
  z-index: 1100;
  -webkit-app-region: no-drag;
  box-sizing: border-box;
  width: max-content;
  max-width: min(320px, calc(100vw - 24px));
  max-height: min(360px, calc(100vh - 24px));
  overflow: auto;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 10px);
  border: 0;
  background: var(--dsh-panel-elevated-bg, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-panel);
  font-size: 12.5px;
  line-height: 18px;
  font-weight: 400;
  text-align: left;
  overflow-wrap: break-word;
  pointer-events: auto;
}
.dsh-acp-infotip-title {
  margin: 0 0 6px;
  font-size: 13px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.dsh-acp-infotip-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-acp-infotip-p {
  margin: 0;
  white-space: pre-line;
}
.dsh-acp-infotip-list {
  margin: 0;
  padding-inline-start: 16px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh-acp-infotip-list-item {
  margin: 0;
  padding: 0;
}
@media (max-width: 600px) {
  .dsh-acp-infotip-popover {
    max-width: calc(100vw - 24px);
    max-height: min(60vh, calc(100vh - 32px));
    padding: 12px 14px;
    font-size: 13px;
    line-height: 19px;
  }
}
`;
