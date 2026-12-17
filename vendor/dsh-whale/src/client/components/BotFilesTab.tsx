// Right-panel Files tab: browse and view/edit files in the bot's Home folder
// (SOUL.md, CREW.md, NOTES.md, AGENTS.md, bot.json, memory/*, reports/*, decisions/*, skills/*)
// with save state & conflict detection.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { botsStore, useBotsLocale } from '../store/bots-store';
import { RPC_METHODS, callBotRpc, type BotRecord } from '../store/rpc';
import { IconFileText, IconFolder, IconRefresh, IconShield } from './Icons';
import { Button, SettingsDirtyBar, SettingsTextarea } from './Primitives';
import { ConfirmDialogShell } from './BotConfirmDialogs';
import { formatBytes, isReadOnlyManagedBotFile } from './bot-ui-helpers';

export interface BotFilesTabProps {
  bot: BotRecord;
}

interface HomeFileEntry {
  name: string;
  path: string;
  kind?: 'file' | 'dir' | 'directory';
  isDirectory?: boolean;
  size?: number;
}

const PINNED_FILES = ['SOUL.md', 'CREW.md', 'NOTES.md', 'AGENTS.md', 'bot.json'];

function normalizeEntries(raw: unknown): HomeFileEntry[] {
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' && Array.isArray((raw as { entries?: unknown[] }).entries)
      ? (raw as { entries: unknown[] }).entries
      : []);
  return list
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => {
      const pathVal = String(item.path ?? item.relPath ?? item.name ?? '');
      const nameVal = String(item.name ?? pathVal.split('/').pop() ?? pathVal);
      const isDir = item.kind === 'dir' || item.kind === 'directory' || item.isDirectory === true;
      return {
        name: nameVal,
        path: pathVal,
        kind: isDir ? 'dir' : 'file',
        isDirectory: isDir,
        size: typeof item.size === 'number' ? item.size : undefined,
      };
    });
}

