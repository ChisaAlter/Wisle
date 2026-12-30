// Bot Settings Drill-down Subpages B:
// 6. memory (NOTES.md viewer/editor + FTS5 full-text search across NOTES/journal/reports/decisions)
// 7. connectors (embeds BotConnectorsTab)
// 8. who-can-ask (<=200 member allowlist + pending access requests)
// Re-exports BotToolsSubpage, BotSkillsSubpage, BotSharingSubpage from BotSettingsSubpagesC.

import { useCallback, useEffect, useState } from 'react';
import { BOT_IM_CHANNELS, BOT_LIMITS, botSourceLabel } from '../../shared/bot-types.js';
import { botsStore, useBotsLocale } from '../store/bots-store';
import {
  RPC_METHODS,
  callBotRpc,
  searchBotMemory,
  type BotMemorySearchHit,
  type BotRecord,
} from '../store/rpc';
import { BotConnectorsTab } from './BotConnectorsTab';
import { resolveBotRpcOptions, type SubpageProps } from './BotSettingsSubpagesA';
import { IconFileText, IconPlus, IconSearch, IconTrash } from './Icons';
import { Button, InfoTip, SettingsDirtyBar, SettingsSelect, SettingsTextarea } from './Primitives';
import { isImeComposing } from './bot-ui-helpers';

export {
  BotSharingSubpage,
  BotSkillsSubpage,
  BotToolsSubpage,
} from './BotSettingsSubpagesC';

interface MemoryForgottenItem {
  date?: string | null;
  body: string;
  key: string;
}

interface MemoryNotesPayload {
  content?: string;
  topicFiles?: string[];
  journalFiles?: string[];
  forgotten?: MemoryForgottenItem[];
  notesChars?: number;
  notesSoftLimit?: number;
  lockedSections?: string[];
}

