import React from 'react';
import { deriveTargetUxState } from '../../../../../src/shared/env-contract/target-state.js';
import { IconCheck, IconClose, IconWarn } from '../icons.jsx';
import {
  isCreditsExhausted,
  useCloudV2State,
} from '../store.js';
import { resolveTargetAxes } from '../transfer-records.js';
import { resolveSessionTargetView } from '../peer-session.js';

function DiagnosticsDrawer({ open, diagnostics }) {
  const [copied, setCopied] = React.useState(false);
  if (!open || !diagnostics) return null;
  const payload = JSON.stringify(diagnostics, null, 2);
  const copy = () => {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
    if (typeof clipboard?.writeText !== 'function') return;
    void Promise.resolve(clipboard.writeText(payload)).then(() => {
      setCopied(true);
      if (typeof setTimeout === 'function') {
        setTimeout(() => setCopied(false), 1400);
      }
    }).catch(() => {});
  };
  return (
    <div className="dshc-diag-drawer" data-dshc-diagnostics="true">
      <div className="dshc-diag-body">
        <pre className="dshc-diag-pre dshc-mono">{payload}</pre>
        <button
          type="button"
          className="dshc-btn-sm neutral dshc-diag-copy"
          data-dshc-action="copy-diagnostics"
          onClick={copy}
        >
          {copied ? <><IconCheck size={12} /><span>已复制</span></> : '复制'}
        </button>
      </div>
    </div>
  );
}

function DiagnosticsToggle({ open, onToggle, hasDetails }) {
  if (!hasDetails) return null;
  return (
    <button
      type="button"
      className="dshc-btn-sm ghost"
      data-dshc-action="toggle-diagnostics"
      aria-expanded={open ? 'true' : 'false'}
      onClick={onToggle}
    >
      {open ? '收起' : '详情'}
    </button>
  );
}

function PausedSession({ store, target, onReturnLocal }) {
  const [state, setState] = React.useState('idle');
  const [diagOpen, setDiagOpen] = React.useState(false);
  const starting = state === 'starting';
  const resume = async () => {
    if (starting) return;
    const client = store.registry.get(target.targetKey);
    if (!client || client.generationId !== target.generationId) return;
    setState('starting');
    try {
      await store.router.ensure(client);
    } catch {
      setState('failed');
    }
  };
  const diagnostics = {
    code: state === 'failed' ? 'RUNTIME_WAKE_FAILED' : 'RUNTIME_NOT_RUNNING',
    ...(target?.origin || target?.displayName ? { target: target.origin || target.displayName } : {}),
  };
  return (
    <div className="dshc-strip-wrap" data-dshc-strip="runtime-paused">
      <div className="dshc-status-strip" role="status">
        <div className="dshc-strip-main">
          <div className="dshc-strip-text">
            {state === 'failed'
              ? <span className="dshc-strip-title" role="alert">未能启动云端，请检查连接和可用点数</span>
              : <span className="dshc-strip-title">休眠中</span>}
          </div>
        </div>
        <div className="dshc-strip-actions">
          <button type="button" className="dshc-btn-sm primary" data-dshc-action="wake-runtime"
            disabled={starting} onClick={() => void resume()}>
            {starting ? '正在启动…' : '启动云端'}
          </button>
          {onReturnLocal ? (
            <button type="button" className="dshc-btn-sm neutral" data-dshc-action="paused-return-local"
              disabled={starting} onClick={onReturnLocal}>
              移回本机
            </button>
          ) : null}
          <DiagnosticsToggle open={diagOpen} onToggle={() => setDiagOpen((v) => !v)} hasDetails />
        </div>
        <DiagnosticsDrawer open={diagOpen} diagnostics={diagnostics} />
      </div>
    </div>
  );
}

