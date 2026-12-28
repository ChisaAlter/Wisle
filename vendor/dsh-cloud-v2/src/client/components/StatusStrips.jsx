import React from 'react';
import { IconWarn } from '../icons.jsx';
import {
  isCreditsExhausted,
  useCloudV2State,
} from '../store.js';

function PausedSession({ store, target }) {
  const [state, setState] = React.useState('idle');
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
  return (
    <div className="dshc-strip-wrap" data-dshc-strip="runtime-paused">
      <div className="dshc-inline-issue">
        {state === 'failed' ? <span role="alert">未能启动云端，请检查连接和可用点数</span> :
          <span role="status">云端已暂停，可查看记录或切回本机</span>}
        <button type="button" className="dshc-btn-sm ghost" data-dshc-action="wake-runtime"
          disabled={starting} onClick={() => void resume()}>
          {starting ? '正在启动…' : '启动云端'}
        </button>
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
  const issueId = entityId ?? 'hero_new';
  const issue = useCloudV2State(store, (s) => s.issues[issueId]);
  if (issue && (!lifecycleInfo || lifecycleInfo.lifecycle === 'ACTIVE')) return (
    <div className="dshc-inline-issue" data-dshc-issue={issueId}>
      <span role="alert">{issue.text}</span>
      {issue.retry ? <button className="dshc-btn-sm ghost" type="button" onClick={() => void issue.retry()}>重试</button> : null}
      <button className="dshc-btn-sm ghost" type="button" onClick={() => store.setIssue(issueId)}>关闭</button>
    </div>
  );
  if (!sessionId) return null;

  const target = entityTarget || sessionTarget || null;
  const targetKind = target?.kind || 'local';
  const lifecycle = lifecycleInfo?.lifecycle || 'ACTIVE';
  const transfer = lifecycleInfo?.transfer || null;
  const opId = lifecycleInfo?.opId || transfer?.opId || null;

  // In-progress transfers already own the environment control.
  if (lifecycle === 'SWITCHING') return null;

  if (targetKind === 'peer-device' && target?.online === false) {
    const deviceName = target.displayName || '对端设备';
    return (
      <div className="dshc-strip-wrap" data-dshc-strip="target-offline">
        <div className="dshc-inline-issue" role="status">
          <span>{deviceName} 当前离线 · 仅可查看已缓存的对话记录</span>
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
    );
  }

  // S9: 0-credit lossless cold-snapshot escape strip above composer (ONLY once credits are loaded!)
  if (lifecycle === 'ACTIVE' && targetKind === 'primary-cloud' && isCreditsExhausted(credits, signedIn)) {
    const canColdExport = credits.coldExportSupported !== false;
    return (
      <div className="dshc-strip-wrap" data-dshc-strip="credits-exhausted">
        <div className="dshc-status-strip amber" role="status">
          <div className="dshc-strip-main">
            <span className="dshc-strip-icon dshc-strip-icon--warn"><IconWarn size={16} /></span>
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
          </div>
        </div>
      </div>
    );
  }

  if (lifecycle === 'ACTIVE' && target?.generationId &&
      offlineTargets?.[target.targetKey] === target.generationId) {
    return <PausedSession key={target.targetKey + target.generationId} store={store} target={target} />;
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
          </div>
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
            <span className="dshc-strip-icon dshc-strip-icon--danger"><IconWarn size={16} /></span>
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
          </div>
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
