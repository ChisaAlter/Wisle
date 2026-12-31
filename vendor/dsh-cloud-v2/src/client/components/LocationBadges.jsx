import React from 'react';
import { IconCloud, TargetKindIcon } from '../icons.jsx';
import { getTargetDisplayName, useCloudV2State } from '../store.js';
import { peerTargetOnline } from '../peer-session.js';

function resolveBadgeClass(kind, { offline = false, warn = false } = {}) {
  if (warn) return 'dshc-loc-badge warn';
  if (offline) return 'dshc-loc-badge offline';
  if (kind === 'primary-cloud') return 'dshc-loc-badge cloud';
  if (kind === 'other-cloud') return 'dshc-loc-badge external';
  return 'dshc-loc-badge';
}

/**
 * Tab leading badge (`shell.titlebar.tabs.leading`).
 * Returns `null` for local sessions so Harness renders its default stroke icon.
 */
export function SessionTabLocationBadge({ store, sessionId, sessionTarget }) {
  const entityTarget = useCloudV2State(store, (s) => (sessionId ? s.entityTargets[sessionId] ?? null : null));
  const lifecycleInfo = useCloudV2State(store, (s) => (sessionId ? s.entityLifecycles[sessionId] ?? null : null));
  const otherClouds = useCloudV2State(store, (s) => s.otherClouds);
  const devices = useCloudV2State(store, (s) => s.devices);

  const target = entityTarget || sessionTarget || null;
  const kind = target?.kind || 'local';
  const lifecycle = lifecycleInfo?.lifecycle || 'ACTIVE';
  const warn = lifecycle === 'CONFIRMING' || lifecycle === 'COMMITTED_UNHEALTHY';

  if (kind === 'local' && !warn) return null;

  const offline = kind === 'peer-device' && !peerTargetOnline(target, devices);
  const title = getTargetDisplayName(target, otherClouds);
  return (
    <span className={resolveBadgeClass(kind, { offline, warn })} title={title} data-dshc-tab-badge={kind}>
      <TargetKindIcon kind={kind} size={14} />
    </span>
  );
}

function WorkspaceGroupBadge({ target, session, offline, otherClouds }) {
  if (!target?.kind || target.kind === 'local') return null;
  const name = target.displayName?.trim() || getTargetDisplayName(target, otherClouds);
  const title = offline ? `${name} · 离线` : name;
  return (
    <span className="dshc-loc-badge cloud grouped" role="img" aria-label={title} title={title}
      data-dshc-session-badge={session ? target.kind : undefined}
      data-dshc-workspace-badge={session ? undefined : target.kind}>
      <IconCloud size={14} />
    </span>
  );
}

/**
 * Sidebar session row badge (`sidebar.session.row.badge`).
 */
export function SidebarSessionBadge({ store, sessionId, sessionTarget, inWorkspaceGroup }) {
  const entityTarget = useCloudV2State(store, (s) => (sessionId ? s.entityTargets[sessionId] ?? null : null));
  const lifecycleInfo = useCloudV2State(store, (s) => (sessionId ? s.entityLifecycles[sessionId] ?? null : null));
  const otherClouds = useCloudV2State(store, (s) => s.otherClouds);
  const devices = useCloudV2State(store, (s) => s.devices);

  const target = entityTarget || sessionTarget || null;
  const kind = target?.kind || 'local';
  const offline = kind === 'peer-device' && !peerTargetOnline(target, devices);
  if (inWorkspaceGroup) {
    return <WorkspaceGroupBadge target={target} session offline={offline} otherClouds={otherClouds} />;
  }
  const lifecycle = lifecycleInfo?.lifecycle || 'ACTIVE';
  const warn = lifecycle === 'CONFIRMING' || lifecycle === 'COMMITTED_UNHEALTHY';

  if (kind === 'local' && !warn) return null;

  const title = offline
    ? `${getTargetDisplayName(target, otherClouds)} · 离线`
    : getTargetDisplayName(target, otherClouds);
  return (
    <span className={resolveBadgeClass(kind, { offline, warn })} title={title} data-dshc-session-badge={kind}>
      <TargetKindIcon kind={kind} size={14} />
    </span>
  );
}

/**
 * Sidebar workspace folder badge (`sidebar.workspace.row.badge`).
 * Consistent cloud icon on workspace folders backed by a cloud target.
 */
export function SidebarWorkspaceBadge({ workspaceTarget }) {
  const offline = workspaceTarget?.kind === 'peer-device' && workspaceTarget.online === false;
  return <WorkspaceGroupBadge target={workspaceTarget} offline={offline} />;
}