export function BotFilesTab({ bot }: BotFilesTabProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [subDir, setSubDir] = useState('');
  const [entries, setEntries] = useState<HomeFileEntry[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string>('SOUL.md');
  const [diskContent, setDiskContent] = useState('');
  const [draft, setDraft] = useState('');
  const [loadingFile, setLoadingFile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);
  const [pendingNav, setPendingNav] = useState<
    | { kind: 'file'; path: string }
    | { kind: 'dir'; dir: string }
    | null
  >(null);

  const loadList = useCallback(async (dir: string) => {
    setLoadingList(true);
    try {
      const res = await callBotRpc(RPC_METHODS.FILES_LIST, { botId: bot.id, subDir: dir, dir });
      setEntries(normalizeEntries(res));
    } catch (err) {
      botsStore.pushToast({
        message: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setLoadingList(false);
    }
  }, [bot.id]);

  const loadFile = useCallback(async (relPath: string, checkConflict = false) => {
    if (!relPath) {
      return;
    }
    setLoadingFile(true);
    setConflictMsg(null);
    try {
      const res = await callBotRpc<{ content?: string }>(RPC_METHODS.FILES_READ, {
        botId: bot.id,
        path: relPath,
        relPath,
      });
      const content = typeof res?.content === 'string' ? res.content : '';
      if (checkConflict && draft !== diskContent && content !== diskContent) {
        setConflictMsg(zh ? '磁盘文件已在外部更新，请决定保留草稿或重新加载。' : 'File changed on disk.');
      } else {
        setDiskContent(content);
        setDraft(content);
      }
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setLoadingFile(false);
    }
  }, [bot.id, diskContent, draft, zh]);

  useEffect(() => {
    setSubDir('');
    void loadList('');
    setSelectedPath('SOUL.md');
  }, [bot.id, loadList]);

  useEffect(() => {
    if (selectedPath) {
      void loadFile(selectedPath, false);
    }
  }, [selectedPath, bot.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const sortedEntries = useMemo(() => {
    return [...entries].sort((a, b) => {
      if (Boolean(a.isDirectory) !== Boolean(b.isDirectory)) {
        return a.isDirectory ? -1 : 1;
      }
      const pa = PINNED_FILES.indexOf(a.path);
      const pb = PINNED_FILES.indexOf(b.path);
      if (pa !== -1 || pb !== -1) {
        return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
      }
      return a.name.localeCompare(b.name);
    });
  }, [entries]);

  const isReadOnlyFile = isReadOnlyManagedBotFile(selectedPath);
  const dirty = !isReadOnlyFile && draft !== diskContent;

  const requestSelectFile = (nextPath: string) => {
    if (nextPath === selectedPath) return;
    if (dirty) {
      setPendingNav({ kind: 'file', path: nextPath });
      return;
    }
    setSelectedPath(nextPath);
  };

  const requestOpenDir = (nextDir: string) => {
    if (dirty) {
      setPendingNav({ kind: 'dir', dir: nextDir });
      return;
    }
    setSubDir(nextDir);
    void loadList(nextDir);
  };

  const confirmPendingNav = () => {
    const target = pendingNav;
    setPendingNav(null);
    if (!target) return;
    setDraft(diskContent);
    setConflictMsg(null);
    if (target.kind === 'file') {
      setSelectedPath(target.path);
    } else {
      setSubDir(target.dir);
      void loadList(target.dir);
    }
  };

  const handleSave = async () => {
    if (!selectedPath || saving || isReadOnlyFile) {
      return;
    }
    setSaving(true);
    setConflictMsg(null);
    try {
      await callBotRpc(RPC_METHODS.FILES_WRITE, {
        botId: bot.id,
        path: selectedPath,
        relPath: selectedPath,
        content: draft,
      });
      setDiskContent(draft);
      botsStore.pushToast({ message: `${selectedPath} · ${tr('settings.bots.saved', 'Saved')}`, tone: 'success' });
      void botsStore.refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setConflictMsg(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="dsh-bots-panel-scroll">
      <div className="dsh-bots-files-split">
        <div className="dsh-bots-row">
          <div className="dsh-bots-row-left">
            {subDir && (
              <button
                type="button"
                className="dsh-bots-pbtn dsh-bots-pbtn-xs"
                aria-label={zh ? '返回上级目录' : 'Parent directory'}
                onClick={() => {
                  const parent = subDir.split('/').slice(0, -1).join('/');
                  requestOpenDir(parent);
                }}
              >
                ←
              </button>
            )}
            <span className="dsh-bots-muted dsh-bots-ellipsis" style={{ fontFamily: 'var(--ds-font-family-code)' }}>
              {subDir ? `/${subDir}` : (bot.homePath || '/')}
            </span>
          </div>
          <button
            type="button"
            className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon"
            title={zh ? '刷新目录' : 'Refresh'}
            onClick={() => {
              void loadList(subDir);
              if (selectedPath) {
                void loadFile(selectedPath, true);
              }
            }}
          >
            <IconRefresh size={12} />
          </button>
        </div>

        <div className="dsh-bots-file-list">
          {loadingList && entries.length === 0 ? (
            <div className="dsh-bots-skeleton-list" aria-busy="true" style={{ padding: 6 }}>
              {[0, 1, 2].map((idx) => (
                <div key={idx} className="dsh-bots-skeleton-row">
                  <div className="dsh-bots-skeleton-bar dsh-bots-skeleton-bar-lg" />
                </div>
              ))}
            </div>
          ) : sortedEntries.length === 0 ? (
            <div className="dsh-bots-empty">{zh ? '此目录为空' : 'Empty directory'}</div>
          ) : (
            sortedEntries.map((entry) => {
              const entryReadOnly = !entry.isDirectory && isReadOnlyManagedBotFile(entry.path);
              return (
                <button
                  key={entry.path}
                  type="button"
                  className="dsh-bots-tree-row dsh-bots-file-row"
                  data-active={!entry.isDirectory && entry.path === selectedPath ? 'true' : 'false'}
                  onClick={() => {
                    if (entry.isDirectory) {
                      requestOpenDir(entry.path);
                    } else {
                      requestSelectFile(entry.path);
                    }
                  }}
                >
                  {entry.isDirectory ? <IconFolder size={13} /> : <IconFileText size={13} />}
                  <span className="dsh-bots-ellipsis" style={{ flex: 1, fontFamily: 'var(--ds-font-family-code)', fontSize: 12 }}>
                    {entry.name}
                  </span>
                  {entryReadOnly && (
                    <span className="dsh-bots-badge" title={zh ? '系统受管文件（只读）' : 'System managed (read-only)'}>
                      <IconShield size={10} />
                      <span>{zh ? '只读' : 'Read-only'}</span>
                    </span>
                  )}
                  {entry.size !== undefined && !entry.isDirectory && (
                    <span className="dsh-bots-muted">{formatBytes(entry.size)}</span>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="dsh-bots-file-editor">
          <div className="dsh-bots-row">
            <span style={{ fontFamily: 'var(--ds-font-family-code)', fontSize: 12, fontWeight: 600 }} className="dsh-bots-ellipsis">
              {selectedPath}
            </span>
            {isReadOnlyFile && (
              <span className="dsh-bots-badge">
                <IconShield size={10} />
                <span>{zh ? '受管只读' : 'Managed read-only'}</span>
              </span>
            )}
          </div>

          {isReadOnlyFile && (
            <div className="dsh-bots-muted" role="note" style={{ fontSize: 12, lineHeight: '18px' }}>
              {zh
                ? '此文件由系统自动维护，仅支持只读查看；如需调整队友配置请使用右侧「设置」页。'
                : 'This file is managed by the system and is read-only. Use Settings to configure this bot.'}
            </div>
          )}

          {conflictMsg && (
            <div className="dsh-bots-pcard dsh-bots-pcard-warn" style={{ padding: '7px 9px' }}>
              <div style={{ fontSize: 11.5 }}>{conflictMsg}</div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="dsh-bots-pbtn dsh-bots-pbtn-xs"
                  onClick={() => void loadFile(selectedPath, false)}
                >
                  {zh ? '加载磁盘版本' : 'Reload disk'}
                </button>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={saving}
                  loading={saving}
                  feedback={saving ? tr('settings.bots.saving', 'Saving…') : undefined}
                  onClick={() => void handleSave()}
                >
                  {zh ? '覆盖保存' : 'Overwrite'}
                </Button>
              </div>
            </div>
          )}

          <SettingsTextarea
            mono
            style={{ flex: 1, minHeight: 220 }}
            disabled={loadingFile}
            readOnly={isReadOnlyFile}
            aria-readonly={isReadOnlyFile || undefined}
            value={draft}
            onChange={(e) => {
              if (!isReadOnlyFile) {
                setDraft(e.target.value);
              }
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                if (dirty && !isReadOnlyFile) {
                  void handleSave();
                }
              }
            }}
          />
          <SettingsDirtyBar
            dirty={dirty && !conflictMsg && !isReadOnlyFile}
            busy={saving}
            saveDisabled={loadingFile || isReadOnlyFile}
            message={zh ? `${selectedPath} 有未保存更改` : `Unsaved changes in ${selectedPath}`}
            discardLabel={zh ? '放弃' : 'Discard'}
            saveLabel={zh ? '保存' : 'Save'}
            savingLabel={tr('settings.bots.saving', 'Saving…')}
            onDiscard={() => setDraft(diskContent)}
            onSave={() => void handleSave()}
          />
        </div>
      </div>

      <ConfirmDialogShell
        open={Boolean(pendingNav)}
        danger
        title={zh ? '放弃未保存的更改？' : 'Discard unsaved changes?'}
        description={zh
          ? `「${selectedPath}」有尚未保存的编辑内容。继续切换将丢失这些更改。`
          : `"${selectedPath}" has unsaved edits. Continuing will discard them.`}
        confirmLabel={zh ? '放弃更改并切换' : 'Discard & switch'}
        cancelLabel={zh ? '留在当前文件' : 'Stay'}
        onCancel={() => setPendingNav(null)}
        onConfirm={confirmPendingNav}
      />
    </div>
  );
}
