import React, { useLayoutEffect, useRef, useState } from 'react';
import {
  IconClose,
  IconFork,
  IconShield,
} from '../icons.jsx';
import { useCloudV2State } from '../store.js';

function formatPortableProviders(providers) {
  if (!Array.isArray(providers) || providers.length === 0) return '无可迁移模型';
  const shown = providers.slice(0, 4).map((p) => {
    const name = p?.name || p?.id || '模型供应商';
    const count = Number(p?.modelCount || 0);
    return count > 0 ? `${name}（${count} 个模型）` : name;
  });
  return providers.length > 4 ? `${shown.join('、')} 等共 ${providers.length} 项` : shown.join('、');
}

function formatTargetIdentity(target) {
  const segments = [];
  const pushUnique = (raw) => {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) return;
    for (const part of text.split(/\s*·\s*/)) {
      const clean = part.trim();
      if (clean && !segments.includes(clean)) segments.push(clean);
    }
  };
  pushUnique(target?.displayName || '目标环境');
  pushUnique(target?.spaceName);
  pushUnique(target?.accountLabel);
  return segments.join(' · ');
}

function ModelSyncConfirmModal({ modal, store }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const target = modal.target || {};
  const summary = modal.summary || {};
  const portableProviders = Array.isArray(summary.portableProviders) ? summary.portableProviders : [];
  const skippedProviders = Array.isArray(summary.skippedProviders) ? summary.skippedProviders : [];
  const allowRemember = modal.allowRemember !== false;
  const isExternal = target.trustTier === 'T2_EXTERNAL_UNTRUSTED' || target.kind === 'other-cloud';
  const isPeer = target.trustTier === 'T1_OWNER_PEER' || target.kind === 'peer-device';
  const trustLabel = isExternal ? '外部云端' : isPeer ? '本人设备' : '个人空间';
  const identityText = formatTargetIdentity(target);

  const handleCancel = () => {
    if (busy) return;
    if (typeof modal.onCancel === 'function') modal.onCancel();
    else store.closeModal();
  };

  const handleSkip = () => {
    if (busy) return;
    if (typeof modal.onSkipOnce === 'function') modal.onSkipOnce();
    else store.closeModal();
  };

  const handleApprove = async () => {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const res = typeof modal.onApproveAndRemember === 'function'
        ? await modal.onApproveAndRemember()
        : { ok: true };
      if (res?.ok === false) {
        setError(typeof res.message === 'string' && res.message ? res.message : '未能保存模型同步授权，请重试');
        setBusy(false);
        return;
      }
      if (typeof modal.onApproveAndRemember !== 'function') store.closeModal();
    } catch {
      setError('未能保存模型同步授权，请重试');
      setBusy(false);
    }
  };

  return (
    <CloudDialog kind="model-sync-confirm" onDismiss={handleCancel}>
      <div className="dshc-modal-body">
        <div className="dshc-modal-head">
          <div>
            <h3 id="dshc-model-sync-confirm-title" className="dshc-modal-title">
              <span className={`dshc-shield${isExternal ? ' external' : ''}`}><IconShield size={16} /></span>
              <span>提供本地模型给此环境</span>
              <span className={`dshc-mini-tag${isExternal ? ' external' : ''}`}>{trustLabel}</span>
            </h3>
            <p className="dshc-modal-desc">
              将本机配置的模型与访问凭据提供给 <strong>{target.displayName || '目标环境'}</strong>
              {isExternal && target.origin ? (
                <>（<span className="dshc-mono">{target.origin}</span>）</>
              ) : null}
              。
            </p>
          </div>
          <button type="button" className="dshc-icon-btn" aria-label="关闭" disabled={busy} onClick={handleCancel}>
            <IconClose size={12} />
          </button>
        </div>

        <div className="dshc-audit-box dshc-tabular">
          <div className="dshc-audit-row">
            <span className="dshc-audit-label">目标身份</span>
            <span className="dshc-audit-val">{identityText}</span>
          </div>
          {isExternal && target.origin ? (
            <div className="dshc-audit-row">
              <span className="dshc-audit-label">服务地址</span>
              <span className="dshc-audit-val dshc-mono">{target.origin}</span>
            </div>
          ) : null}
          <div className="dshc-audit-row">
            <span className="dshc-audit-label">同步内容</span>
            <span className="dshc-audit-val">{formatPortableProviders(portableProviders)}</span>
          </div>
          {summary.defaultModelLabel ? (
            <div className="dshc-audit-row">
              <span className="dshc-audit-label">默认模型</span>
              <span className="dshc-audit-val">{summary.defaultModelLabel}</span>
            </div>
          ) : null}
        </div>

        {skippedProviders.length > 0 ? (
          <div className="dshc-modal-note">
            已自动跳过 {skippedProviders.length} 项仅限本机的配置（本地地址或本机登录态）。
          </div>
        ) : null}

        {isExternal ? (
          <div className="dshc-modal-note dshc-modal-note--error">
            外部云端由第三方托管，请确认 <span className="dshc-mono">{target.origin || target.displayName}</span> 可信后再提供模型凭据。
            {allowRemember ? '确定后，以后切换到此目标将自动同步本地模型，可在「设置 → 账号」中随时关闭。' : ''}
          </div>
        ) : (
          <div className="dshc-modal-note">
            {allowRemember
              ? '确定后，以后切换到此目标将自动同步本地模型，可在「设置 → 账号」中随时关闭。'
              : '本次将把本地模型同步到目标环境，不会保存长期授权。'}
          </div>
        )}

        {error ? <div className="dshc-modal-note dshc-modal-note--error" role="alert">{error}</div> : null}
      </div>

      <div className="dshc-modal-actions">
        <button
          type="button"
          className="dshc-btn-md ghost dshc-modal-action-leading"
          data-dshc-action="model-sync-cancel"
          disabled={busy}
          onClick={handleCancel}
        >
          取消
        </button>
        <button
          type="button"
          className="dshc-btn-md neutral"
          data-dshc-action="model-sync-skip"
          disabled={busy}
          onClick={handleSkip}
        >
          暂不提供
        </button>
        <button
          type="button"
          className="dshc-btn-md primary"
          data-dshc-action="model-sync-approve"
          disabled={busy}
          onClick={() => void handleApprove()}
        >
          {busy ? '正在授权…' : allowRemember ? '提供并记住' : '仅本次提供'}
        </button>
      </div>
    </CloudDialog>
  );
}

