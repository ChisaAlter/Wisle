// Bot Settings Drill-down Subpages A (5 of 11):
// 1. agent (model & reasoning effort)
// 2. permissions (starting permission mode)
// 3. computer (host & Home folder path + copy)
// 4. look-around (toggle, cadence, weekdaysOnly, focus, look now)
// 5. soul (SOUL.md read/edit dual mode, auto-save on blur & close, changed-on-disk leave guard)

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  LOOK_AROUND_EVERY_CHOICES,
  LOOK_AROUND_EVERY_LABELS,
  LOOK_AROUND_FOCUS_MAX_LENGTH,
  botLookAround,
  nextLookAroundAt,
} from '../../shared/bot-look-around.js';
import { botsStore, useBotsLocale, useBotsState } from '../store/bots-store';
import {
  BotRpcError,
  RPC_METHODS,
  callBotRpc,
  getResolvedBotPermissions,
  listBotProjects,
  listBotWorkerAgents,
  type BotModelOption,
  type BotProjectOption,
  type BotRecord,
  type BotResolvedPermissions,
  type BotRpcOptions,
  type BotWorkerAgentOption,
} from '../store/rpc';
import { normalizeTargetKind, resolveBotTargetRef } from './bot-host-display';
import { BotWritableDirsSection } from './BotWritableDirsSection';
import {
  IconAlertTriangle,
  IconCopy,
  IconEdit,
  IconEye,
  IconRefresh,
} from './Icons';
import { Button, InfoTip, SettingsDirtyBar, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextarea, Switch } from './Primitives';

export type BotSettingsLeaveGuard = () => Promise<boolean> | boolean;

export function resolveBotRpcOptions(bot: BotRecord): BotRpcOptions {
  const ref = resolveBotTargetRef(bot);
  if (ref.kind === 'local') {
    return { botId: bot.id, targetKey: 'local', hostKind: 'local', spaceId: null };
  }
  return {
    botId: bot.id,
    targetKey: ref.targetKey ?? null,
    hostKind: ref.kind,
    spaceId: ref.spaceId ?? null,
  };
}

export interface SubpageProps {
  bot: BotRecord;
  onRegisterLeaveGuard?: (guard: BotSettingsLeaveGuard | null) => void;
}

const unsavedSoulBots = new Set<string>();
const SOUL_DRAFT_SESSION_PREFIX = 'dsh-bots.unsavedSoul:';

export function hasUnsavedSoulDraft(botId: string): boolean {
  if (unsavedSoulBots.has(botId)) {
    return true;
  }
  if (typeof window !== 'undefined' && window.sessionStorage) {
    try {
      return window.sessionStorage.getItem(`${SOUL_DRAFT_SESSION_PREFIX}${botId}`) === '1';
    } catch {
      return false;
    }
  }
  return false;
}

export function clearUnsavedSoulDraftFlag(botId: string): void {
  unsavedSoulBots.delete(botId);
  if (typeof window !== 'undefined' && window.sessionStorage) {
    try {
      window.sessionStorage.removeItem(`${SOUL_DRAFT_SESSION_PREFIX}${botId}`);
    } catch {
      // Ignore storage failures.
    }
  }
}

function setUnsavedSoulDraftFlag(botId: string, dirty: boolean): void {
  if (dirty) {
    unsavedSoulBots.add(botId);
  } else {
    unsavedSoulBots.delete(botId);
  }
  if (typeof window !== 'undefined' && window.sessionStorage) {
    try {
      const key = `${SOUL_DRAFT_SESSION_PREFIX}${botId}`;
      if (dirty) window.sessionStorage.setItem(key, '1');
      else window.sessionStorage.removeItem(key);
    } catch {
      // Ignore storage failures.
    }
  }
}

type ExtendedBot = BotRecord & {
  launch?: { provider?: string; model?: string; reasoningEffort?: string };
  permissionMode?: string;
};

const LOOK_LABELS_ZH: Record<string, string> = {
  'every-4h': '每 4 小时（8:00–20:00）',
  'every-2h': '每 2 小时（8:00–20:00）',
  'twice-daily': '每天两次（8:00 和 13:00）',
  mornings: '每天早晨 8:00',
};

function formatPermissionPresetLabel(
  preset: string | null | undefined,
  tr: (key: string, fb?: string) => string,
): string {
  switch (preset) {
    case 'read-only':
      return tr('settings.bots.permissions.readOnly', 'Read-only');
    case 'workspace-write':
      return tr('settings.bots.permissions.workspaceWrite', 'Workspace write');
    case 'auto-review':
      return tr('settings.bots.permissions.autoReview', 'Auto review');
    case 'full-access':
      return tr('settings.bots.permissions.fullAccess', 'Full access');
    default:
      return preset || tr('settings.bots.permissions.workspaceWrite', 'Workspace write');
  }
}

