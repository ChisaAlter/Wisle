/**
 * Unified SessionTransferModal dialog plus bundle bridge helpers
 * shared by `hybrid-session-controller.js`.
 */

import * as React from 'react';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { CheckIcon } from './HybridIcons.js';
import { getActiveCloudLocale, translateCloud } from './locales.js';
import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';

const { decodeCloudId } = muxPkg;
const h = React.createElement;
const isComponentType = (comp) => typeof comp === 'function' || (typeof comp === 'object' && comp !== null && '$$typeof' in comp);

/**
 * Invoke `exportSessionToCloud` / `importSessionFromCloud` via `cloudStore` or direct desktop bridge.
 * @param {any} cloudStore
 * @param {'exportSessionToCloud' | 'importSessionFromCloud'} method
 * @param {Record<string, any>} payload
 */
export async function invokeBundleBridge(cloudStore, method, payload) {
  try {
    if (typeof cloudStore?.[method] === 'function') {
      const res = await cloudStore[method](payload);
      return res && typeof res === 'object' ? res : { ok: false };
    }
    const bridgeFn = globalThis?.window?.shell?.cloud?.[method];
    if (typeof bridgeFn === 'function') {
      const raw = await bridgeFn(payload);
      return raw && typeof raw === 'object' ? raw : { ok: false };
    }
    return { ok: false, error: translateCloud(getActiveCloudLocale(), 'error.operationUnavailable') };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function buildImportPayload({ decoded, activeSpaceId, cloudSessionInput, bundleIdInput, workspaceInput, cwd }) {
  const trimmedSession = cloudSessionInput.trim();
  const explicitDecoded = trimmedSession ? decodeCloudId(trimmedSession) : null;
  const targetSpaceId = explicitDecoded?.spaceId || decoded?.spaceId || activeSpaceId;
  const targetCloudId = explicitDecoded?.rawId || trimmedSession || (decoded ? decoded.rawId : '');
  const trimmedBundleId = bundleIdInput.trim();
  if (!targetSpaceId || (!targetCloudId && !trimmedBundleId)) return null;
  const targetWorkspace = workspaceInput.trim() || (typeof cwd === 'string' ? cwd : '');
  return {
    targetCloudId,
    trimmedBundleId,
    payload: {
      spaceId: targetSpaceId,
      ...(targetCloudId ? { sessionId: targetCloudId, cloudSessionId: targetCloudId } : {}),
      ...(trimmedBundleId ? { bundleId: trimmedBundleId } : {}),
      ...(targetWorkspace ? { targetCwd: targetWorkspace, targetWorkspacePath: targetWorkspace } : {}),
    },
  };
}

function readInputValue(e) {
  return e?.target ? e.target.value : String(e || '');
}

function SafeDisclosureRow({ title, open, onToggle, children }) {
  const DisclosureRow = Primitives.DisclosureRow;
  if (isComponentType(DisclosureRow)) {
    return h(
      'div',
      { className: 'dshc-transferAdvanced', 'data-transfer-advanced': open ? 'open' : 'closed' },
      h(
        DisclosureRow,
        {
          icon: null,
          title,
          open,
          expandable: true,
          expandOnRowClick: true,
          onToggle,
        },
        children,
      ),
    );
  }
  return h(
    'div',
    { className: 'dshc-transferAdvanced', 'data-transfer-advanced': open ? 'open' : 'closed' },
    h(
      Button,
      {
        type: 'button',
        variant: 'ghost',
        size: 'sm',
        'aria-expanded': open,
        onClick: onToggle,
      },
      title,
    ),
    open ? children : null,
  );
}

function TransferModeCard({ value, selected, title, desc, busy, onSelect }) {
  return h(
    'button',
    {
      type: 'button',
      role: 'radio',
      'aria-checked': selected,
      'data-transfer-mode': value,
      className: 'dshc-transferModeCard',
      disabled: busy,
      onClick: () => onSelect(value),
    },
    h(
      'span',
      { className: 'dshc-transferModeHead' },
      h('span', { className: 'dshc-transferModeTitle' }, title),
      h('span', { className: 'dshc-transferModeRadio', 'aria-hidden': 'true' }, selected ? h(CheckIcon) : null),
    ),
    h('p', { className: 'dshc-transferModeDesc' }, desc),
  );
}

/** @param {{ label: string, value: string, onChange: (value: string) => void, placeholder: string, disabled: boolean }} props */
function TransferField({ label, value, onChange, placeholder, disabled }) {
  return h(
    'div',
    { className: 'dshc-field' },
    h('div', { className: 'dshc-fieldLabel' }, label),
    h(Input, {
      variant: 'form',
      value,
      disabled,
      onChange: (e) => onChange(readInputValue(e)),
      placeholder,
      'aria-label': label,
    }),
  );
}

/** @param {{
 *   mode: 'live' | 'copy', isToLocal: boolean, needsSourceId: boolean, busy: boolean,
 *   buildCmd: string, setBuildCmd: Function, cloudSessionInput: string, setCloudSessionInput: Function,
 *   bundleIdInput: string, setBundleIdInput: Function, t: (key: string) => string,
 * }} props */
function TransferAdvancedFields({
  mode,
  isToLocal,
  needsSourceId,
  busy,
  buildCmd,
  setBuildCmd,
  cloudSessionInput,
  setCloudSessionInput,
  bundleIdInput,
  setBundleIdInput,
  t,
}) {
  if (mode === 'live' && isToLocal) {
    return h(
      'div',
      { className: 'dshc-transferAdvancedFields', 'data-transfer-advanced-fields': 'true' },
      h(TransferField, {
        label: t('handoff.buildCommand'),
        disabled: busy,
        value: buildCmd,
        onChange: setBuildCmd,
        placeholder: t('handoff.buildCommandPlaceholder'),
      }),
    );
  }
  if (mode === 'live') {
    return h(
      'div',
      { className: 'dshc-transferAdvancedFields', 'data-transfer-advanced-fields': 'true' },
      h('div', { className: 'dshc-caption' }, t('transfer.advancedLiveToCloudHint')),
    );
  }
  if (isToLocal) {
    return h(
      'div',
      { className: 'dshc-transferAdvancedFields', 'data-transfer-advanced-fields': 'true' },
      h(TransferField, {
        label: t(needsSourceId ? 'bundle.sessionId' : 'bundle.cloudSessionId'),
        disabled: busy,
        value: cloudSessionInput,
        onChange: setCloudSessionInput,
        placeholder: t(needsSourceId ? 'bundle.pasteSession' : 'bundle.cloudSessionPlaceholder'),
      }),
      h(TransferField, {
        label: t(needsSourceId ? 'bundle.copyId' : 'bundle.bundleId'),
        disabled: busy,
        value: bundleIdInput,
        onChange: setBundleIdInput,
        placeholder: t('bundle.bundleIdPlaceholder'),
      }),
    );
  }
  return h(
    'div',
    { className: 'dshc-transferAdvancedFields', 'data-transfer-advanced-fields': 'true' },
    h('div', { className: 'dshc-caption' }, t('transfer.advancedCopyToCloudHint')),
  );
}

/** @param {{ receipt: { text: string, id?: string, label?: string } }} props */
function TransferReceipt({ receipt }) {
  return h('div', { className: 'dshc-form', 'data-transfer-receipt': 'true', role: 'status' },
    h('p', null, receipt.text),
    receipt.id ? h('label', { className: 'dshc-field' },
      h('span', { className: 'dshc-fieldLabel' }, receipt.label),
      h(Input, {
        variant: 'form', value: receipt.id, readOnly: true, 'aria-label': receipt.label,
        onFocus: (/** @type {{target: HTMLInputElement}} */ e) => e.target.select(),
      }),
    ) : null,
  );
}

/** @param {Record<string, any>} fields */
function hasTransferSource({ mode, isToLocal, repoPath, snapshotId, needsSourceId, cloudSessionInput, bundleIdInput }) {
  if (mode === 'live') return Boolean(repoPath.trim() && (!isToLocal || snapshotId.trim()));
  return !needsSourceId || Boolean(cloudSessionInput.trim() || bundleIdInput.trim());
}

/** @param {'live' | 'copy'} mode @param {boolean} isToLocal */
function resolveTransferSubmitCopy(mode, isToLocal) {
  if (mode === 'copy') {
    return {
      labelKey: isToLocal ? 'bundle.import' : 'bundle.export',
      busyKey: isToLocal ? 'bundle.importing' : 'bundle.exporting',
    };
  }
  return {
    labelKey: isToLocal ? 'handoff.restore' : 'handoff.stage',
    busyKey: isToLocal ? 'handoff.restoring' : 'handoff.staging',
  };
}

/** @param {{ receipt: any, busy: boolean, submitDisabled: boolean, submitLabel: string, submitBusyLabel: string, onClose: () => void, onConfirm: () => void, t: Function }} opts */
function renderTransferModalFooter({ receipt, busy, submitDisabled, submitLabel, submitBusyLabel, onClose, onConfirm, t }) {
  if (receipt) {
    return h(Button, { variant: 'primary', size: 'sm', onClick: onClose }, t('common.close'));
  }
  return h(
    React.Fragment,
    null,
    h(Button, { variant: 'ghost', size: 'sm', disabled: busy, onClick: onClose }, t('handoff.cancel')),
    h(
      Button,
      {
        variant: 'primary',
        size: 'sm',
        className: 'dshc-btnPrimary',
        'data-transfer-submit': 'true',
        disabled: submitDisabled,
        loading: busy,
        feedback: busy ? submitBusyLabel : undefined,
        onClick: () => onConfirm(),
      },
      submitLabel,
    ),
  );
}

/** @param {Record<string, any>} props */
export function SessionTransferModal({
  open,
  direction,
  mode,
  setMode,
  activeSpaceId,
  receipt,
  isCloudSession,
  repoPath,
  setRepoPath,
  onBrowseFolder,
  snapshotId,
  setSnapshotId,
  buildCmd,
  setBuildCmd,
  cloudSessionInput,
  setCloudSessionInput,
  bundleIdInput,
  setBundleIdInput,
  advancedOpen,
  setAdvancedOpen,
  busy,
  onClose,
  onConfirm,
  t,
}) {
  const isToLocal = direction === 'toLocal';
  const liveDesc = isToLocal ? t('transfer.modeLiveToLocalDesc') : t('transfer.modeLiveToCloudDesc');
  const copyDesc = isToLocal ? t('transfer.modeCopyToLocalDesc') : t('transfer.modeCopyToCloudDesc');
  const missingSpace = !activeSpaceId;
  const needsSourceId = mode === 'copy' && isToLocal && !isCloudSession;
  const repoLabel = mode === 'copy' ? t('bundle.targetWorkspace') : t('transfer.repoFolderLabel');
  const { labelKey, busyKey } = resolveTransferSubmitCopy(mode, isToLocal);
  const submitDisabled = busy || missingSpace || !hasTransferSource({
    mode, isToLocal, repoPath, snapshotId, needsSourceId, cloudSessionInput, bundleIdInput,
  });

  return h(
    Modal,
    {
      open,
      className: 'dshc-transferModal',
      contentClassName: 'dshc-transferContent',
      onClose: () => { if (!busy) onClose(); },
      title: isToLocal ? t('transfer.titleToLocal') : t('transfer.titleToCloud'),
      closeLabel: t('common.close'),
      footer: renderTransferModalFooter({
        receipt,
        busy,
        submitDisabled,
        submitLabel: t(labelKey),
        submitBusyLabel: t(busyKey),
        onClose,
        onConfirm,
        t,
      }),
    },
    receipt ? h(TransferReceipt, { receipt }) : h(
      'div',
      { className: 'dshc-form', 'data-session-transfer-modal': 'true' },
      missingSpace
        ? h(
          'div',
          { className: 'dshc-infoBanner dshc-deviceBanner', role: 'alert', 'data-transfer-no-space': 'true' },
          t('transfer.noSpaceWarning'),
        )
        : null,
      h(
        'div',
        { className: 'dshc-transferModeGrid', role: 'radiogroup', 'aria-label': t('transfer.modeLabel') },
        h(TransferModeCard, {
          value: 'live',
          selected: mode === 'live',
          title: t('transfer.modeLiveTitle'),
          desc: liveDesc,
          busy,
          onSelect: setMode,
        }),
        h(TransferModeCard, {
          value: 'copy',
          selected: mode === 'copy',
          title: t('transfer.modeCopyTitle'),
          desc: copyDesc,
          busy,
          onSelect: setMode,
        }),
      ),
      mode === 'live' && isToLocal ? h(TransferField, {
        label: t('handoff.snapshotId'), value: snapshotId, onChange: setSnapshotId, disabled: busy,
        placeholder: t('handoff.snapshotPlaceholder'),
      }) : null,
      mode === 'copy' && !isToLocal ? null : h(
        'div',
        { className: 'dshc-field' },
        h('div', { className: 'dshc-fieldLabel' }, repoLabel),
        h(
          'div',
          { className: 'dshc-pathFieldRow' },
          h(Input, {
            variant: 'form',
            className: 'dshc-grow',
            value: repoPath,
            disabled: busy,
            onChange: (e) => setRepoPath(readInputValue(e)),
            placeholder: t('transfer.repoFolderPlaceholder'),
            'aria-label': repoLabel,
          }),
          h(
            Button,
            {
              type: 'button',
              variant: 'ghost',
              size: 'sm',
              'data-transfer-browse': 'true',
              disabled: busy,
              onClick: () => onBrowseFolder(),
            },
            t('transfer.browse'),
          ),
        ),
      ),
      isToLocal
        ? h(
          SafeDisclosureRow,
          {
            title: t(needsSourceId ? 'bundle.chooseId' : 'transfer.advancedOptions'),
            open: advancedOpen,
            onToggle: () => setAdvancedOpen(!advancedOpen),
          },
          h(TransferAdvancedFields, {
            mode,
            isToLocal,
            needsSourceId,
            busy,
            buildCmd,
            setBuildCmd,
            cloudSessionInput,
            setCloudSessionInput,
            bundleIdInput,
            setBundleIdInput,
            t,
          }),
        )
        : h(
          'div',
          { className: 'dshc-caption', 'data-transfer-hint': mode },
          t(mode === 'live' ? 'transfer.advancedLiveToCloudHint' : 'transfer.advancedCopyToCloudHint'),
        ),
    ),
  );
}
