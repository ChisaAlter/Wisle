/**
 * Handoff and bundle migration modal dialogs plus bridge helpers
 * shared by `hybrid-session-controller.js`.
 */

import * as React from 'react';
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';

const { decodeCloudId } = muxPkg;
const h = React.createElement;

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

/** @param {Record<string, any>} props */
export function HandoffModal({
  modalMode,
  repoPath,
  setRepoPath,
  snapshotId,
  setSnapshotId,
  buildCmd,
  setBuildCmd,
  busy,
  onClose,
  onConfirm,
  t,
}) {
  return h(
    Modal,
    {
      open: modalMode !== null,
      onClose: () => { if (!busy) onClose(); },
      title: modalMode === 'toLocal' ? t('handoff.modalLocalTitle') : t('handoff.modalCloudTitle'),
      closeLabel: t('common.close'),
      footer: h(
        React.Fragment,
        null,
        h(
          Button,
          { variant: 'ghost', size: 'sm', disabled: busy, onClick: onClose },
          t('handoff.cancel'),
        ),
        h(
          Button,
          {
            variant: 'primary',
            size: 'sm',
            disabled: busy || !repoPath.trim(),
            loading: busy,
            onClick: () => onConfirm(),
          },
          t('handoff.confirm'),
        ),
      ),
    },
    h(
      'div',
      { className: 'dshc-form' },
      h(
        'div',
        { className: 'dshc-field' },
        h('div', { className: 'dshc-fieldLabel' }, t('handoff.targetRepo')),
        h(Input, {
          variant: 'form',
          value: repoPath,
          onChange: (e) => setRepoPath(e?.target ? e.target.value : String(e || '')),
          placeholder: t('handoff.targetRepoPlaceholder'),
          'aria-label': t('handoff.targetRepo'),
        }),
      ),
      modalMode === 'toLocal'
        ? h(
          'div',
          { className: 'dshc-field' },
          h('div', { className: 'dshc-fieldLabel' }, t('handoff.snapshotId')),
          h(Input, {
            variant: 'form',
            value: snapshotId,
            onChange: (e) => setSnapshotId(e?.target ? e.target.value : String(e || '')),
            placeholder: t('handoff.snapshotPlaceholder'),
            'aria-label': t('handoff.snapshotId'),
          }),
        )
        : null,
      modalMode === 'toLocal'
        ? h(
          'div',
          { className: 'dshc-field' },
          h('div', { className: 'dshc-fieldLabel' }, t('handoff.buildCommand')),
          h(Input, {
            variant: 'form',
            value: buildCmd,
            onChange: (e) => setBuildCmd(e?.target ? e.target.value : String(e || '')),
            placeholder: t('handoff.buildCommandPlaceholder'),
            'aria-label': t('handoff.buildCommand'),
          }),
        )
        : null,
    ),
  );
}

/** @param {Record<string, any>} props */
export function BundleMigrationModal({
  open,
  busy,
  isCloudSession,
  activeSpaceId,
  cloudSessionInput,
  setCloudSessionInput,
  bundleIdInput,
  setBundleIdInput,
  workspaceInput,
  setWorkspaceInput,
  onClose,
  onExport,
  onImport,
  t,
}) {
  return h(
    Modal,
    {
      open,
      onClose: () => { if (!busy) onClose(); },
      title: t('bundle.modalTitle'),
      closeLabel: t('common.close'),
      footer: h(
        React.Fragment,
        null,
        h(
          Button,
          { variant: 'ghost', size: 'sm', disabled: busy, onClick: onClose },
          t('handoff.cancel'),
        ),
        !isCloudSession
          ? h(
            Button,
            {
              variant: 'primary',
              size: 'sm',
              'data-cloud-bundle-submit': 'export',
              disabled: busy || !activeSpaceId,
              loading: busy,
              onClick: () => onExport(),
            },
            t('bundle.confirmExport'),
          )
          : null,
        h(
          Button,
          {
            variant: isCloudSession ? 'primary' : 'ghost',
            size: 'sm',
            'data-cloud-bundle-submit': 'import',
            disabled: busy || !activeSpaceId || (!isCloudSession && !cloudSessionInput.trim() && !bundleIdInput.trim()),
            loading: busy,
            onClick: () => onImport(),
          },
          t('bundle.confirmImport'),
        ),
      ),
    },
    h(
      'div',
      { className: 'dshc-form', 'data-cloud-bundle-panel': 'true' },
      h('div', { className: 'dshc-caption' }, isCloudSession ? t('bundle.modalImportDesc') : t('bundle.modalExportDesc')),
      h(
        'div',
        { className: 'dshc-field' },
        h('div', { className: 'dshc-fieldLabel' }, t('bundle.cloudSessionId')),
        h(Input, {
          variant: 'form',
          value: cloudSessionInput,
          onChange: (e) => setCloudSessionInput(e?.target ? e.target.value : String(e || '')),
          placeholder: t('bundle.cloudSessionPlaceholder'),
          'aria-label': t('bundle.cloudSessionId'),
        }),
      ),
      h(
        'div',
        { className: 'dshc-field' },
        h('div', { className: 'dshc-fieldLabel' }, t('bundle.bundleId')),
        h(Input, {
          variant: 'form',
          value: bundleIdInput,
          onChange: (e) => setBundleIdInput(e?.target ? e.target.value : String(e || '')),
          placeholder: t('bundle.bundleIdPlaceholder'),
          'aria-label': t('bundle.bundleId'),
        }),
      ),
      h(
        'div',
        { className: 'dshc-field' },
        h('div', { className: 'dshc-fieldLabel' }, t('bundle.targetWorkspace')),
        h(Input, {
          variant: 'form',
          value: workspaceInput,
          onChange: (e) => setWorkspaceInput(e?.target ? e.target.value : String(e || '')),
          placeholder: t('bundle.targetWorkspacePlaceholder'),
          'aria-label': t('bundle.targetWorkspace'),
        }),
      ),
    ),
  );
}