export function BotProjectBindingRow({ bot }: { bot: BotRecord }) {
  const { tr } = useBotsLocale();
  const [projects, setProjects] = useState<BotProjectOption[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    const rpcOpts = resolveBotRpcOptions(bot);
    void listBotProjects(bot.id, rpcOpts)
      .then((list) => {
        if (active) {
          setProjects(list);
          setLoaded(true);
        }
      })
      .catch(() => {
        if (active) {
          setProjects([]);
          setLoaded(true);
        }
      });
    return () => {
      active = false;
    };
  }, [bot.id, bot.activeHostKind, bot.spaceId, bot.target?.targetKey]);

  const currentProjectId = bot.projectId ?? '';
  const options = [
    { id: '', label: tr('settings.bots.project.none', 'None') },
    ...projects.map((p) => ({
      id: p.id,
      label: (p.kind === 'project' ? tr('bots.legacyProject', 'Previous project · ') : '') + (p.path && p.title !== p.path ? `${p.title} (${p.path})` : p.title),
    })),
    ...(currentProjectId && !projects.some((p) => p.id === currentProjectId)
      ? [{ id: currentProjectId, label: currentProjectId }]
      : []),
  ];

  return (
    <SettingsRow
      title={tr('settings.bots.project.title', 'Linked project')}
      info={tr('settings.bots.project.descriptionInfo', 'Set a default workspace for this teammate. Once linked, it works there by default and can recall that workspace’s memory and rules. You can also select a previous project to view history and continue unfinished tasks. Unlinking does not delete workspace files.')}
      control={(
        <div className="dsh-bots-project-control">
          <SettingsSelect
            aria-label={tr('settings.bots.project.title', 'Linked project')}
            variant="inline"
            size="sm"
            align="end"
            disabled={!loaded && options.length <= 1}
            value={currentProjectId}
            options={options}
            onChange={(next) => {
              void botsStore.updateBot(bot.id, { projectId: next || null });
            }}
          />
          {currentProjectId && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void botsStore.updateBot(bot.id, { projectId: null })}
            >
              {tr('settings.bots.project.unbind', 'Unlink')}
            </Button>
          )}
        </div>
      )}
    />
  );
}

const PERMISSION_MODES = [
  { id: '', zhTitle: '继承默认策略', enTitle: 'Inherited default', zhDesc: '跟随全局权限设置', enDesc: 'Follows global permission preset' },
  { id: 'read-only', zhTitle: '只读模式', enTitle: 'Read-only', zhDesc: '仅读取与查询，不修改文件', enDesc: 'Read and inspect only' },
  { id: 'workspace-write', zhTitle: '工作区可写', enTitle: 'Workspace write', zhDesc: '允许读写工作区与队友文件夹', enDesc: 'Edit inside workspace and teammate folder' },
  { id: 'auto-review', zhTitle: '自动审批', enTitle: 'Auto review', zhDesc: '常规操作放行，高危操作需确认', enDesc: 'Routine actions allowed; high-risk actions need confirmation' },
  { id: 'full-access', zhTitle: '完全权限', enTitle: 'Full access', zhDesc: '直接调用所有已授权工具', enDesc: 'All authorized tools allowed' },
];

