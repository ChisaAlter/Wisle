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
import type { SubpageProps } from './BotSettingsSubpagesA';
import { IconFileText, IconPlus, IconSearch, IconTrash } from './Icons';
import { Button, InfoTip, SettingsDirtyBar, SettingsSelect, SettingsTextarea } from './Primitives';
import { isImeComposing } from './bot-ui-helpers';

export {
  BotSharingSubpage,
  BotSkillsSubpage,
  BotToolsSubpage,
} from './BotSettingsSubpagesC';

interface MemoryNotesPayload {
  content?: string;
  topicFiles?: string[];
  journalFiles?: string[];
}

export function BotMemorySubpage({ bot }: SubpageProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [diskNotes, setDiskNotes] = useState('');
  const [notesDraft, setNotesDraft] = useState('');
  const [loadingNotes, setLoadingNotes] = useState(true);
  const [savingNotes, setSavingNotes] = useState(false);
  const [extraFiles, setExtraFiles] = useState<string[]>([]);
  const [filePreview, setFilePreview] = useState<{ relPath: string; content: string } | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchScope, setSearchScope] = useState<'all' | 'bot' | 'team' | 'project'>('all');
  const [searchHits, setSearchHits] = useState<BotMemorySearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);

  const loadNotes = useCallback(async () => {
    setLoadingNotes(true);
    try {
      let text = '';
      try {
        const fileRes = await callBotRpc<{ content?: string }>(RPC_METHODS.FILES_READ, {
          botId: bot.id,
          path: 'NOTES.md',
          relPath: 'NOTES.md',
        });
        text = typeof fileRes?.content === 'string' ? fileRes.content : '';
      } catch {
        const listRes = await callBotRpc<MemoryNotesPayload>('bots.memory.list', { botId: bot.id }).catch(() => null);
        text = typeof listRes?.content === 'string' ? listRes.content : '';
      }
      setDiskNotes(text);
      setNotesDraft(text);

      const listRes = await callBotRpc<MemoryNotesPayload>('bots.memory.list', { botId: bot.id }).catch(() => null);
      const topics = Array.isArray(listRes?.topicFiles) ? listRes.topicFiles.map((n) => `memory/${n}`) : [];
      const journals = Array.isArray(listRes?.journalFiles) ? listRes.journalFiles.map((n) => `memory/journal/${n}`) : [];
      setExtraFiles([...journals, ...topics]);
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setLoadingNotes(false);
    }
  }, [bot.id]);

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
      });
      setDiskNotes(notesDraft);
      botsStore.pushToast({ message: `${zh ? '长期笔记' : 'Notes'} · ${tr('settings.bots.saved', 'Saved')}`, tone: 'success' });
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setSavingNotes(false);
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
                ? '记录需要该队友长期记住的偏好、背景和规则（保存在本地 NOTES.md）。\n• 即使对话变长触发历史摘要，这里的内容也会自动重新载入，不会遗忘。'
                : 'Store preferences, background, and rules this teammate should remember long-term (saved in NOTES.md).\n• Even when long conversations are summarized, these notes are reloaded automatically.'}
            />
          </span>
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
                    });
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
      );
      setRequests(Array.isArray(res) ? res.filter((r) => r.status === 'pending') : []);
    } catch (err) {
      console.warn('[dsh-bots] access.list failed', err);
    }
  }, [bot.id]);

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
                      await callBotRpc(RPC_METHODS.ACCESS_DECIDE, { id: req.id, decision: 'granted' });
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
                      await callBotRpc(RPC_METHODS.ACCESS_DECIDE, { id: req.id, decision: 'declined' });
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
