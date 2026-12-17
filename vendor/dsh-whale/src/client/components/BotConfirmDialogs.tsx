// Confirmation dialogs (delete bot with unsaved Home/SOUL draft guard, new Home Chat, delete group)
// plus unified BotsModalHost + Toasts.

import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  botsStore,
  useBotById,
  useBotsLocale,
  useBotsState,
  useGroupById,
} from '../store/bots-store';
import { BotGroupDialog } from './BotGroupDialog';
import { BotImportDialog } from './BotImportDialog';
import { clearUnsavedSoulDraftFlag, hasUnsavedSoulDraft } from './BotSettingsSubpagesA';
import { BotShareDialog } from './BotShareDialog';
import { BotTemplatesDialog } from './BotTemplatesDialog';
import { HandToBotDialog, type HandToBotWorkspace } from './HandToBotDialog';
import { IconAlertTriangle, IconSpinner, IconTrash } from './Icons';
import { NewBotDialog } from './NewBotDialog';
import { ModalDialog, resolveUiToast } from './Primitives';

const CONVERSATION_STORAGE_PREFIX = 'dsh.conversation.';
const DRAFT_IMAGES_STORAGE_PREFIX = 'wisle.draft-images.v1.';
const UNLOAD_MARK_STORAGE_PREFIX = 'dsh.composer-draft-attachments-unloaded.';

interface UnsavedDraftBlockers {
  soulDirty: boolean;
  homeDraft: boolean;
  itemDraftKeys: string[];
}

interface BotDraftHostWindow {
  __DSH_BOTS_HAS_UNSAVED_DRAFT__?: (id: string, sessionId?: string | null) => boolean;
  __DSH_BOTS_CLEAR_UNSAVED_DRAFT__?: (id: string, sessionId?: string | null) => boolean;
  __DSH_BOTS_FOCUS_MAIN_COMPOSER__?: (id: string, sessionId?: string | null) => boolean;
}

function collectBotHomeSessionIds(bot?: {
  chatSessionId?: string | null;
  homeSessionId?: string | null;
  activeHostKind?: string | null;
  spaceId?: string | null;
} | null): string[] {
  const candidates: string[] = [];
  const push = (value: string | null | undefined) => {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed && !candidates.includes(trimmed)) {
      candidates.push(trimmed);
    }
  };
  const rawPrimary = bot?.chatSessionId ?? bot?.homeSessionId ?? null;
  const rawSecondary = bot?.homeSessionId ?? null;
  const isCloud = Boolean(bot && bot.activeHostKind && bot.activeHostKind !== 'local' && bot.spaceId);
  const encodeIfCloud = (sid: string | null | undefined) => {
    const trimmed = typeof sid === 'string' ? sid.trim() : '';
    if (!trimmed) return null;
    if (isCloud && bot?.spaceId && !trimmed.startsWith('cloud:')) {
      return `cloud:${bot.spaceId}:${trimmed}`;
    }
    return trimmed;
  };
  push(encodeIfCloud(rawPrimary));
  push(rawPrimary);
  push(encodeIfCloud(rawSecondary));
  push(rawSecondary);
  return candidates;
}