/** Recovery and connection actions in the conversation.input.dock layout. */
export function ComposerStatusStrip({
  store,
  controller,
  sessionId,
  sessionTarget,
  entityKind = 'session',
  entityId = sessionId,
  botAutomationState,
  displayName = '',
  onOpenSettings,
  onNavigateSession,
}) {
  const lifecycleInfo = useCloudV2State(store, (s) => (sessionId ? s.entityLifecycles[entityId] ?? null : null));
  const entityTarget = useCloudV2State(store, (s) => (sessionId ? s.entityTargets[sessionId] ?? null : null));
  const credits = useCloudV2State(store, (s) => s.credits);
  const signedIn = useCloudV2State(store, (s) => s.signedIn);
  const forkedEntityId = useCloudV2State(store, (s) => (sessionId ? s.forkLinks[entityId] ?? null : null));

  const offlineTargets = useCloudV2State(store, (s) => s.offlineTargets);
  const targetStates = useCloudV2State(store, (s) => s.targetStates);
  const connections = useCloudV2State(store, (s) => s.connections);
  const targets = useCloudV2State(store, (s) => s.targets);
  const devices = useCloudV2State(store, (s) => s.devices);
  const [diagOpen, setDiagOpen] = React.useState(false);
  const issueId = entityId ?? 'hero_new';
  const issue = useCloudV2State(store, (s) => s.issues[issueId]);

  const baseTarget = entityTarget || sessionTarget || null;
  const liveTarget = baseTarget?.targetKey
    ? targets.find((t) => t.targetKey === baseTarget.targetKey) ?? null
    : null;
  const target = resolveSessionTargetView(baseTarget, liveTarget, devices);
  const targetKind = target?.kind || 'local';
  const targetConn = target?.connectionId
    ? connections.find((c) => c.connectionId === target.connectionId) ?? null
    : null;
  const axes = targetKind !== 'local'
    ? resolveTargetAxes({ target, connection: targetConn, targetStates, offlineTargets })
    : null;
  const uxState = axes ? deriveTargetUxState(axes) : null;
  const lifecycle = lifecycleInfo?.lifecycle || 'ACTIVE';
  const transfer = lifecycleInfo?.transfer || null;
  const opId = lifecycleInfo?.opId || transfer?.opId || null;

  React.useEffect(() => {
    setDiagOpen(false);
  }, [entityId, issueId, lifecycle, uxState?.kind, issue?.text]);

  if (issue && (!lifecycleInfo || lifecycleInfo.lifecycle === 'ACTIVE')) {
    const issueDiag = issue.meta && Object.keys(issue.meta).length > 0 ? issue.meta : null;
    const hasLeadingActions = Boolean(issue.retry || issueDiag);
    return (
      <div className="dshc-strip-wrap" data-dshc-issue={issueId}>
        <div className="dshc-inline-issue dshc-inline-issue--error">
          <div className="dshc-strip-main">
            <span className="dshc-strip-icon dshc-strip-icon--danger" aria-hidden="true"><IconWarn size={13} /></span>
            <span className="dshc-inline-issue-text" role="alert">{issue.text}</span>
          </div>
          <div className="dshc-strip-actions">
            {issue.retry ? <button className="dshc-btn-sm ghost" type="button" onClick={() => void issue.retry()}>重试</button> : null}
            <DiagnosticsToggle open={diagOpen} onToggle={() => setDiagOpen((v) => !v)} hasDetails={Boolean(issueDiag)} />
            {hasLeadingActions ? <span className="dshc-strip-divider" aria-hidden="true" /> : null}
            <button
              className="dshc-strip-close"
              type="button"
              data-dshc-action="dismiss-issue"
              aria-label="关闭"
              title="关闭"
              onClick={() => { setDiagOpen(false); store.setIssue(issueId); }}
            >
              <IconClose size={12} />
            </button>
          </div>
          <DiagnosticsDrawer open={diagOpen} diagnostics={issueDiag} />
        </div>
      </div>
    );
  }
  if (!sessionId) return null;

  // In-progress transfers already own the environment control.
  if (lifecycle === 'SWITCHING') return null;

  const buildDiag = (fallbackCode) => ({
    code: transfer?.lastErrorCode || targetConn?.disabledReason || fallbackCode,
    ...(opId ? { opId } : {}),
    ...(target?.origin || target?.displayName ? { target: target.origin || target.displayName } : {}),
  });

  if (lifecycle === 'ACTIVE' && targetKind !== 'local' && targetKind !== 'peer-device' && uxState?.kind === 'restoring') {
    return null;
  }

  if (lifecycle === 'ACTIVE' && targetKind !== 'local' && uxState?.kind === 'auth_expired') {
    return (
      <div className="dshc-strip-wrap" data-dshc-strip="auth-expired">
        <div className="dshc-status-strip danger-muted" role="status">
          <div className="dshc-strip-main">
            <span className="dshc-strip-icon dshc-strip-icon--danger" aria-hidden="true"><IconWarn size={13} /></span>
            <div className="dshc-strip-text">
              <div className="dshc-strip-title">{uxState.label}</div>
            </div>
          </div>
          <div className="dshc-strip-actions">
            <button
              type="button"
              className="dshc-btn-sm primary"
              data-dshc-action="relogin"
              onClick={() => onOpenSettings?.()}
            >
              重新登录
            </button>
            <DiagnosticsToggle open={diagOpen} onToggle={() => setDiagOpen((v) => !v)} hasDetails />
          </div>
          <DiagnosticsDrawer open={diagOpen} diagnostics={buildDiag('AUTH_EXPIRED')} />
        </div>
      </div>
    );
  }

  if (lifecycle === 'ACTIVE' && targetKind !== 'local' && targetKind !== 'peer-device' && uxState?.kind === 'reconnecting') {
    return (
      <div className="dshc-strip-wrap" data-dshc-strip="reconnecting">
        <div className="dshc-status-strip" role="status">
          <div className="dshc-strip-main">
            <span className="dshc-status-dot muted" aria-hidden="true" />
            <div className="dshc-strip-text">
              <div className="dshc-strip-title">{uxState.label}</div>
            </div>
          </div>
          <div className="dshc-strip-actions">
            <button
              type="button"
              className="dshc-btn-sm primary"
              data-dshc-action="retry-reconnect"
              onClick={() => void store.reconnectAll?.()}
            >
              立即重试
            </button>
            <DiagnosticsToggle open={diagOpen} onToggle={() => setDiagOpen((v) => !v)} hasDetails />
          </div>
          <DiagnosticsDrawer open={diagOpen} diagnostics={buildDiag('TRANSPORT_RECONNECTING')} />
        </div>
      </div>
    );
  }

  if (lifecycle === 'ACTIVE' && targetKind !== 'local' && targetKind !== 'peer-device' && uxState?.kind === 'warming') {
    return (
      <div className="dshc-strip-wrap" data-dshc-strip="warming">
        <div className="dshc-status-strip" role="status">
          <div className="dshc-strip-main">
            <span className="dshc-status-dot muted" aria-hidden="true" />
            <div className="dshc-strip-text">
              <div className="dshc-strip-title">{uxState.label}</div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (targetKind === 'peer-device' && target?.online === false) {
    const deviceName = target.displayName || '对端设备';
    return (
      <div className="dshc-strip-wrap" data-dshc-strip="target-offline">
        <div className="dshc-inline-issue" role="status">
          <div className="dshc-strip-main">
            <span className="dshc-status-dot muted" aria-hidden="true" />
            <span className="dshc-inline-issue-text">{deviceName} 当前离线 · 仅可查看已缓存的对话记录</span>
          </div>
          <div className="dshc-strip-actions">
            <button
              type="button"
              className="dshc-btn-sm ghost"
              data-dshc-action="retry-offline"
              onClick={() => void store.refresh()}
            >
              重新连接
            </button>
          </div>
        </div>
      </div>
    );
  }

  // S9: 0-credit lossless cold-snapshot escape strip above composer (ONLY once credits are loaded!)
  if (lifecycle === 'ACTIVE' && targetKind === 'primary-cloud' && isCreditsExhausted(credits, signedIn)) {
    const canColdExport = credits.coldExportSupported !== false;
    return (
      <div className="dshc-strip-wrap" data-dshc-strip="credits-exhausted">
        <div className="dshc-status-strip amber" role="status">
          <div className="dshc-strip-main">
            <span className="dshc-strip-icon dshc-strip-icon--warn" aria-hidden="true"><IconWarn size={13} /></span>
            <div className="dshc-strip-text">
              <div className="dshc-strip-title">云端点数已用完 · 对话与文件已完整保留</div>
              <div className="dshc-strip-sub">
                {canColdExport
                  ? '完整记录仍可阅读与复制，一键迁回本机即可使用本地模型继续对话。'
                  : '当前云端服务暂不支持无点数时迁出，请补充点数或升级服务端后再迁回本机。'}
              </div>
            </div>
          </div>
          <div className="dshc-strip-actions">
            {canColdExport ? (
              <>
                <button
                  type="button"
                  className="dshc-btn-sm primary"
                  data-dshc-action="escape-to-local"
                  onClick={() => void controller.switchEntity({
                    entityId,
                    entityKind,
                    botAutomationState,
                    displayName,
                    srcTarget: target,
                    dstTarget: { kind: 'local', connectionId: 'local', displayName: '本机' },
                    coldExport: true,
                    fromEscapeHatch: true,
                  })}
                >
                  切回本机继续
                </button>
                <button
                  type="button"
                  className="dshc-btn-sm neutral"
                  data-dshc-action="open-settings-credits"
                  onClick={() => onOpenSettings?.()}
                >
                  查看点数
                </button>
              </>
            ) : (
              <button
                type="button"
                className="dshc-btn-sm primary"
                data-dshc-action="open-settings-credits"
                onClick={() => onOpenSettings?.()}
              >
                补充点数
              </button>
            )}
            <DiagnosticsToggle open={diagOpen} onToggle={() => setDiagOpen((v) => !v)} hasDetails />
          </div>
          <DiagnosticsDrawer open={diagOpen} diagnostics={buildDiag('CREDITS_EXHAUSTED')} />
        </div>
      </div>
    );
  }

  if (lifecycle === 'ACTIVE' && targetKind !== 'local' && targetKind !== 'peer-device' && uxState?.kind === 'sleeping') {
    return (
      <PausedSession
        key={target.targetKey + (target.generationId ?? '')}
        store={store}
        target={target}
        onReturnLocal={controller ? () => void controller.switchEntity({
          entityId,
          entityKind,
          botAutomationState,
          displayName,
          srcTarget: target,
          dstTarget: { kind: 'local', connectionId: 'local', displayName: '本机' },
          coldExport: true,
        }) : undefined}
      />
    );
  }

  // S10: Network dropped mid-switch — uncertain CONFIRMING state
  if (lifecycle === 'CONFIRMING') {
    return (
      <div className="dshc-strip-wrap" data-dshc-strip="confirming">
        <div className="dshc-status-strip amber" role="status">
          <div className="dshc-strip-main">
            <span className="dshc-status-dot amber" aria-hidden="true" />
            <div className="dshc-strip-text">
              <div className="dshc-strip-title">正在确认切换结果…</div>
              <div className="dshc-strip-sub">{issue?.text ?? '暂时锁定编辑，待确认会话归属后继续。'}</div>
            </div>
          </div>
          <div className="dshc-strip-actions">
            <button
              type="button"
              className="dshc-btn-sm primary"
              data-dshc-action="reconcile-now"
              onClick={() => void controller.recoverTransfer({ action: 'retryActivation', opId, entityId, displayName })}
            >
              立即查询
            </button>
            <DiagnosticsToggle open={diagOpen} onToggle={() => setDiagOpen((v) => !v)} hasDetails={Boolean(opId)} />
          </div>
          <DiagnosticsDrawer open={diagOpen} diagnostics={buildDiag('SWITCH_CONFIRMING')} />
        </div>
      </div>
    );
  }

  // S11: Post-commit activation/hydration failure (distinct from pre-commit rollback)
  if (lifecycle === 'COMMITTED_UNHEALTHY') {
    return (
      <div className="dshc-strip-wrap" data-dshc-strip="committed-unhealthy">
        <div className="dshc-status-strip danger-muted" role="status">
          <div className="dshc-strip-main">
            <span className="dshc-strip-icon dshc-strip-icon--danger" aria-hidden="true"><IconWarn size={13} /></span>
            <div className="dshc-strip-text">
              <div className="dshc-strip-title">已提交切换，正在等待目标环境就绪</div>
              <div className="dshc-strip-sub">{issue?.text ?? '目标环境暂时无法加载记录，请重试加载。'}</div>
            </div>
          </div>
          <div className="dshc-strip-actions">
            <button
              type="button"
              className="dshc-btn-sm primary"
              data-dshc-action="retry-activation"
              onClick={() => void controller.recoverTransfer({
                opId,
                action: 'retryActivation',
                entityId,
                displayName,
              })}
            >
              重试加载
            </button>
            {transfer?.canReturn && (
              <button
                type="button"
                className="dshc-btn-sm neutral"
                data-dshc-action="return-to-local"
                onClick={() => void controller.recoverTransfer({
                  opId,
                  action: 'returnToLocal',
                  entityId,
                  displayName,
                })}
              >
                迁回本机继续
              </button>
            )}
            {transfer?.canFork && (
              <button
                type="button"
                className="dshc-btn-sm neutral"
                data-dshc-action="open-force-takeover"
                onClick={() => store.openModal({
                  kind: 'force-takeover',
                  opId,
                  entityId,
                  displayName: displayName || '当前对话',
                })}
              >
                创建本地分支…
              </button>
            )}
            <DiagnosticsToggle open={diagOpen} onToggle={() => setDiagOpen((v) => !v)} hasDetails={Boolean(opId || transfer?.lastErrorCode)} />
          </div>
          <DiagnosticsDrawer open={diagOpen} diagnostics={buildDiag('COMMITTED_UNHEALTHY')} />
        </div>
      </div>
    );
  }

  // S12 post-fork: Original entity preserved as read-only backup
  if (lifecycle === 'REMOTE_OWNED') {
    return (
      <div className="dshc-strip-wrap" data-dshc-strip="remote-owned">
        <div className="dshc-status-strip" role="status">
          <div className="dshc-strip-main">
            <span className="dshc-status-dot muted" aria-hidden="true" />
            <div className="dshc-strip-text">
              <div className="dshc-strip-title">原对话已保留为只读备份</div>
              <div className="dshc-strip-sub">为避免与云端产生冲突，请在新创建的本地分支中继续对话。</div>
            </div>
          </div>
          {forkedEntityId ? (
            <div className="dshc-strip-actions">
              <button
                type="button"
                className="dshc-btn-sm primary"
                data-dshc-action="goto-fork"
                onClick={() => onNavigateSession?.(forkedEntityId)}
              >
                前往分支副本
              </button>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  return null;
}