export function BotAgentSubpage({ bot }: SubpageProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const localModels = useBotsState((state) => state.models);
  const isRemoteBot = normalizeTargetKind(bot) !== 'local';
  const ext = bot as ExtendedBot;
  const [remoteModels, setRemoteModels] = useState<BotModelOption[]>([]);
  const [workerAgents, setWorkerAgents] = useState<BotWorkerAgentOption[]>([]);
  const models = isRemoteBot ? remoteModels : localModels;

  useEffect(() => {
    let active = true;
    const rpcOpts = resolveBotRpcOptions(bot);
    if (isRemoteBot) {
      setRemoteModels([]);
      void botsStore.refreshModels(rpcOpts)
        .then((list) => {
          if (active) setRemoteModels(list);
        })
        .catch(() => {
          if (active) setRemoteModels([]);
        });
    } else if (localModels.length === 0) {
      void botsStore.refreshModels(rpcOpts);
    }
    return () => {
      active = false;
    };
  }, [bot.id, bot.activeHostKind, bot.spaceId, bot.target?.targetKey, isRemoteBot, localModels.length]);

  useEffect(() => {
    let active = true;
    const rpcOpts = resolveBotRpcOptions(bot);
    void listBotWorkerAgents(bot.id, rpcOpts)
      .then((list) => {
        if (active) setWorkerAgents(list);
      })
      .catch(() => {
        if (active) setWorkerAgents([]);
      });
    return () => {
      active = false;
    };
  }, [bot.id, bot.activeHostKind, bot.spaceId, bot.target?.targetKey]);

  const currentModelValue = ext.launch?.provider && ext.launch?.model
    ? `${ext.launch.provider}/${ext.launch.model}`
    : (ext.launch?.model || ext.model || '');
  const currentEffort = ext.launch?.reasoningEffort || ext.reasoningEffort || '';
  const currentWorkerAgent = ext.defaultWorkerAgent || '';
  const currentWorkerModel = ext.defaultWorkerModel || '';
  const currentWorkerEffort = ext.defaultWorkerReasoningEffort || '';

  const saveLaunch = async (modelVal: string, effortVal: string) => {
    const slash = modelVal.indexOf('/');
    const launch = modelVal
      ? (slash > 0
        ? { provider: modelVal.slice(0, slash), model: modelVal.slice(slash + 1), ...(effortVal ? { reasoningEffort: effortVal } : {}) }
        : { model: modelVal, ...(effortVal ? { reasoningEffort: effortVal } : {}) })
      : { ...(effortVal ? { reasoningEffort: effortVal } : {}) };
    await botsStore.updateBot(bot.id, {
      launch,
      model: modelVal || null,
      reasoningEffort: effortVal || null,
    } as Partial<BotRecord>);
    botsStore.pushToast({ message: zh ? '已更新模型配置' : 'Model settings saved', tone: 'success' });
  };

  const saveDefaultWorker = async (workerVal: string) => {
    await botsStore.updateBot(bot.id, {
      defaultWorkerAgent: workerVal || null,
    } as Partial<BotRecord>);
    botsStore.pushToast({
      message: zh ? '已更新默认编码智能体' : 'Default coding agent saved',
      tone: 'success',
    });
  };

  const saveWorkerModel = async (workerModelVal: string) => {
    await botsStore.updateBot(bot.id, {
      defaultWorkerModel: workerModelVal || null,
    } as Partial<BotRecord>);
    botsStore.pushToast({
      message: zh ? '已更新 Worker 默认模型' : 'Worker default model saved',
      tone: 'success',
    });
  };

  const saveWorkerEffort = async (workerEffortVal: string) => {
    await botsStore.updateBot(bot.id, {
      defaultWorkerReasoningEffort: workerEffortVal || null,
    } as Partial<BotRecord>);
    botsStore.pushToast({
      message: zh ? '已更新 Worker 推理等级' : 'Worker reasoning effort saved',
      tone: 'success',
    });
  };

  const workerOptions = [
    { id: '', label: zh ? 'Wisle 内核（原生）' : 'Wisle Core (Native)' },
    ...workerAgents.map((w) => ({
      id: w.id,
      label: `${w.name} (ACP)`,
    })),
    ...(currentWorkerAgent && !workerAgents.some((w) => w.id === currentWorkerAgent)
      ? [{ id: currentWorkerAgent, label: zh ? `${currentWorkerAgent}（当前不可用）` : `${currentWorkerAgent} (Unavailable)` }]
      : []),
  ];

  const runtimeName = !bot.agent || bot.agent === 'deepseek-harness'
    ? tr('bots.runtime.local', zh ? 'Wisle 内核' : 'Wisle Core')
    : bot.agent;

  return (
    <div className="dsh-bots-psection dsh-bots-agent-models">
      <div className="dsh-bots-pcard">
        <div style={{ fontWeight: 600 }}>{zh ? '底层智能体' : 'Agent runtime'}</div>
        <div className="dsh-bots-muted">{runtimeName}</div>
      </div>

      <SettingsGroup>
        <SettingsRow
          title={zh ? '默认模型' : 'Default model'}
          info={zh
            ? '设置该队友默认使用的模型；选择「跟随会话默认模型」时沿用全局默认模型。\n• 更改默认模型或推理等级后，会同步生效于主会话与之后新建的支线会话。'
            : 'Choose the default model for this teammate, or follow the global session default.\n• Changes to the default model or reasoning effort apply to the main session and any new side sessions.'}
          control={(
            <SettingsSelect
              aria-label={zh ? '默认模型' : 'Default model'}
              variant="inline"
              size="sm"
              align="end"
              fallbackClassName="dsh-bots-pselect"
              value={currentModelValue}
              options={[
                { id: '', label: zh ? '跟随会话默认模型' : 'Follow session default' },
                ...models.map((m) => {
                  const val = m.provider && !m.id.startsWith(`${m.provider}/`) ? `${m.provider}/${m.id}` : m.id;
                  return { id: val, label: m.label || val };
                }),
              ]}
              onChange={(next) => void saveLaunch(next, currentEffort)}
            />
          )}
        />
        <SettingsRow
          title={zh ? '推理等级' : 'Reasoning effort'}
          info={zh
            ? '控制队友主对话的推理强度（建议保持较低以换取更快的响应节奏）；派发给 Worker 的任务可在下方单独设置更高的推理等级。'
            : 'Controls reasoning effort for this teammate’s main conversation (lower keeps replies fast). Delegated Worker effort can be configured independently below.'}
          control={(
            <SettingsSelect
              aria-label={zh ? '推理等级' : 'Reasoning effort'}
              variant="inline"
              size="sm"
              align="end"
              fallbackClassName="dsh-bots-pselect"
              value={currentEffort}
              options={[
                { id: '', label: zh ? '默认' : 'Default' },
                { id: 'low', label: zh ? '低' : 'Low' },
                { id: 'medium', label: zh ? '中' : 'Medium' },
                { id: 'high', label: zh ? '高' : 'High' },
              ]}
              onChange={(next) => void saveLaunch(currentModelValue, next)}
            />
          )}
        />
        <SettingsRow
          title={zh ? '默认编码智能体' : 'Default coding agent'}
          info={zh
            ? '选择该队友执行编码任务时默认使用的智能体，可选内置 Wisle 内核或已接入的外部编码智能体（ACP）。\n• 编码任务会在隔离工作树中运行，不直接改动主分支，完成后可审阅并选择合入或放弃。'
            : 'Choose which agent runs coding tasks for this teammate by default: built-in Wisle Core or a connected external coding agent (ACP).\n• Coding tasks run in an isolated worktree without modifying your main branch directly; you can review and merge or discard changes afterward.'}
          control={(
            <SettingsSelect
              aria-label={zh ? '默认编码智能体' : 'Default coding agent'}
              variant="inline"
              size="sm"
              align="end"
              fallbackClassName="dsh-bots-pselect"
              value={currentWorkerAgent}
              options={workerOptions}
              onChange={(next) => void saveDefaultWorker(next)}
            />
          )}
        />
        <SettingsRow
          title={zh ? 'Worker 默认模型' : 'Worker default model'}
          info={zh
            ? '为派发的隔离 Worker 单独指定默认模型；选择「跟随队友默认模型」时沿用上方主模型。'
            : 'Optionally assign a dedicated default model for delegated Worker tasks, or follow the teammate’s default model above.'}
          control={(
            <SettingsSelect
              aria-label={zh ? 'Worker 默认模型' : 'Worker default model'}
              variant="inline"
              size="sm"
              align="end"
              fallbackClassName="dsh-bots-pselect"
              value={currentWorkerModel}
              options={[
                { id: '', label: zh ? '跟随队友默认模型' : 'Follow teammate default' },
                ...models.map((m) => {
                  const val = m.provider && !m.id.startsWith(`${m.provider}/`) ? `${m.provider}/${m.id}` : m.id;
                  return { id: val, label: m.label || val };
                }),
              ]}
              onChange={(next) => void saveWorkerModel(next)}
            />
          )}
        />
        <SettingsRow
          title={zh ? 'Worker 推理等级' : 'Worker reasoning effort'}
          info={zh
            ? '为派发的隔离 Worker 设置推理强度，默认「高」以保证复杂探索、编码与验证的质量。'
            : 'Reasoning effort for delegated Worker tasks. Defaults to High for deeper exploration, coding, and verification.'}
          control={(
            <SettingsSelect
              aria-label={zh ? 'Worker 推理等级' : 'Worker reasoning effort'}
              variant="inline"
              size="sm"
              align="end"
              fallbackClassName="dsh-bots-pselect"
              value={currentWorkerEffort}
              options={[
                { id: '', label: zh ? '默认（高）' : 'Default (High)' },
                { id: 'low', label: zh ? '低' : 'Low' },
                { id: 'medium', label: zh ? '中' : 'Medium' },
                { id: 'high', label: zh ? '高' : 'High' },
              ]}
              onChange={(next) => void saveWorkerEffort(next)}
            />
          )}
        />
      </SettingsGroup>
    </div>
  );
}

