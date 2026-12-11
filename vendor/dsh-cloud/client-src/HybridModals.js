/**
 * Unified SessionTransferModal dialog plus bundle bridge helpers
 * shared by `hybrid-session-controller.js`.
 */

import * as React from 'react';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { CheckIcon } from './HybridIcons.js';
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
      if (res && typeof res === 'object') return res;
    }
    const bridgeFn = globalThis?.window?.shell?.cloud?.[method];
    if (typeof bridgeFn === 'function') {
      const raw = await bridgeFn(payload);
      return raw && typeof raw === 'object' ? raw : { ok: true };
    }
    return { ok: false, error: `${method} unavailable` };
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
      ...(targetWorkspace ? { targetWorkspacePath: targetWorkspace } : {}),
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

function TransferField({ label, value, onChange, placeholder }) {
  return h(
    'div',
    { className: 'dshc-field' },
    h('div', { className: 'dshc-fieldLabel' }, label),
    h(Input, {
      variant: 'form',
      value,
      onChange: (e) => onChange(readInputValue(e)),
      placeholder,
      'aria-label': label,
    }),
  );
}

function TransferAdvancedFields({
  mode,
  isToLocal,
  snapshotId,
  setSnapshotId,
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
        label: t('handoff.snapshotId'),
        value: snapshotId,
        onChange: setSnapshotId,
        placeholder: t('handoff.snapshotPlaceholder'),
      }),
      h(TransferField, {
        label: t('handoff.buildCommand'),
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
        label: t('bundle.cloudSessionId'),
        value: cloudSessionInput,
        onChange: setCloudSessionInput,
        placeholder: t('bundle.cloudSessionPlaceholder'),
      }),
      h(TransferField, {
        label: t('bundle.bundleId'),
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

/** @param {Record<string, any>} props */
export function SessionTransferModal({
  open,
  direction,
  mode,
  setMode,
  activeSpaceId,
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
  const missingLivePath = mode === 'live' && !repoPath.trim();
  const missingImportTarget = mode === 'copy' && isToLocal && !isCloudSession && !cloudSessionInput.trim() && !bundleIdInput.trim();
  const submitDisabled = busy || missingSpace || missingLivePath || missingImportTarget;

  return h(
    Modal,
    {
      open,
      className: 'dshc-transferModal',
      onClose: () => { if (!busy) onClose(); },
      title: isToLocal ? t('transfer.titleToLocal') : t('transfer.titleToCloud'),
      closeLabel: t('common.close'),
      footer: h(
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
            onClick: () => onConfirm(),
          },
          t('transfer.confirm'),
        ),
      ),
    },
    h(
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
      h(
        'div',
        { className: 'dshc-field' },
        h('div', { className: 'dshc-fieldLabel' }, t('transfer.repoFolderLabel')),
        h(
          'div',
          { className: 'dshc-pathFieldRow' },
          h(Input, {
            variant: 'form',
            className: 'dshc-grow',
            value: repoPath,
            onChange: (e) => setRepoPath(readInputValue(e)),
            placeholder: t('transfer.repoFolderPlaceholder'),
            'aria-label': t('transfer.repoFolderLabel'),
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
      h(
        SafeDisclosureRow,
        {
          title: t('transfer.advancedOptions'),
          open: advancedOpen,
          onToggle: () => setAdvancedOpen(!advancedOpen),
        },
        h(TransferAdvancedFields, {
          mode,
          isToLocal,
          snapshotId,
          setSnapshotId,
          buildCmd,
          setBuildCmd,
          cloudSessionInput,
          setCloudSessionInput,
          bundleIdInput,
          setBundleIdInput,
          t,
        }),
      ),
    ),
  );
}