function hasStoredConversationDraft(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !('draft' in parsed)) {
      return false;
    }
    const draft = (parsed as { draft?: unknown }).draft;
    if (typeof draft === 'string') {
      return draft.trim().length > 0;
    }
    if (draft && typeof draft === 'object') {
      const obj = draft as {
        text?: unknown;
        references?: unknown;
        quotes?: unknown;
        command?: unknown;
      };
      if (typeof obj.text === 'string' && obj.text.trim().length > 0) {
        return true;
      }
      if (Array.isArray(obj.references) && obj.references.length > 0) {
        return true;
      }
      if (Array.isArray(obj.quotes) && obj.quotes.length > 0) {
        return true;
      }
      if (obj.command && typeof obj.command === 'object') {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function hasStoredDraftImages(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

function isWildcardSessionDraftKey(key: string, homeSessionIds: readonly string[]): boolean {
  for (const sid of homeSessionIds) {
    if (!key.includes(sid)) continue;
    if (/draft/i.test(key.split(sid).join(''))) {
      return true;
    }
  }
  return false;
}

function clearStoredConversationDraft(storage: Storage, key: string): void {
  const raw = storage.getItem(key);
  if (raw === null) return;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const next = { ...(parsed as Record<string, unknown>), draft: '' };
      storage.setItem(key, JSON.stringify(next));
      return;
    }
  } catch {
    // Malformed entry; remove it so stale data does not block deletion.
  }
  storage.removeItem(key);
}

function detectUnsavedDraftsForBot(botId: string, homeSessionIds: readonly string[] = []): UnsavedDraftBlockers {
  const soulDirty = hasUnsavedSoulDraft(botId);
  let homeDraft = false;
  const itemDraftKeys: string[] = [];

  if (typeof window !== 'undefined') {
    const hostHook = (window as unknown as BotDraftHostWindow).__DSH_BOTS_HAS_UNSAVED_DRAFT__;
    if (typeof hostHook === 'function') {
      const probeIds: (string | null)[] = homeSessionIds.length > 0 ? [...homeSessionIds] : [null];
      for (const sid of probeIds) {
        try {
          if (hostHook(botId, sid)) {
            homeDraft = true;
            break;
          }
        } catch {
          // Ignore host hook error.
        }
      }
    }

    try {
      const prefill = window.sessionStorage?.getItem(`dsh-bots.prefillDraft:${botId}`);
      if (prefill && prefill.trim()) {
        homeDraft = true;
      }
    } catch {
      // Ignore sessionStorage error.
    }

    if (window.localStorage) {
      try {
        const itemPrefix = `dsh-bots.itemDraft:${botId}:`;
        const conversationKeys = new Set(homeSessionIds.map((sid) => `${CONVERSATION_STORAGE_PREFIX}${sid}`));
        const draftImageKeys = new Set(homeSessionIds.map((sid) => `${DRAFT_IMAGES_STORAGE_PREFIX}${sid}`));
        const unloadMarkKeys = new Set(homeSessionIds.map((sid) => `${UNLOAD_MARK_STORAGE_PREFIX}${sid}`));
        const sessionCandidateKeys = new Set<string>([`dsh-bots.homeDraft:${botId}`]);
        for (const sid of homeSessionIds) {
          sessionCandidateKeys.add(`dsh.chatDraft:${sid}`);
          sessionCandidateKeys.add(`dsh-chat-draft:${sid}`);
          sessionCandidateKeys.add(`chat-draft:${sid}`);
        }

        for (let i = 0; i < window.localStorage.length; i += 1) {
          const key = window.localStorage.key(i);
          if (!key) continue;
          const val = window.localStorage.getItem(key);
          if (!val || !val.trim()) continue;
          if (key.startsWith(itemPrefix)) {
            itemDraftKeys.push(key);
          } else if (conversationKeys.has(key)) {
            if (hasStoredConversationDraft(val)) {
              homeDraft = true;
            }
          } else if (draftImageKeys.has(key)) {
            if (hasStoredDraftImages(val)) {
              homeDraft = true;
            }
          } else if (unloadMarkKeys.has(key)) {
            continue;
          } else if (sessionCandidateKeys.has(key)) {
            homeDraft = true;
          } else if (isWildcardSessionDraftKey(key, homeSessionIds)) {
            homeDraft = true;
          }
        }
      } catch {
        // Ignore localStorage error.
      }
    }
  }

  return { soulDirty, homeDraft, itemDraftKeys };
}

function clearLocalDraftsForBot(
  botId: string,
  homeSessionIds: readonly string[] = [],
  itemDraftKeys: string[] = [],
): void {
  clearUnsavedSoulDraftFlag(botId);
  if (typeof window === 'undefined') return;

  const clearHook = (window as unknown as BotDraftHostWindow).__DSH_BOTS_CLEAR_UNSAVED_DRAFT__;
  if (typeof clearHook === 'function') {
    const targetIds: (string | null)[] = homeSessionIds.length > 0 ? [...homeSessionIds] : [null];
    for (const sid of targetIds) {
      try {
        clearHook(botId, sid);
      } catch {
        // Ignore host hook error.
      }
    }
  }

  try {
    window.sessionStorage?.removeItem(`dsh-bots.prefillDraft:${botId}`);
  } catch {
    // Ignore storage error.
  }
  if (window.localStorage) {
    try {
      const storage = window.localStorage;
      storage.removeItem(`dsh-bots.homeDraft:${botId}`);
      for (const sid of homeSessionIds) {
        clearStoredConversationDraft(storage, `${CONVERSATION_STORAGE_PREFIX}${sid}`);
        storage.removeItem(`${DRAFT_IMAGES_STORAGE_PREFIX}${sid}`);
        storage.removeItem(`dsh.chatDraft:${sid}`);
        storage.removeItem(`dsh-chat-draft:${sid}`);
        storage.removeItem(`chat-draft:${sid}`);
      }
      if (homeSessionIds.length > 0) {
        const conversationKeys = new Set(homeSessionIds.map((sid) => `${CONVERSATION_STORAGE_PREFIX}${sid}`));
        const wildcardKeys: string[] = [];
        for (let i = 0; i < storage.length; i += 1) {
          const key = storage.key(i);
          if (!key) continue;
          if (conversationKeys.has(key) || key.startsWith(UNLOAD_MARK_STORAGE_PREFIX)) continue;
          if (isWildcardSessionDraftKey(key, homeSessionIds)) {
            wildcardKeys.push(key);
          }
        }
        for (const key of wildcardKeys) {
          storage.removeItem(key);
        }
      }
      for (const k of itemDraftKeys) {
        storage.removeItem(k);
      }
    } catch {
      // Ignore storage error.
    }
  }
}

function focusMainChatComposerForBot(botId: string, homeSessionIds: readonly string[]): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (document.querySelector('[aria-modal="true"]')) return;
  const focusHook = (window as unknown as BotDraftHostWindow).__DSH_BOTS_FOCUS_MAIN_COMPOSER__;
  if (typeof focusHook === 'function') {
    const targetIds: (string | null)[] = homeSessionIds.length > 0 ? [...homeSessionIds] : [null];
    for (const sid of targetIds) {
      try {
        if (focusHook(botId, sid)) {
          return;
        }
      } catch {
        // Fall through to DOM focus.
      }
    }
  }
  const selectors = [
    '[data-dsh-composer] [data-lexical-editor="true"]',
    '[data-dsh-composer] textarea',
    '[data-dsh-composer] [contenteditable="true"]',
    'main [data-lexical-editor="true"]',
    'main textarea',
    'main [contenteditable="true"]',
  ];
  for (const selector of selectors) {
    const nodes = document.querySelectorAll<HTMLElement>(selector);
    for (const el of nodes) {
      if (el.closest?.('.dsh-bots-modal, .dsh-bots-sidebar, .dsh-bots-panel, .dsh-bots-popover')) {
        continue;
      }
      if ((el as HTMLTextAreaElement).disabled) {
        continue;
      }
      el.focus?.();
      return;
    }
  }
}