export function BotMemorySubpage({ bot }: SubpageProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [diskNotes, setDiskNotes] = useState('');
  const [notesDraft, setNotesDraft] = useState('');
  const [loadingNotes, setLoadingNotes] = useState(true);
  const [savingNotes, setSavingNotes] = useState(false);
  const [slimmingNotes, setSlimmingNotes] = useState(false);
  const [extraFiles, setExtraFiles] = useState<string[]>([]);
  const [forgottenEntries, setForgottenEntries] = useState<MemoryForgottenItem[]>([]);
  const [notesChars, setNotesChars] = useState(0);
  const [notesSoftLimit, setNotesSoftLimit] = useState(12_000);
  const [lockedSections, setLockedSections] = useState<string[]>([]);
  const [restoringKey, setRestoringKey] = useState<string | null>(null);
  const [filePreview, setFilePreview] = useState<{ relPath: string; content: string } | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchScope, setSearchScope] = useState<'all' | 'bot' | 'team' | 'project'>('all');
  const [searchHits, setSearchHits] = useState<BotMemorySearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);

  const loadNotes = useCallback(async () => {
    setLoadingNotes(true);
    try {
      const rpcOpts = resolveBotRpcOptions(bot);
      let text = '';
      try {
        const fileRes = await callBotRpc<{ content?: string }>(RPC_METHODS.FILES_READ, {
          botId: bot.id,
          path: 'NOTES.md',
          relPath: 'NOTES.md',
        }, rpcOpts);
        text = typeof fileRes?.content === 'string' ? fileRes.content : '';
      } catch {
        const listRes = await callBotRpc<MemoryNotesPayload>('bots.memory.list', { botId: bot.id }, rpcOpts).catch(() => null);
        text = typeof listRes?.content === 'string' ? listRes.content : '';
      }
      setDiskNotes(text);
      setNotesDraft(text);

      const listRes = await callBotRpc<MemoryNotesPayload>('bots.memory.list', { botId: bot.id }, rpcOpts).catch(() => null);
      const topics = Array.isArray(listRes?.topicFiles) ? listRes.topicFiles.map((n) => `memory/${n}`) : [];
      const journals = Array.isArray(listRes?.journalFiles) ? listRes.journalFiles.map((n) => `memory/journal/${n}`) : [];
      setExtraFiles([...journals, ...topics]);
      setForgottenEntries(Array.isArray(listRes?.forgotten) ? listRes.forgotten : []);
      setNotesChars(typeof listRes?.notesChars === 'number' ? listRes.notesChars : text.length);
      setNotesSoftLimit(typeof listRes?.notesSoftLimit === 'number' && listRes.notesSoftLimit > 0 ? listRes.notesSoftLimit : 12_000);
      setLockedSections(Array.isArray(listRes?.lockedSections) ? listRes.lockedSections : []);
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setLoadingNotes(false);
    }
  }, [bot.activeHostKind, bot.id, bot.spaceId, bot.target?.targetKey]);

  useEffect(() => {
    void loadNotes();
  }, [loadNotes]);

  const runMemorySearch = async () => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits(null);
      return;
    }
    setSearching(true);
    try {
      const hits = await searchBotMemory({
        botId: bot.id,
        query: q,
        ...(searchScope !== 'all' ? { scope: searchScope } : {}),
        limit: 20,
      });
      setSearchHits(hits);
    } catch (err) {
      console.warn('[dsh-bots] memory.search failed', err);
      setSearchHits([]);
    } finally {
      setSearching(false);
    }
  };

  const saveNotes = async () => {
    if (savingNotes) return;
    setSavingNotes(true);
    try {
      await callBotRpc(RPC_METHODS.FILES_WRITE, {
        botId: bot.id,
        path: 'NOTES.md',
        relPath: 'NOTES.md',
        content: notesDraft,
      }, resolveBotRpcOptions(bot));
      setDiskNotes(notesDraft);
      await loadNotes();
      botsStore.pushToast({ message: `${zh ? '长期笔记' : 'Notes'} · ${tr('settings.bots.saved', 'Saved')}`, tone: 'success' });
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setSavingNotes(false);
    }
  };

  const slimNotesNow = async () => {
    if (slimmingNotes || loadingNotes) return;
    setSlimmingNotes(true);
    try {
      const res = await callBotRpc<{ slimmed?: boolean; archivedCount?: number; reason?: string }>('bots.memory.slim', { botId: bot.id }, resolveBotRpcOptions(bot));
      if (res?.slimmed) {
        botsStore.pushToast({
          message: zh
            ? `已整理归档 ${res.archivedCount ?? 0} 条旧记录，锁定规则完整保留。`
            : `Archived ${res.archivedCount ?? 0} older entries; locked rules preserved.`,
          tone: 'success',
        });
        await loadNotes();
      } else {
        botsStore.pushToast({
          message: zh
            ? '当前笔记在安全容量内，无需瘦身。'
            : 'Notes are within the safe limit; no slimming needed.',
          tone: 'info',
        });
      }
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setSlimmingNotes(false);
    }
  };

  const restoreForgotten = async (entry: MemoryForgottenItem) => {
    if (restoringKey) return;
    setRestoringKey(entry.key);
    try {
      await callBotRpc('bots.memory.unforget', { botId: bot.id, match: entry.key || entry.body }, resolveBotRpcOptions(bot));
      botsStore.pushToast({
        message: zh ? '已允许重新记忆该规则。' : 'Allowed this rule to be learned again.',
        tone: 'info',
      });
      await loadNotes();
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setRestoringKey(null);
    }
  };

  const dirty = notesDraft !== diskNotes;

  return (
    <div className="dsh-bots-psection">
      <div className="dsh-bots-row">
        <input
          type="text"
          className="dsh-bots-pinput"
          placeholder={zh ? '全文检索记忆…' : 'Search memory & notes…'}
          value={searchQuery}
          onChange={(e) => {
            setSearchQuery(e.target.value);
            if (!e.target.value.trim()) setSearchHits(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !isImeComposing(e)) {
              e.preventDefault();
              void runMemorySearch();
            }
          }}
        />
        <SettingsSelect
          aria-label={zh ? '记忆搜索范围' : 'Memory search range'}
          variant="inline"
          size="sm"
          align="end"
          className="dsh-bots-select-inline"
          fallbackClassName="dsh-bots-pselect dsh-bots-select-inline"
          value={searchScope}
          options={[
            { id: 'all', label: zh ? '全部' : 'All' },
            { id: 'bot', label: zh ? '队友' : 'Teammate' },
            { id: 'team', label: zh ? '团队' : 'Team' },
            { id: 'project', label: zh ? '项目' : 'Project' },
          ]}
          onChange={(next) => setSearchScope(next as 'all' | 'bot' | 'team' | 'project')}
        />
        <Button
          variant="outline"
          size="sm"
          shape="pill"
          disabled={!searchQuery.trim() || searching}
          onClick={() => void runMemorySearch()}
        >
          <IconSearch size={12} />
          <span>{searching ? (zh ? '检索中' : '…') : (zh ? '检索' : 'Search')}</span>
        </Button>
      </div>

      {searchHits !== null && (
        <div className="dsh-bots-pcard" data-dsh-bots-memory-search-results="">
          <div className="dsh-bots-row">
            <span className="dsh-bots-section-title">
              {zh ? `检索结果（${searchHits.length}）` : `Search results (${searchHits.length})`}
            </span>
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs"
              onClick={() => {
                setSearchQuery('');
                setSearchHits(null);
              }}
            >
              {zh ? '清除' : 'Clear'}
            </button>
          </div>
          {searchHits.length === 0 ? (
            <div className="dsh-bots-muted">{zh ? '没有找到匹配的记忆条目。' : 'No matching memories.'}</div>
          ) : (
            searchHits.map((hit, idx) => (
              <div key={hit.entryId ?? idx} className="dsh-bots-timeline-entry">
                <div className="dsh-bots-row">
                  <span className="dsh-bots-badge">{hit.scope || 'bot'}</span>
                  <span className="dsh-bots-muted">{[hit.factDate, hit.sourceFile].filter(Boolean).join(' · ')}</span>
                </div>
                <div style={{ fontSize: 12.5, lineHeight: '19px' }}>{hit.body}</div>
              </div>
            ))
          )}
        </div>
      )}

      <div className="dsh-bots-psection">
        <div className="dsh-bots-row">
          <span className="dsh-bots-section-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <span>{zh ? '长期笔记' : 'Notes'}</span>
            <InfoTip
              subject={zh ? '长期笔记' : 'Notes'}
              content={zh
                ? '记录需要该队友长期记住的偏好、背景和规则（保存在本地 NOTES.md）。\n• 即使对话变长触发历史摘要，这里的内容也会自动重新载入，不会遗忘。\n• 「## 禁止事项」「## Never」「## 约定」章节在自动整理时会按原样锁定保留。'
                : 'Store preferences, background, and rules this teammate should remember long-term (saved in NOTES.md).\n• Even when long conversations are summarized, these notes are reloaded automatically.\n• Locked sections (## Never / ## 禁止事项 / ## 约定) are preserved byte-for-byte during auto-slimming.'}
            />
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className="dsh-bots-badge" data-dsh-bots-memory-capacity="">
              {notesChars} / {notesSoftLimit}
            </span>
            {lockedSections.length > 0 && (
              <span className="dsh-bots-badge" data-dsh-bots-memory-locked="">
                {zh ? `锁定 ${lockedSections.length} 节` : `${lockedSections.length} locked`}
              </span>
            )}
            <Button
              variant="outline"
              size="sm"
              shape="pill"
              disabled={loadingNotes || slimmingNotes || dirty}
              data-dsh-bots-memory-slim=""
              onClick={() => void slimNotesNow()}
            >
              <span>{slimmingNotes ? (zh ? '整理中…' : 'Slimming…') : (zh ? '整理瘦身' : 'Slim')}</span>
            </Button>
          </div>
        </div>
        <SettingsTextarea
          mono
          style={{ minHeight: 240 }}
          disabled={loadingNotes}
          placeholder={tr('settings.bots.memoryEmpty', 'No notes saved yet.')}
          value={notesDraft}
          onChange={(e) => setNotesDraft(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
              e.preventDefault();
              if (dirty) void saveNotes();
            }
          }}
        />
        <SettingsDirtyBar
          dirty={dirty}
          busy={savingNotes}
          saveDisabled={loadingNotes}
          message={zh ? '长期笔记有未保存更改' : 'Unsaved changes in notes'}
          discardLabel={zh ? '放弃' : 'Discard'}
          saveLabel={savingNotes ? tr('settings.bots.saving', 'Saving…') : (zh ? '保存' : 'Save')}
          onDiscard={() => setNotesDraft(diskNotes)}
          onSave={() => void saveNotes()}
        />
      </div>

      {forgottenEntries.length > 0 && (
        <div className="dsh-bots-pcard" data-dsh-bots-memory-forgotten="">
          <div className="dsh-bots-row">
            <span className="dsh-bots-section-title">
              {zh ? `已遗忘规则（${forgottenEntries.length}）` : `Forgotten rules (${forgottenEntries.length})`}
            </span>
            <span className="dsh-bots-muted" style={{ fontSize: 11.5 }}>
              {zh ? '删除后不会在后续对话中被自动重新记回' : 'Deleted rules will not be re-added automatically'}
            </span>
          </div>
          {forgottenEntries.map((entry) => (
            <div key={entry.key} className="dsh-bots-row" style={{ gap: 8 }}>
              <span style={{ fontSize: 12, lineHeight: '18px', minWidth: 0, overflowWrap: 'anywhere' }}>
                {entry.date ? `[${entry.date}] ` : ''}{entry.body}
              </span>
              <Button
                variant="outline"
                size="sm"
                shape="pill"
                disabled={restoringKey !== null}
                onClick={() => void restoreForgotten(entry)}
              >
                <span>{restoringKey === entry.key ? (zh ? '恢复中…' : '…') : (zh ? '允许重新记忆' : 'Restore')}</span>
              </Button>
            </div>
          ))}
        </div>
      )}

      {extraFiles.length > 0 && (
        <div className="dsh-bots-psection" style={{ marginTop: 6 }}>
          <span className="dsh-bots-section-title">{zh ? '工作日志与历史归档' : 'Journals & archives'}</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
            {extraFiles.map((relPath) => (
              <Button
                key={relPath}
                variant="outline"
                size="sm"
                shape="pill"
                onClick={async () => {
                  try {
                    const res = await callBotRpc<{ content?: string }>(RPC_METHODS.FILES_READ, {
                      botId: bot.id,
                      path: relPath,
                      relPath,
                    }, resolveBotRpcOptions(bot));
                    setFilePreview({ relPath, content: res?.content ?? '' });
                  } catch (err) {
                    botsStore.pushToast({
                      message: err instanceof Error ? err.message : String(err),
                      tone: 'error',
                    });
                  }
                }}
              >
                <IconFileText size={11} />
                <span>{relPath}</span>
              </Button>
            ))}
          </div>
          {filePreview && (
            <div className="dsh-bots-pcard">
              <div className="dsh-bots-row">
                <strong style={{ fontFamily: 'var(--ds-font-family-code)', fontSize: 12 }}>{filePreview.relPath}</strong>
                <Button variant="ghost" size="sm" shape="pill" onClick={() => setFilePreview(null)}>
                  {zh ? '关闭' : 'Close'}
                </Button>
              </div>
              <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 11.5, maxHeight: 180, overflowY: 'auto' }}>
                {filePreview.content}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function BotConnectorsSubpage({ bot }: SubpageProps) {
  return <BotConnectorsTab bot={bot} embedded />;
}

interface MemberItem {
  id: string;
  name?: string;
  source?: string;
}

export function BotWhoCanAskSubpage({ bot }: SubpageProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const members = ((bot as BotRecord & { members?: MemberItem[] }).members ?? []);
  const [requests, setRequests] = useState<Array<{ id: string; requesterId: string; requesterName?: string; source?: string; status: string }>>([]);
  const [decidingReq, setDecidingReq] = useState<string | null>(null);
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [newSource, setNewSource] = useState('feishu');

  const loadRequests = useCallback(async () => {
    try {
      const res = await callBotRpc<Array<{ id: string; requesterId: string; requesterName?: string; source?: string; status: string }>>(
        RPC_METHODS.ACCESS_LIST,
        { botId: bot.id, status: 'pending' },
        resolveBotRpcOptions(bot),
      );
      setRequests(Array.isArray(res) ? res.filter((r) => r.status === 'pending') : []);
    } catch (err) {
      console.warn('[dsh-bots] access.list failed', err);
    }
  }, [bot.activeHostKind, bot.id, bot.spaceId, bot.target?.targetKey]);

  useEffect(() => {
    void loadRequests();
  }, [loadRequests]);

  const addMember = async () => {
    const id = newId.trim();
    if (!id || members.length >= BOT_LIMITS.maxMembers) {
      return;
    }
    await botsStore.updateBot(bot.id, {
      addMembers: [{ id, name: newName.trim() || id, source: newSource }],
    } as Partial<BotRecord>);
    setNewId('');
    setNewName('');
  };

  return (
    <div className="dsh-bots-psection">
      {requests.length > 0 && (
        <div className="dsh-bots-psection">
          <span className="dsh-bots-section-title">
            {zh ? `待审批请求（${requests.length}）` : `Pending requests (${requests.length})`}
          </span>
          {requests.map((req) => (
            <div key={req.id} className="dsh-bots-pcard dsh-bots-pcard-warn">
              <div className="dsh-bots-row">
                <span style={{ fontWeight: 600 }}>{req.requesterName || req.requesterId}</span>
                {req.source && <span className="dsh-bots-badge">{botSourceLabel(req.source, zh)}</span>}
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <Button
                  variant="primary"
                  size="sm"
                  shape="pill"
                  disabled={decidingReq !== null}
                  loading={decidingReq === `${req.id}:granted`}
                  feedback={decidingReq === `${req.id}:granted` ? (zh ? '处理中…' : 'Working…') : undefined}
                  onClick={async () => {
                    if (decidingReq !== null) return;
                    setDecidingReq(`${req.id}:granted`);
                    try {
                      await callBotRpc(RPC_METHODS.ACCESS_DECIDE, {
                        id: req.id,
                        botId: bot.id,
                        decision: 'granted',
                      }, resolveBotRpcOptions(bot));
                      await Promise.all([loadRequests(), botsStore.refresh()]);
                    } catch (err) {
                      botsStore.pushToast({
                        message: err instanceof Error ? err.message : String(err),
                        tone: 'error',
                      });
                    } finally {
                      setDecidingReq(null);
                    }
                  }}
                >
                  {zh ? '批准加入' : 'Approve'}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  shape="pill"
                  disabled={decidingReq !== null}
                  loading={decidingReq === `${req.id}:declined`}
                  feedback={decidingReq === `${req.id}:declined` ? (zh ? '处理中…' : 'Working…') : undefined}
                  onClick={async () => {
                    if (decidingReq !== null) return;
                    setDecidingReq(`${req.id}:declined`);
                    try {
                      await callBotRpc(RPC_METHODS.ACCESS_DECIDE, {
                        id: req.id,
                        botId: bot.id,
                        decision: 'declined',
                      }, resolveBotRpcOptions(bot));
                      await loadRequests();
                    } catch (err) {
                      botsStore.pushToast({
                        message: err instanceof Error ? err.message : String(err),
                        tone: 'error',
                      });
                    } finally {
                      setDecidingReq(null);
                    }
                  }}
                >
                  {zh ? '拒绝' : 'Decline'}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="dsh-bots-pcard" style={{ gap: 7 }}>
        <div className="dsh-bots-row">
          <span style={{ fontWeight: 600 }}>{zh ? '允许提问成员白名单' : 'Allowed members'}</span>
          <span className="dsh-bots-muted">{members.length} / {BOT_LIMITS.maxMembers}</span>
        </div>
        <div className="dsh-bots-who-add-row">
          <SettingsSelect
            aria-label={zh ? '成员渠道来源' : 'Member source'}
            variant="inline"
            size="sm"
            align="start"
            className="dsh-bots-who-channel-select"
            fallbackClassName="dsh-bots-pselect dsh-bots-select-inline dsh-bots-who-channel-select"
            value={newSource}
            options={[...BOT_IM_CHANNELS, 'github', 'linear'].map((src) => ({
              id: src,
              label: botSourceLabel(src, zh),
            }))}
            onChange={(next) => setNewSource(next)}
          />
          <input
            type="text"
            className="dsh-bots-pinput dsh-bots-who-input"
            placeholder={zh ? '成员 ID' : 'Member ID'}
            value={newId}
            onChange={(e) => setNewId(e.target.value)}
          />
          <input
            type="text"
            className="dsh-bots-pinput dsh-bots-who-input"
            placeholder={zh ? '昵称（可选）' : 'Name (optional)'}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
          <Button
            variant="primary"
            size="sm"
            shape="pill"
            aria-label={zh ? '添加成员' : 'Add member'}
            style={{ flex: '0 0 auto' }}
            disabled={!newId.trim() || members.length >= BOT_LIMITS.maxMembers}
            onClick={() => void addMember()}
          >
            <IconPlus size={12} />
          </Button>
        </div>
      </div>

      {members.length === 0 ? (
        <div className="dsh-bots-empty">
          {zh ? '目前仅你本人可向此大肥鱼队友提问。' : 'Only you can ask this bot right now.'}
        </div>
      ) : (
        members.map((m) => (
          <div key={`${m.source ?? 'default'}-${m.id}`} className="dsh-bots-settings-row">
            <div>
              <div style={{ fontWeight: 500 }}>{m.name || m.id}</div>
              <div className="dsh-bots-muted">
                {[m.source ? botSourceLabel(m.source, zh) : '', m.id].filter(Boolean).join(' · ')}
              </div>
            </div>
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-danger"
              onClick={() => void botsStore.updateBot(bot.id, { removeMember: m.id } as Partial<BotRecord>)}
            >
              {zh ? '移除' : 'Remove'}
            </button>
          </div>
        ))
      )}
    </div>
  );
}