export function BotPermissionsSubpage({ bot }: SubpageProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const currentMode = (bot as ExtendedBot).permissionMode ?? '';
  const [resolved, setResolved] = useState<BotResolvedPermissions | null>(null);

  useEffect(() => {
    let active = true;
    void getResolvedBotPermissions(bot.id)
      .then((res) => {
        if (active) setResolved(res);
      })
      .catch(() => {
        if (active) setResolved(null);
      });
    return () => {
      active = false;
    };
  }, [bot.id, currentMode]);

  const effectivePreset = resolved?.harnessPreset ?? resolved?.mode ?? (currentMode || 'workspace-write');
  const effectiveLabel = formatPermissionPresetLabel(effectivePreset, tr);
  const isDefault = resolved ? resolved.isDefault : !currentMode;

  return (
    <div className="dsh-bots-psection">
      <div className="dsh-bots-pcard" style={{ gap: 6 }}>
        <div className="dsh-bots-row">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 600 }}>
              {tr('settings.bots.permissions.resolved', `Effective: ${effectiveLabel}`, { preset: effectiveLabel })}
            </span>
            {isDefault && (
              <span className="dsh-bots-badge dsh-bots-badge-accent">
                {zh ? '默认' : 'Default'}
              </span>
            )}
          </div>
          {(!isDefault || Boolean(currentMode)) && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void botsStore.updateBot(bot.id, { permissionMode: null } as Partial<BotRecord>)}
            >
              {zh ? '恢复默认' : 'Restore default'}
            </Button>
          )}
        </div>
        {resolved?.sourceLabel && (
          <div className="dsh-bots-muted">{resolved.sourceLabel}</div>
        )}
      </div>

      <div className="dsh-bots-muted">
        {zh ? '会话启动权限模式' : 'Starting permission mode'}
      </div>
      {PERMISSION_MODES.map((opt) => {
        const active = currentMode === opt.id;
        const isInheritOpt = opt.id === '';
        const optTitle = isInheritOpt
          ? tr('settings.bots.permissions.inherited', `Inherited (${effectiveLabel})`, { preset: effectiveLabel })
          : (zh ? opt.zhTitle : opt.enTitle);
        return (
          <button
            key={opt.id || 'default'}
            type="button"
            className="dsh-bots-ask-option"
            data-selected={active ? 'true' : 'false'}
            onClick={() => void botsStore.updateBot(bot.id, { permissionMode: opt.id || null } as Partial<BotRecord>)}
          >
            <input type="radio" className="dsh-bots-radio" readOnly checked={active} style={{ marginTop: 3 }} />
            <div style={{ flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                <span>{optTitle}</span>
                {isInheritOpt && (
                  <span className="dsh-bots-badge">{zh ? '默认' : 'Default'}</span>
                )}
              </div>
              <div className="dsh-bots-muted">{zh ? opt.zhDesc : opt.enDesc}</div>
            </div>
          </button>
        );
      })}
    </div>
  );
}