function scheduleFocusMainChatComposer(botId: string, homeSessionIds: readonly string[]): void {
  if (typeof window === 'undefined') return;
  const run = () => {
    focusMainChatComposerForBot(botId, homeSessionIds);
  };
  if (typeof window.setTimeout === 'function') {
    window.setTimeout(run, 0);
  } else {
    run();
  }
}

export function ConfirmDialogShell({
  open,
  title,
  description,
  danger,
  confirmLabel,
  confirmDisabled,
  busy,
  extra,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: string;
  description: string;
  danger?: boolean;
  confirmLabel: string;
  confirmDisabled?: boolean;
  busy?: boolean;
  extra?: ReactNode;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { tr } = useBotsLocale();

  return (
    <ModalDialog
      open={open}
      onClose={onCancel}
      role="alertdialog"
      hasDescription
      dialogClassName="dsh-bots-modal-sm"
      closeDisabled={Boolean(busy)}
    >
      {({ titleId, descriptionId }) => (
        <>
          <div className="dsh-bots-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 22 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {danger ? (
                <IconTrash size={16} style={{ color: 'var(--dsw-alias-state-error-primary)' }} />
              ) : (
                <IconAlertTriangle size={16} style={{ color: 'var(--dsw-alias-state-warn-primary)' }} />
              )}
              <div id={titleId} className="dsh-bots-modal-title">{title}</div>
            </div>
            <div
              id={descriptionId}
              style={{ fontSize: 14, lineHeight: '22px', color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all' }}
            >
              {description}
            </div>
            {extra}
          </div>
          <div className="dsh-bots-modal-footer" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="dsh-bots-btn" onClick={onCancel} disabled={busy}>
              {tr('bots.new.cancel', 'Cancel')}
            </button>
            <button
              type="button"
              className="dsh-bots-btn"
              data-variant={danger ? 'danger' : 'primary'}
              disabled={busy || confirmDisabled}
              aria-busy={busy || undefined}
              onClick={onConfirm}
            >
              {busy ? <IconSpinner size={13} /> : null}
              <span>{confirmLabel}</span>
            </button>
          </div>
        </>
      )}
    </ModalDialog>
  );
}

export function DeleteBotConfirmDialog({
  open,
  botId,
  onClose,
}: {
  open: boolean;
  botId?: string;
  onClose: () => void;
}) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const bot = useBotById(botId);
  const [busy, setBusy] = useState(false);
  const [blockers, setBlockers] = useState<UnsavedDraftBlockers>({
    soulDirty: false,
    homeDraft: false,
    itemDraftKeys: [],
  });

  const homeSessionIds = collectBotHomeSessionIds(bot);
  const homeSessionKey = homeSessionIds.join('|');

  useEffect(() => {
    if (open && bot) {
      setBusy(false);
      setBlockers(detectUnsavedDraftsForBot(bot.id, collectBotHomeSessionIds(bot)));
    }
  }, [bot, homeSessionKey, open]);

  if (!bot) {
    return null;
  }

  const hasBlockers = blockers.soulDirty || blockers.homeDraft || blockers.itemDraftKeys.length > 0;

  const handleConfirm = async () => {
    if (busy) {
      return;
    }
    const latest = detectUnsavedDraftsForBot(bot.id, homeSessionIds);
    setBlockers(latest);
    if (latest.soulDirty || latest.homeDraft || latest.itemDraftKeys.length > 0) {
      botsStore.pushToast({
        message: zh ? '请先保存或清空未保存的草稿后再删除队友' : 'Save or clear unsaved drafts before deleting this bot.',
        tone: 'error',
      });
      return;
    }

    setBusy(true);
    try {
      const result = await botsStore.deleteBot(bot.id);
      const pathText = result.folderPath || bot.homePath;
      botsStore.pushToast({
        message: pathText
          ? (zh ? `已移除「${bot.name}」，文件夹保留在 ${pathText}` : `Removed "${bot.name}". Folder kept at ${pathText}`)
          : (zh ? `已移除「${bot.name}」` : `Removed "${bot.name}"`),
        tone: 'info',
      });
      onClose();
    } catch (err) {
      botsStore.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
      setBusy(false);
    }
  };

  return (
    <ConfirmDialogShell
      open={open}
      danger
      busy={busy}
      confirmDisabled={hasBlockers}
      title={tr('bots.row.deleteTitle', 'Delete {{name}}?', { name: bot.name })}
      description={tr(
        'bots.row.deleteDescription',
        'Its folder, with its soul and memory, stays at {{path}}.',
        { path: bot.homePath || '~/.wisle/bots' },
      )}
      confirmLabel={tr('bots.row.deleteConfirm', 'Delete bot')}
      extra={hasBlockers ? (
        <div className="dsh-bots-pcard dsh-bots-pcard-warn" role="alert">
          <div className="dsh-bots-row-left" style={{ fontWeight: 600 }}>
            <IconAlertTriangle size={14} className="dsh-bots-text-warn" />
            <span>{zh ? '存在未保存的草稿，已阻止删除' : 'Unsaved drafts detected — delete blocked'}</span>
          </div>
          <ul className="dsh-bots-draft-blocker-list">
            {blockers.soulDirty && (
              <li>{zh ? '人设与指令存在未保存或冲突的修改' : 'Instructions have unsaved or conflicted edits'}</li>
            )}
            {blockers.homeDraft && (
              <li>{zh ? '主对话输入框存在未发送草稿' : 'Home Chat has an unsaved message draft'}</li>
            )}
            {blockers.itemDraftKeys.length > 0 && (
              <li>
                {zh
                  ? `工作项评论区存在 ${blockers.itemDraftKeys.length} 份未发送草稿`
                  : `${blockers.itemDraftKeys.length} unsent work item comment ${blockers.itemDraftKeys.length === 1 ? 'draft' : 'drafts'}`}
              </li>
            )}
          </ul>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {blockers.soulDirty && (
              <button
                type="button"
                className="dsh-bots-pbtn dsh-bots-pbtn-xs"
                onClick={() => {
                  onClose();
                  botsStore.openBotSettings(bot.id, { host: 'panel', page: 'soul' });
                }}
              >
                {zh ? '前往保存人设与指令' : 'Go to Instructions'}
              </button>
            )}
            {blockers.homeDraft && (
              <button
                type="button"
                className="dsh-bots-pbtn dsh-bots-pbtn-xs"
                onClick={() => {
                  onClose();
                  void botsStore.openBotHome(bot.id).finally(() => {
                    scheduleFocusMainChatComposer(bot.id, homeSessionIds);
                  });
                  scheduleFocusMainChatComposer(bot.id, homeSessionIds);
                }}
              >
                {zh ? '打开主对话' : 'Open Home Chat'}
              </button>
            )}
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-ghost"
              onClick={() => {
                clearLocalDraftsForBot(bot.id, homeSessionIds, blockers.itemDraftKeys);
                const remaining = detectUnsavedDraftsForBot(bot.id, homeSessionIds);
                setBlockers(remaining);
                if (remaining.soulDirty || remaining.homeDraft || remaining.itemDraftKeys.length > 0) {
                  botsStore.pushToast({
                    message: zh
                      ? '未能清空全部草稿，请打开主对话手动清空或等待当前发送完成'
                      : 'Could not clear all drafts. Open Home Chat to clear them manually or wait for sending to finish.',
                    tone: 'error',
                  });
                }
              }}
            >
              {zh ? '放弃这些本地草稿' : 'Discard local drafts'}
            </button>
          </div>
        </div>
      ) : undefined}
      onCancel={onClose}
      onConfirm={() => void handleConfirm()}
    />
  );
}