function CloudDialog({ kind, onDismiss, children }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="dshc-modal-dialog"
      data-dshc-modal={kind}
      aria-labelledby={`dshc-${kind}-title`}
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}
    >
      {children}
    </dialog>
  );
}

/**
 * Restrained Modals (`shell.overlay`):
 * - `model-sync-confirm`: Pre-switch confirmation for providing portable local models to a cloud/peer target.
 * - `external-confirm` (S6): T2 external-cloud secret-redaction confirmation modal wired to `trust_consent` nonce.
 * - `force-takeover` (S12): Force-Takeover Fork confirmation dialog wired to `transferRecover('forceTakeoverFork')`.
 */
export function CloudV2ModalHost({ store, controller, onOpenSettings }) {
  const modal = useCloudV2State(store, (s) => s.activeModal);

  if (!modal) return null;

  if (modal.kind === 'model-sync-confirm') {
    return <ModelSyncConfirmModal key={modal.grantKey || 'model-sync'} modal={modal} store={store} />;
  }

  const closeOrReject = () => {
    if (modal.kind === 'external-confirm' && modal.opId && modal.nonce) {
      void controller.respondTrustConsent({ opId: modal.opId, nonce: modal.nonce, approved: false });
      return;
    }
    store.closeModal();
  };

  // S6: External Cloud Privacy & Secret Redaction Confirmation
  if (modal.kind === 'external-confirm') {
    if (modal.missingCloud || !modal.targetCloud) {
      return (
        <CloudDialog kind="external-missing" onDismiss={closeOrReject}>
          <div className="dshc-modal-body">
            <div className="dshc-modal-head">
              <div>
                <h3 id="dshc-external-missing-title" className="dshc-modal-title">
                  <span className="dshc-shield external"><IconShield size={16} /></span>
                  <span>尚未配置外部云端</span>
                </h3>
                <p className="dshc-modal-desc">请先在「账号」中添加目标云端服务，再发起切换。</p>
              </div>
              <button type="button" className="dshc-icon-btn" aria-label="关闭" onClick={closeOrReject}>
                <IconClose size={12} />
              </button>
            </div>
          </div>
          <div className="dshc-modal-actions">
            <button type="button" className="dshc-btn-md neutral" onClick={closeOrReject}>留在当前环境</button>
            <button
              type="button"
              className="dshc-btn-md primary"
              onClick={() => {
                closeOrReject();
                onOpenSettings?.();
              }}
            >
              前往添加
            </button>
          </div>
        </CloudDialog>
      );
    }

    const audit = modal.audit ?? {};
    const scanned = audit.scanned === true;
    const gitBlocked = audit.gitSecretBlocked === true;
    const canProceed = scanned && !gitBlocked && Boolean(modal.targetCloud.origin);

    return (
      <CloudDialog kind="external-confirm" onDismiss={closeOrReject}>
        <div className="dshc-modal-body">
          <div className="dshc-modal-head">
            <div>
              <h3 id="dshc-external-confirm-title" className="dshc-modal-title">
                <span className="dshc-shield external"><IconShield size={16} /></span>
                <span>切换到外部云端</span>
                <span className="dshc-mini-tag external">{modal.targetCloud.trust || '外部云端'}</span>
              </h3>
              <p className="dshc-modal-desc">
                即将把「{modal.displayName || '当前对话'}」迁移至 <strong>{modal.targetCloud.name}</strong>
                {modal.targetCloud.origin ? (
                  <>（<span className="dshc-mono">{modal.targetCloud.origin}</span>）</>
                ) : null}
                。请核对接收数据的服务地址。
              </p>
            </div>
            <button type="button" className="dshc-icon-btn" aria-label="关闭" onClick={closeOrReject}>
              <IconClose size={12} />
            </button>
          </div>

          {scanned ? (
            <div className="dshc-audit-box dshc-tabular">
              <div className="dshc-audit-row">
                <span className="dshc-audit-label">同步内容</span>
                <span className="dshc-audit-val">
                  {audit.eventCount} 条记录，{audit.fileCount} 个文件，{audit.attachmentCount} 个附件
                </span>
              </div>
              <div className="dshc-audit-row">
                <span className="dshc-audit-label">本机隐私检查</span>
                <span className="dshc-audit-val">
                  {audit.redactionCount > 0 ? `已隐藏 ${audit.redactionCount} 处访问密钥` : '未匹配到需隐藏的内容'}
                </span>
              </div>
            </div>
          ) : (
            <p className="dshc-modal-note dshc-modal-note--error" role="alert">尚未收到隐私检查结果，已暂停传输。</p>
          )}

          {gitBlocked ? (
            <div className="dshc-modal-note dshc-modal-note--error">
              {audit.gitSecretLocation ? (
                <>位置：<span className="dshc-mono">{audit.gitSecretLocation}</span>。</>
              ) : null}
              为保护仓库历史完整，请先手动移除密钥后再切换。
            </div>
          ) : (
            <div className="dshc-modal-note">
              自动隐私检查仅作为安全辅助，请确认目标外部服务可信后再继续。
            </div>
          )}
        </div>
        <div className="dshc-modal-actions">
          <button
            type="button"
            className="dshc-btn-md neutral"
            data-dshc-action="consent-cancel"
            onClick={closeOrReject}
          >
            取消，留在当前环境
          </button>
          <button
            type="button"
            className="dshc-btn-md primary"
            data-dshc-action="consent-approve"
            disabled={!canProceed}
            onClick={() => void controller.respondTrustConsent({
              opId: modal.opId,
              nonce: modal.nonce,
              approved: true,
            })}
          >
            确认并切换
          </button>
        </div>
      </CloudDialog>
    );
  }

  // S12: Force-Takeover Fork Confirmation Dialog
  if (modal.kind === 'force-takeover') {
    return (
      <CloudDialog kind="force-takeover" onDismiss={closeOrReject}>
        <div className="dshc-modal-body">
          <div className="dshc-modal-head">
            <div>
              <h3 id="dshc-force-takeover-title" className="dshc-modal-title">
                <span className="dshc-strip-icon dshc-strip-icon--warn"><IconFork size={16} /></span>
                <span>创建本地分支并继续</span>
              </h3>
              <p className="dshc-modal-desc">
                当云端长时间无法连接时，可基于本机完整备份创建一个独立分支继续工作，避免与云端记录发生冲突。
              </p>
            </div>
            <button type="button" className="dshc-icon-btn" aria-label="关闭" onClick={closeOrReject}>
              <IconClose size={12} />
            </button>
          </div>

          <div className="dshc-audit-box">
            <ul className="dshc-audit-list">
              <li><strong>创建独立分支副本</strong>：保留全部历史记录，不会覆盖云端原有数据。</li>
              <li><strong>原对话保留为只读</strong>：原「{modal.displayName || '对话'}」将保留为只读备份，云端恢复后仍可对照查看。</li>
              <li><strong>自动任务默认暂停</strong>：分支中的定时任务、外部通知与群聊同步将默认暂停，需确认后逐项重新开启。</li>
            </ul>
          </div>
        </div>
        <div className="dshc-modal-actions">
          <button type="button" className="dshc-btn-md neutral" onClick={closeOrReject}>继续等待</button>
          <button
            type="button"
            className="dshc-btn-md warn"
            data-dshc-action="confirm-force-fork"
            onClick={() => void controller.recoverTransfer({
              opId: modal.opId,
              action: 'forceTakeoverFork',
              entityId: modal.entityId,
              displayName: modal.displayName,
            })}
          >
            确认创建分支
          </button>
        </div>
      </CloudDialog>
    );
  }

  return null;
}