export function BotComputerSubpage({ bot }: SubpageProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const homePath = bot.homePath || '';

  return (
    <div className="dsh-bots-psection">
      <div className="dsh-bots-pcard">
        <div className="dsh-bots-row">
          <span style={{ fontWeight: 500 }}>{zh ? '运行位置' : 'Host computer'}</span>
          <span className="dsh-bots-badge">{bot.hostName || (zh ? '本机' : 'Local')}</span>
        </div>
      </div>

      <div className="dsh-bots-pcard" style={{ gap: 8 }}>
        <div className="dsh-bots-row">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 500 }}>
            <span>{zh ? '队友数据文件夹' : 'Teammate data folder'}</span>
            <InfoTip
              subject={zh ? '队友数据文件夹' : 'Teammate data folder'}
              content={zh
                ? '此文件夹保存该队友的全部本地数据，包括：\n• 人设与指令\n• 长期记忆与主题笔记\n• 专属技能与配置文件\n移除队友时，此文件夹及数据默认保留在本地，不会被自动删除。'
                : 'This folder stores all local data for this teammate, including:\n• Persona and instructions\n• Long-term memory and topic notes\n• Dedicated skills and configuration files\nWhen you remove this teammate, this folder and its data stay on your computer by default.'}
            />
          </span>
          <Button
            variant="outline"
            size="sm"
            shape="pill"
            disabled={!homePath}
            onClick={() => {
              void botsStore.copyToClipboard(homePath).then((ok) => {
                botsStore.pushToast({
                  message: ok ? (zh ? '已复制目录路径' : 'Path copied') : (zh ? '复制失败，请手动复制。' : 'Couldn’t copy. Copy it manually.'),
                  tone: ok ? 'success' : 'error',
                });
              });
            }}
          >
            <IconCopy size={11} />
            <span>{tr('bots.row.copyPath', 'Copy Path')}</span>
          </Button>
        </div>
        <div
          className="dsh-bots-muted"
          style={{ fontFamily: 'var(--ds-font-family-code)', wordBreak: 'break-all', fontSize: 12 }}
        >
          {homePath || '—'}
        </div>
      </div>

      <SettingsGroup title={tr('settings.bots.project.title', 'Linked project')}>
        <BotProjectBindingRow bot={bot} />
      </SettingsGroup>

      <BotWritableDirsSection bot={bot} />
    </div>
  );
}

interface LookNowRpcResult {
  ok?: boolean;
  started?: boolean;
  background?: boolean;
  alreadyRunning?: boolean;
  skipped?: boolean;
  reason?: string;
  summary?: string;
  error?: string;
}

function formatLookNowFailure(res: LookNowRpcResult, zh: boolean): string {
  if (res.reason === 'budget_exceeded') {
    return zh ? '巡视跳过：已达到每日预算上限' : 'Look around skipped: daily budget reached';
  }
  if (res.reason === 'off_peak_only') {
    return zh ? '巡视跳过：当前仅允许低峰时段运行' : 'Look around skipped: off-peak hours only';
  }
  const detail = res.summary || res.error || res.reason;
  if (res.skipped) {
    return detail
      ? (zh ? '巡视跳过' : 'Look around skipped')
      : (zh ? '巡视已跳过' : 'Look around skipped');
  }
  return detail
    ? (zh ? '巡视失败，请稍后重试。' : 'Look around failed. Try again later.')
    : (zh ? '巡视失败，请稍后重试。' : 'Look around failed. Try again later.');
}