export function NewHomeChatConfirmDialog({
  open,
  botId,
  onClose,
}: {
  open: boolean;
  botId?: string;
  onClose: () => void;
}) {
  const { tr } = useBotsLocale();
  const bot = useBotById(botId);
  const [dontAsk, setDontAsk] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setDontAsk(false);
      setBusy(false);
    }
  }, [open]);

  if (!bot) {
    return null;
  }

  const handleConfirm = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      await botsStore.resetBotHomeChat(bot.id, { skipConfirm: true, dontAskAgain: dontAsk });
      onClose();
    } catch (err) {
      botsStore.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
      setBusy(false);
    }
  };

  return (
    <ConfirmDialogShell
      open={open}
      busy={busy}
      title={tr('bots.newHomeChat.title', 'Start a new Home Chat?')}
      description={tr(
        'bots.newHomeChat.description',
        'Its soul and memory stay; this conversation moves to history.',
      )}
      confirmLabel={tr('bots.newHomeChat.confirm', 'New Home Chat')}
      extra={
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 12.5, cursor: 'pointer', marginTop: 2 }}>
          <input
            type="checkbox"
            checked={dontAsk}
            onChange={(e) => setDontAsk(e.target.checked)}
          />
          <span>{tr('bots.newHomeChat.dontAskAgain', "Don't ask again")}</span>
        </label>
      }
      onCancel={onClose}
      onConfirm={() => void handleConfirm()}
    />
  );
}

