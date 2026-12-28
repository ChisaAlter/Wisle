import React, { useLayoutEffect, useRef } from 'react';
import {
  IconClose,
  IconFork,
  IconShield,
} from '../icons.jsx';
import { useCloudV2State } from '../store.js';

function CloudDialog({ kind, onDismiss, children }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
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
 * - `external-confirm` (S6): T2 external-cloud secret-redaction confirmation modal wired to `trust_consent` nonce.
 * - `force-takeover` (S12): Force-Takeover Fork confirmation dialog wired to `transferRecover('forceTakeoverFork')`.
 * - `legacy-recover` (S12): Early cloud backup recovery dialog.
 */
export function CloudV2ModalHost({ store, controller, onOpenSettings }) {
  const modal = useCloudV2State(store, (s) => s.activeModal);

  if (!modal) return null;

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
                <p className="dshc-modal-desc">请先在「账号、云端与设备」中添加目标云端服务，再发起切换。</p>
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

  // S12: Legacy Backup Recovery Dialog
  if (modal.kind === 'legacy-recover') {
    return (
      <CloudDialog kind="legacy-recover" onDismiss={closeOrReject}>
        <div className="dshc-modal-body">
          <div className="dshc-modal-head">
            <div>
              <h3 id="dshc-legacy-recover-title" className="dshc-modal-title">
                <span className="dshc-shield">
                  <IconShield size={16} />
                </span>
                <span>发现早期云端备份</span>
              </h3>
              <p className="dshc-modal-desc">
                检测到升级前已迁至云端的队友记录，当前云端暂不可达，本机已为你保留完整的只读备份。
              </p>
            </div>
            <button type="button" className="dshc-icon-btn" aria-label="关闭" onClick={closeOrReject}>
              <IconClose size={12} />
            </button>
          </div>
          <div className="dshc-audit-box">
            <div className="dshc-audit-row">
              <span className="dshc-audit-label">本地备份状态</span>
              <span className="dshc-audit-val">完整可用</span>
            </div>
            <div className="dshc-audit-row">
              <span className="dshc-audit-label">恢复方式</span>
              <span className="dshc-audit-val">在本机创建新分支副本继续对话</span>
            </div>
          </div>
        </div>
        <div className="dshc-modal-actions">
          <button type="button" className="dshc-btn-md neutral" onClick={closeOrReject}>保持只读</button>
          <button
            type="button"
            className="dshc-btn-md primary"
            data-dshc-action="restore-legacy-backup"
            onClick={() => void controller.recoverTransfer({
              opId: modal.opId || 'legacy-recovery',
              action: 'forceTakeoverFork',
              entityId: modal.entityId,
              displayName: modal.displayName,
            })}
          >
            恢复为本地分支
          </button>
        </div>
      </CloudDialog>
    );
  }

  return null;
}
