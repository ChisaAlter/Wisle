// Bot Settings section for managing authorized non-Git writable directories (`writableDirs`).
// Calls `bots.update` and surfaces backend write-fence rejections (e.g. Git repository paths) inline.

import { useState } from 'react';
import { BOT_LIMITS, normalizeBotWritableDirs } from '../../shared/bot-types.js';
import { botsStore, useBotsLocale } from '../store/bots-store';
import { updateBotWritableDirs, type BotRecord } from '../store/rpc';
import { IconAlertTriangle, IconFolder, IconPlus, IconTrash } from './Icons';
import { Button, InfoTip } from './Primitives';
import { isImeComposing } from './bot-ui-helpers';

export interface BotWritableDirsSectionProps {
  bot: BotRecord;
}

interface DesktopShellPickerWindow {
  shell?: {
    pickWorkspaceDirectory?: (options?: Record<string, unknown>) => Promise<string | null | undefined>;
  };
}

function getDirectoryPicker(): ((options?: Record<string, unknown>) => Promise<string | null | undefined>) | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as unknown as DesktopShellPickerWindow).shell?.pickWorkspaceDirectory;
  return typeof candidate === 'function' ? candidate : null;
}

function pathMatchesExisting(existing: string[], target: string): boolean {
  const clean = target.trim();
  const isWinLike = /^[a-zA-Z]:[/\\]/.test(clean);
  if (!isWinLike) return existing.includes(clean);
  const lower = clean.toLowerCase();
  return existing.some((item) => item.trim().toLowerCase() === lower);
}

export function BotWritableDirsSection({ bot }: BotWritableDirsSectionProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const dirs = normalizeBotWritableDirs(bot.writableDirs);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picker = getDirectoryPicker();

  const persistDirs = async (nextDirs: string[], clearDraft = false) => {
    setBusy(true);
    setError(null);
    try {
      const updated = await updateBotWritableDirs(bot.id, nextDirs);
      const persistedDirs = Array.isArray(updated?.writableDirs)
        ? normalizeBotWritableDirs(updated.writableDirs)
        : nextDirs;
      botsStore.applyBotPatchLocal(bot.id, {
        ...(updated && typeof updated === 'object' ? updated : {}),
        writableDirs: persistedDirs,
      });
      if (clearDraft) {
        setDraft('');
      }
      botsStore.pushToast({
        message: tr('settings.bots.writableDirs.saved', 'Authorized folders updated'),
        tone: 'success',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  const handleAddPath = async (rawPath: string, clearDraft: boolean) => {
    const clean = rawPath.trim();
    if (!clean || busy) return;
    if (pathMatchesExisting(dirs, clean)) {
      setError(tr('settings.bots.writableDirs.duplicate', 'This folder is already authorized.'));
      return;
    }
    if (dirs.length >= BOT_LIMITS.maxWritableDirs) {
      setError(
        tr('settings.bots.writableDirs.limit', `At most ${BOT_LIMITS.maxWritableDirs} authorized folders are allowed.`, {
          max: BOT_LIMITS.maxWritableDirs,
        }),
      );
      return;
    }
    await persistDirs([...dirs, clean], clearDraft);
  };

  const handleBrowse = async () => {
    if (!picker || busy) return;
    setError(null);
    try {
      const picked = await picker({
        title: tr('settings.bots.writableDirs.title', 'Authorized non-Git folders'),
      });
      if (typeof picked === 'string' && picked.trim()) {
        await handleAddPath(picked, false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemove = async (target: string) => {
    if (busy) return;
    await persistDirs(dirs.filter((entry) => entry !== target), false);
  };

  return (
    <div className="dsh-bots-pcard" style={{ gap: 8 }} data-dsh-bots-writable-dirs={bot.id}>
      <div className="dsh-bots-row">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
          <IconFolder size={13} />
          <span>{tr('settings.bots.writableDirs.title', 'External writable folders')}</span>
          <InfoTip
            subject={tr('settings.bots.writableDirs.title', 'External writable folders')}
            content={tr('settings.bots.writableDirs.descriptionInfo', 'Allow this teammate to read and write files directly in selected external folders.\n• Non-Git folders only; Git repositories can’t be edited directly and still use isolated worktrees for review before merging.\n• For safety, system, credential, and Wisle internal data folders are blocked.\n• Removing a folder revokes direct write access without deleting existing files.')}
          />
        </span>
        <span className="dsh-bots-muted">
          {dirs.length} / {BOT_LIMITS.maxWritableDirs}
        </span>
      </div>

      <div className="dsh-bots-row" style={{ gap: 6 }}>
        <input
          type="text"
          className="dsh-bots-pinput"
          data-dsh-bots-writable-dirs-input=""
          aria-label={tr('settings.bots.writableDirs.title', 'Authorized non-Git folders')}
          placeholder={tr('settings.bots.writableDirs.placeholder', 'Enter an absolute non-Git folder path…')}
          value={draft}
          disabled={busy}
          onChange={(e) => {
            setDraft(e.target.value);
            if (error) setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !isImeComposing(e)) {
              e.preventDefault();
              void handleAddPath(draft, true);
            }
          }}
        />
        {picker && (
          <Button
            variant="outline"
            size="sm"
            shape="pill"
            data-dsh-bots-writable-dirs-browse=""
            disabled={busy || dirs.length >= BOT_LIMITS.maxWritableDirs}
            onClick={() => void handleBrowse()}
          >
            <IconFolder size={12} />
            <span>{tr('settings.bots.writableDirs.browse', 'Browse…')}</span>
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          shape="pill"
          data-dsh-bots-writable-dirs-add=""
          disabled={busy || !draft.trim() || dirs.length >= BOT_LIMITS.maxWritableDirs}
          onClick={() => void handleAddPath(draft, true)}
        >
          <IconPlus size={12} />
          <span>{tr('settings.bots.writableDirs.add', 'Add')}</span>
        </Button>
      </div>

      {error && (
        <div
          className="dsh-bots-writable-dir-err"
          role="alert"
          data-dsh-bots-writable-dirs-error=""
        >
          <IconAlertTriangle size={12} style={{ marginTop: 2 }} />
          <span>{error}</span>
        </div>
      )}

      {dirs.length === 0 ? (
        <div className="dsh-bots-muted" data-dsh-bots-writable-dirs-empty="">
          {tr('settings.bots.writableDirs.empty', 'No external non-Git folders authorized yet.')}
        </div>
      ) : (
        <div className="dsh-bots-writable-dir-list">
          {dirs.map((dir) => (
            <div key={dir} className="dsh-bots-writable-dir-row" data-dsh-bots-writable-dir-item={dir}>
              <span
                className="dsh-bots-ellipsis dsh-bots-writable-dir-path"
                title={dir}
              >
                {dir}
              </span>
              <button
                type="button"
                className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-danger"
                data-dsh-bots-writable-dir-remove={dir}
                aria-label={zh ? `移除目录 ${dir}` : `Remove folder ${dir}`}
                disabled={busy}
                onClick={() => void handleRemove(dir)}
              >
                <IconTrash size={11} />
                <span>{tr('settings.bots.writableDirs.remove', 'Remove')}</span>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