export function DeleteGroupConfirmDialog({
  open,
  groupId,
  onClose,
}: {
  open: boolean;
  groupId?: string;
  onClose: () => void;
}) {
  const { locale } = useBotsLocale();
  const group = useGroupById(groupId);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setBusy(false);
    }
  }, [open, groupId]);

  if (!group) {
    return null;
  }

  const handleConfirm = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      await botsStore.deleteGroup(group.id);
      onClose();
    } catch (err) {
      botsStore.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <ConfirmDialogShell
      open={open}
      danger
      busy={busy}
      title={locale === 'zh-CN' ? `解散鱼群「${group.name}」？` : `Delete group "${group.name}"?`}
      description={locale === 'zh-CN'
        ? '仅解散该群聊，成员大肥鱼队友及其各自的记忆与会话均不受影响。'
        : 'Only this group chat is deleted. Member bots and their own memories stay intact.'}
      confirmLabel={locale === 'zh-CN' ? '解散鱼群' : 'Delete group'}
      onCancel={onClose}
      onConfirm={() => void handleConfirm()}
    />
  );
}

export function BotsToastHost() {
  const toasts = useBotsState((s) => s.toasts);
  const UiToast = resolveUiToast();

  if (toasts.length === 0 || typeof document === 'undefined') {
    return null;
  }

  if (UiToast) {
    return createPortal(
      <div data-dsh-bots-toast-host="" style={{ display: 'contents' }}>
        {toasts.map((toast) => (
          <UiToast
            key={toast.id}
            text={toast.message}
            tone={toast.tone === 'success' ? 'success' : toast.tone === 'error' ? 'error' : undefined}
            holdMs={4600}
            actions={toast.actionLabel && toast.onAction ? [{
              label: toast.actionLabel,
              onClick: () => {
                toast.onAction?.();
                botsStore.dismissToast(toast.id);
              },
            }] : undefined}
            onDone={() => botsStore.dismissToast(toast.id)}
          />
        ))}
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div className="dsh-bots-toasts" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className="dsh-bots-toast" data-tone={toast.tone ?? 'info'}>
          <span style={{ flex: '1 1 auto' }}>{toast.message}</span>
          {toast.actionLabel && toast.onAction && (
            <button
              type="button"
              className="dsh-bots-toast-action"
              onClick={() => {
                toast.onAction?.();
                botsStore.dismissToast(toast.id);
              }}
            >
              {toast.actionLabel}
            </button>
          )}
        </div>
      ))}
    </div>,
    document.body,
  );
}