export function BotLookAroundSubpage({ bot }: SubpageProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const cfg = botLookAround(bot);
  const [focusDraft, setFocusDraft] = useState(cfg.focus ?? '');
  const [running, setRunning] = useState(false);
  const mountedRef = useRef(true);
  const activeBotIdRef = useRef(bot.id);
  const runningRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeBotIdRef.current = bot.id;
    runningRef.current = false;
    setRunning(false);
  }, [bot.id]);

  useEffect(() => {
    setFocusDraft(cfg.focus ?? '');
  }, [cfg.focus]);

  const handleLookNow = async () => {
    if (runningRef.current) {
      return;
    }
    const targetBotId = bot.id;
    runningRef.current = true;
    setRunning(true);
    try {
      const res = await callBotRpc<LookNowRpcResult | null>(RPC_METHODS.LOOK_AROUND_NOW, {
        botId: targetBotId,
        background: true,
      }, resolveBotRpcOptions(bot));
      if (!mountedRef.current || activeBotIdRef.current !== targetBotId) {
        return;
      }
      if (res && res.ok === false) {
        botsStore.pushToast({ message: formatLookNowFailure(res, zh), tone: 'error' });
        return;
      }
      if (res && res.alreadyRunning) {
        botsStore.pushToast({
          message: zh ? '巡视正在进行中' : 'Look around is already running',
          tone: 'info',
        });
        return;
      }
      botsStore.pushToast({
        message: zh ? '已启动立即巡视' : 'Look around sweep started',
        tone: 'success',
      });
    } catch (err) {
      if (mountedRef.current && activeBotIdRef.current === targetBotId) {
        botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
      }
    } finally {
      if (mountedRef.current && activeBotIdRef.current === targetBotId) {
        runningRef.current = false;
        setRunning(false);
      }
    }
  };

  const patchLook = async (patch: Record<string, unknown>) => {
    await callBotRpc(RPC_METHODS.LOOK_AROUND_SET, { botId: bot.id, ...patch }, resolveBotRpcOptions(bot));
    await botsStore.refresh();
  };

  const nextTs = bot.paused ? null : nextLookAroundAt(cfg, Date.now());

  return (
    <div className="dsh-bots-psection">
      <SettingsGroup>
        <SettingsRow
          title={zh ? '定期巡视' : 'Periodic sweep'}
          info={zh
            ? '开启后，队友会按下方周期以只读方式检查工作区进展与待办，根据「关注重点」提出下一步建议，不会直接修改文件。\n• 关闭后，停止自动定时巡视，周期与工作日选项同步停用。\n• 实际运行仍受「费用预算与低峰策略」中的每日上限与低峰时段规则约束。'
            : 'When turned on, this teammate periodically scans workspace progress and tasks in read-only mode based on your focus instructions, then suggests next steps without editing files.\n• When turned off, scheduled sweeps stop and cadence options are disabled.\n• Sweeps still follow your daily budget and off-peak rules.'}
          control={(
            <Switch
              checked={cfg.on}
              label={zh ? '启用定期巡视' : 'Enable periodic sweep'}
              onChange={(next) => void patchLook({ on: next })}
            />
          )}
        />
        <SettingsRow
          title={zh ? '巡视周期' : 'Cadence'}
          control={(
            <SettingsSelect
              aria-label={zh ? '巡视周期' : 'Cadence'}
              variant="inline"
              size="sm"
              align="end"
              fallbackClassName="dsh-bots-pselect"
              disabled={!cfg.on}
              value={cfg.every}
              options={LOOK_AROUND_EVERY_CHOICES.map((choice) => ({
                id: choice,
                label: zh ? (LOOK_LABELS_ZH[choice] ?? choice) : (LOOK_AROUND_EVERY_LABELS[choice as keyof typeof LOOK_AROUND_EVERY_LABELS] ?? choice),
              }))}
              onChange={(next) => void patchLook({ every: next })}
            />
          )}
        />
        <SettingsRow
          title={zh ? '仅工作日巡视' : 'Weekdays only'}
          control={(
            <Switch
              checked={cfg.weekdaysOnly}
              label={zh ? '仅工作日巡视' : 'Weekdays only'}
              disabled={!cfg.on}
              onChange={(next) => void patchLook({ weekdaysOnly: next })}
            />
          )}
        />
      </SettingsGroup>

      <div className="dsh-bots-pcard" style={{ gap: 8 }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <div className="dsh-bots-row">
            <span style={{ fontWeight: 500 }}>{zh ? '关注重点' : 'Focus instructions'}</span>
            <span className="dsh-bots-muted">{focusDraft.length}/{LOOK_AROUND_FOCUS_MAX_LENGTH}</span>
          </div>
          <SettingsTextarea
            rows={3}
            maxLength={LOOK_AROUND_FOCUS_MAX_LENGTH}
            placeholder={zh ? '告诉队友巡视时重点关注哪些进展、任务或风险…' : 'Tell the teammate what to watch for…'}
            value={focusDraft}
            onChange={(e) => setFocusDraft(e.target.value)}
            onBlur={() => {
              if (focusDraft !== (cfg.focus ?? '')) {
                void patchLook({ focus: focusDraft });
              }
            }}
          />
        </label>

        <div className="dsh-bots-row">
          <span className="dsh-bots-muted">
            {zh ? '下次巡视：' : 'Next run: '}
            {nextTs ? new Date(nextTs).toLocaleString(locale) : '—'}
          </span>
          <Button
            variant="primary"
            size="sm"
            shape="pill"
            disabled={running || bot.paused}
            onClick={() => void handleLookNow()}
          >
            <IconRefresh size={11} />
            <span>{running ? tr('settings.bots.lookAround.looking', 'Looking…') : tr('bots.upNext.lookNow', 'Look now')}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

export function BotSoulSubpage({ bot, onRegisterLeaveGuard }: SubpageProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [mode, setMode] = useState<'read' | 'edit'>('read');
  const [diskText, setDiskText] = useState('');
  const [draft, setDraft] = useState('');
  const [signature, setSignature] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<{ diskContent: string; diskSignature?: string } | null>(null);
  const [leaveGuardPending, setLeaveGuardPending] = useState(false);

  const draftRef = useRef(draft);
  const diskTextRef = useRef(diskText);
  const signatureRef = useRef(signature);
  const conflictRef = useRef(conflict);
  const savingRef = useRef(saving);
  const rpcOptsRef = useRef<BotRpcOptions>(resolveBotRpcOptions(bot));
  const leaveResolverRef = useRef<((allowLeave: boolean) => void) | null>(null);

  draftRef.current = draft;
  diskTextRef.current = diskText;
  signatureRef.current = signature;
  conflictRef.current = conflict;
  savingRef.current = saving;
  rpcOptsRef.current = resolveBotRpcOptions(bot);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await callBotRpc<{ content?: string; signature?: string }>(RPC_METHODS.SOUL_READ, {
        botId: bot.id,
      }, rpcOptsRef.current);
      const text = typeof res?.content === 'string' ? res.content : '';
      setDiskText(text);
      setDraft(text);
      setSignature(res?.signature);
      setConflict(null);
      setUnsavedSoulDraftFlag(bot.id, false);
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setLoading(false);
    }
  }, [bot.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = draft !== diskText;
  const lineCount = draft ? draft.split(/\r?\n/).length : 0;

  // Keep global unsaved-soul flag in sync so DeleteBotConfirmDialog can guard against data loss.
  useEffect(() => {
    setUnsavedSoulDraftFlag(bot.id, dirty || Boolean(conflict));
  }, [bot.id, conflict, dirty]);

  const saveSoul = useCallback(async (forceSignature?: string | null): Promise<'saved' | 'conflict' | 'error'> => {
    const contentToSave = draftRef.current;
    if (savingRef.current) {
      return 'saved';
    }
    const prevDisk = conflictRef.current?.diskContent ?? diskTextRef.current;
    if (forceSignature === undefined && contentToSave === prevDisk) {
      setUnsavedSoulDraftFlag(bot.id, false);
      return 'saved';
    }
    setSaving(true);
    try {
      const res = await callBotRpc<{ content?: string; signature?: string; changed?: boolean }>(RPC_METHODS.SOUL_WRITE, {
        botId: bot.id,
        content: contentToSave,
        ...(forceSignature === null ? {} : { expectedSignature: forceSignature ?? signatureRef.current }),
      }, rpcOptsRef.current);
      const persisted = res?.content ?? contentToSave;
      const changedOnDisk = typeof res?.changed === 'boolean' ? res.changed : persisted !== prevDisk;
      setDiskText(persisted);
      setDraft(persisted);
      setSignature(res?.signature);
      setConflict(null);
      setUnsavedSoulDraftFlag(bot.id, false);
      if (changedOnDisk) {
        botsStore.pushToast({ message: tr('settings.bots.soulUpdatedApplied', 'Updated soul applied'), tone: 'success' });
      }
      void botsStore.refresh();
      return 'saved';
    } catch (err) {
      if (err instanceof BotRpcError && err.code === 'changed-on-disk') {
        const details = (err.details ?? {}) as { diskContent?: string; diskSignature?: string };
        setConflict({
          diskContent: details.diskContent ?? diskTextRef.current,
          diskSignature: details.diskSignature,
        });
        setMode('edit');
        return 'conflict';
      }
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
      return 'error';
    } finally {
      setSaving(false);
    }
  }, [bot.id, tr]);

  // Register leave guard with BotSettingsView: auto-save on leave, block & prompt on disk conflict.
  useEffect(() => {
    if (!onRegisterLeaveGuard) {
      return undefined;
    }
    const guard: BotSettingsLeaveGuard = async () => {
      if (conflictRef.current) {
        setLeaveGuardPending(true);
        return new Promise<boolean>((resolve) => {
          leaveResolverRef.current = resolve;
        });
      }
      if (draftRef.current !== diskTextRef.current) {
        const outcome = await saveSoul();
        if (outcome === 'saved') {
          return true;
        }
        if (outcome === 'conflict') {
          setLeaveGuardPending(true);
          return new Promise<boolean>((resolve) => {
            leaveResolverRef.current = resolve;
          });
        }
        return false;
      }
      return true;
    };
    onRegisterLeaveGuard(guard);
    return () => {
      onRegisterLeaveGuard(null);
      if (leaveResolverRef.current) {
        leaveResolverRef.current(false);
        leaveResolverRef.current = null;
      }
    };
  }, [onRegisterLeaveGuard, saveSoul]);

  // Auto-save on component unmount (e.g. closing settings drawer) if dirty without disk conflict.
  useEffect(() => () => {
    if (draftRef.current !== diskTextRef.current && !conflictRef.current) {
      void callBotRpc(RPC_METHODS.SOUL_WRITE, {
        botId: bot.id,
        content: draftRef.current,
        ...(signatureRef.current ? { expectedSignature: signatureRef.current } : {}),
      }, rpcOptsRef.current).then(() => {
        setUnsavedSoulDraftFlag(bot.id, false);
        void botsStore.refresh();
      }).catch(() => {
        // Keep unsaved flag set if unmount save failed (e.g. disk conflict).
      });
    }
  }, [bot.id]);

  const resolvePendingLeave = (allow: boolean) => {
    setLeaveGuardPending(false);
    const resolver = leaveResolverRef.current;
    leaveResolverRef.current = null;
    resolver?.(allow);
  };

  const handleKeepMine = async () => {
    if (!conflict) return;
    const outcome = await saveSoul(conflict.diskSignature ?? null);
    if (outcome === 'saved' && leaveGuardPending) {
      resolvePendingLeave(true);
    }
  };

  const handleUseDisk = () => {
    if (!conflict) return;
    setDiskText(conflict.diskContent);
    setDraft(conflict.diskContent);
    setSignature(conflict.diskSignature);
    setConflict(null);
    setUnsavedSoulDraftFlag(bot.id, false);
    if (leaveGuardPending) {
      resolvePendingLeave(true);
    }
  };

  const handleSwitchMode = async (nextMode: 'read' | 'edit') => {
    if (nextMode === 'read' && mode === 'edit' && dirty && !conflict) {
      const outcome = await saveSoul();
      if (outcome !== 'saved') {
        return;
      }
    }
    setMode(nextMode);
  };

  return (
    <div className="dsh-bots-psection">
      <div className="dsh-bots-row">
        <div className="dsh-bots-picker-seg">
          <button
            type="button"
            className="dsh-bots-picker-seg-btn"
            aria-pressed={mode === 'read'}
            onClick={() => void handleSwitchMode('read')}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
          >
            <IconEye size={12} />
            <span>{tr('settings.bots.soulRead', 'Read')}</span>
          </button>
          <button
            type="button"
            className="dsh-bots-picker-seg-btn"
            aria-pressed={mode === 'edit'}
            onClick={() => void handleSwitchMode('edit')}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
          >
            <IconEdit size={12} />
            <span>{tr('settings.bots.soulEdit', 'Edit')}</span>
          </button>
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span className="dsh-bots-muted">
            {draft.length} {zh ? '字' : 'chars'} · {lineCount} {zh ? '行' : 'lines'}
          </span>
        </div>
      </div>

      {conflict && (
        <div
          className="dsh-bots-pcard dsh-bots-pcard-warn dsh-bots-soul-conflict"
          role="alertdialog"
          aria-label={zh ? '人设设定文件冲突' : 'Instructions file conflict'}
        >
          <div className="dsh-bots-row-left" style={{ fontWeight: 600 }}>
            <IconAlertTriangle size={14} className="dsh-bots-text-warn" />
            <span>
              {leaveGuardPending
                ? (zh ? '请先处理设定文件冲突' : 'Resolve instructions conflict')
                : tr('settings.bots.soulConflict', 'Instructions changed on disk.')}
            </span>
          </div>
          <div className="dsh-bots-muted">
            {zh
              ? '文件在你编辑期间已被外部修改，自动保存已暂停。请选择保留哪个版本：'
              : 'This file changed on disk while you were editing, so auto-save is paused. Choose which version to keep:'}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <Button
              variant="primary"
              size="sm"
              shape="pill"
              disabled={saving}
              onClick={() => void handleKeepMine()}
            >
              {leaveGuardPending
                ? (zh ? '保留我的并离开' : 'Keep mine and leave')
                : (zh ? '覆盖磁盘版本' : 'Overwrite disk')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              shape="pill"
              disabled={saving}
              onClick={handleUseDisk}
            >
              {leaveGuardPending
                ? (zh ? '用磁盘版并离开' : 'Use disk version and leave')
                : (zh ? '采用磁盘版本' : 'Use disk version')}
            </Button>
            {leaveGuardPending && (
              <Button
                variant="ghost"
                size="sm"
                shape="pill"
                onClick={() => resolvePendingLeave(false)}
              >
                {zh ? '留在此页' : 'Stay'}
              </Button>
            )}
          </div>
        </div>
      )}

      {loading ? (
        <div className="dsh-bots-muted">{zh ? '正在读取人设设定…' : 'Loading instructions…'}</div>
      ) : mode === 'read' ? (
        <div
          className="dsh-bots-soul-read"
          title={tr('settings.bots.soulDoubleClickHint', 'Double-click to edit')}
          onDoubleClick={() => setMode('edit')}
        >
          {draft.trim() || <span className="dsh-bots-muted">{tr('settings.bots.soulEmpty', 'No instructions yet.')}</span>}
        </div>
      ) : (
        <>
          <SettingsTextarea
            mono
            style={{ minHeight: 280 }}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
            }}
            onBlur={() => {
              if (draftRef.current !== diskTextRef.current && !conflictRef.current && !savingRef.current) {
                void saveSoul();
              }
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                if (dirty) {
                  void saveSoul();
                }
              }
            }}
          />
          <div className="dsh-bots-muted">
            {zh ? '离开输入框自动保存，冲突时确认。' : 'Auto-saves when you leave; asks on conflicts.'}
          </div>
          <SettingsDirtyBar
            dirty={dirty && !conflict}
            busy={saving}
            message={zh ? '人设与指令有未保存更改' : 'Persona and instructions have unsaved changes'}
            discardLabel={zh ? '放弃' : 'Discard'}
            saveLabel={saving ? tr('settings.bots.saving', 'Saving…') : (zh ? '保存' : 'Save')}
            onDiscard={() => setDraft(diskText)}
            onSave={() => void saveSoul()}
          />
        </>
      )}
    </div>
  );
}