/**
 * Unified overlay host for Harness `shell.overlay` slot.
 * Renders whichever bots dialog is active in `botsStore` alongside global toasts.
 */
export function BotsModalHost() {
  const modal = useBotsState((s) => s.modal);
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const close = () => botsStore.closeModal();

  const handleCreateBotFromWorkspace = (workspace: HandToBotWorkspace, prompt: string) => {
    const cleaned = String(workspace.cwd ?? '').replace(/[\\/]+$/, '');
    const fallbackName = cleaned.split(/[\\/]/).filter(Boolean).at(-1) || cleaned || 'Workspace';
    const workspaceName = workspace.name?.trim() || fallbackName;
    const trimmedPrompt = prompt.trim();
    botsStore.openModal({
      kind: 'new-bot',
      draft: {
        initialName: workspaceName,
        initialPurpose: trimmedPrompt || (zh ? `负责维护工作区 ${workspaceName}` : `Maintain workspace ${workspaceName}`),
        takeOverWorkspace: {
          workspaceId: workspace.workspaceId ?? workspace.cwd,
          name: workspaceName,
          watches: workspace.cwd,
          does: trimmedPrompt || undefined,
        },
      },
    });
  };

  return (
    <>
      <NewBotDialog
        open={modal?.kind === 'new-bot'}
        draft={modal?.kind === 'new-bot' ? modal.draft : undefined}
        onClose={close}
      />
      <BotTemplatesDialog
        open={modal?.kind === 'templates'}
        onClose={close}
      />
      <BotGroupDialog
        open={modal?.kind === 'group'}
        groupId={modal?.kind === 'group' ? modal.groupId : undefined}
        onClose={close}
      />
      <BotImportDialog
        open={modal?.kind === 'import'}
        onClose={close}
      />
      <BotShareDialog
        open={modal?.kind === 'share'}
        mode={modal?.kind === 'share' ? modal.mode : 'import'}
        botId={modal?.kind === 'share' && modal.mode === 'export' ? modal.botId : undefined}
        initialJson={modal?.kind === 'share' && modal.mode === 'import' ? modal.initialJson : undefined}
        onClose={close}
      />
      <HandToBotDialog
        open={modal?.kind === 'hand-to-bot'}
        workspace={modal?.kind === 'hand-to-bot' ? modal.workspace : null}
        initialBotId={modal?.kind === 'hand-to-bot' ? modal.initialBotId : null}
        initialPrompt={modal?.kind === 'hand-to-bot' ? modal.initialPrompt : ''}
        onClose={close}
        onCreateNewBot={handleCreateBotFromWorkspace}
        onSuccess={(result) => {
          if (result.botId) {
            void botsStore.refreshBotChatTree(result.botId);
          }
        }}
      />
      <DeleteBotConfirmDialog
        open={modal?.kind === 'confirm-delete-bot'}
        botId={modal?.kind === 'confirm-delete-bot' ? modal.botId : undefined}
        onClose={close}
      />
      <NewHomeChatConfirmDialog
        open={modal?.kind === 'confirm-new-home'}
        botId={modal?.kind === 'confirm-new-home' ? modal.botId : undefined}
        onClose={close}
      />
      <DeleteGroupConfirmDialog
        open={modal?.kind === 'confirm-delete-group'}
        groupId={modal?.kind === 'confirm-delete-group' ? modal.groupId : undefined}
        onClose={close}
      />
      <BotsToastHost />
    </>
  );
}
