// Bot Settings Drill-down Subpages D (2 new subpages):
// 13. inspector (Read-only Prompt & Active Tools inspection + Historical Snapshot Diff)
// 14. budget (Per-bot daily USD/Token budget, auto-pause on exceed, off-peak-only toggle,
//     today's peak/off-peak cost breakdown & cache hit rate)

import { budgetCost, cachePercent } from './budget-reading';
import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_BOT_BUDGET } from '../../shared/bot-types.js';
import { botsStore, useBotsLocale } from '../store/bots-store';
import {
  diffBotPrompt,
  getBotBudget,
  getBotBudgetUsage,
  inspectBotPrompt,
  setBotBudget,
  type BotBudgetConfig,
  type BotBudgetUsageSummary,
  type BotPromptDiffResult,
  type BotPromptInspectResult,
  type BotPromptToolInfo,
} from '../store/rpc';
import { BotChevron, BotDisclosure } from './BotDisclosure';
import type { SubpageProps } from './BotSettingsSubpagesA';
import {
  IconAlertTriangle,
  IconClock,
  IconEye,
  IconRefresh,
  IconShield,
  IconWrench,
} from './Icons';
import {
  Button,
  Input,
  SettingsDirtyBar,
  SettingsGroup,
  SettingsRow,
  SettingsSelect,
  Switch,
} from './Primitives';

function formatToolEntry(entry: string | BotPromptToolInfo): BotPromptToolInfo {
  if (typeof entry === 'string') {
    return { name: entry };
  }
  return entry;
}

function formatCountdown(ms: number | null | undefined, zh: boolean): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
    return '';
  }
  const remainingMs = ms > 1e12 ? ms - Date.now() : ms;
  if (remainingMs <= 0) {
    return '';
  }
  const totalMin = Math.max(1, Math.round(remainingMs / 60_000));
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours > 0) {
    return zh ? `${hours} 小时 ${mins} 分钟后切换` : `Switches in ${hours}h ${mins}m`;
  }
  return zh ? `${mins} 分钟后切换` : `Switches in ${mins}m`;
}

export function BotInspectorSubpage({ bot }: SubpageProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [data, setData] = useState<BotPromptInspectResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [toolsOpen, setToolsOpen] = useState(true);
  const [promptOpen, setPromptOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [fromIdx, setFromIdx] = useState(1);
  const [toIdx, setToIdx] = useState(0);
  const [diff, setDiff] = useState<BotPromptDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);

  const loadInspect = useCallback(async () => {
    setLoading(true);
    try {
      const res = await inspectBotPrompt(bot.id);
      setData(res);
      const count = res?.snapshots?.length ?? 0;
      if (count >= 2) {
        setFromIdx(1);
        setToIdx(0);
      }
    } catch (err) {
      console.warn('[dsh-bots] prompt.inspect unavailable', err);
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [bot.id]);

  useEffect(() => {
    void loadInspect();
  }, [loadInspect]);

  const loadDiff = useCallback(async (from: number, to: number) => {
    setDiffLoading(true);
    try {
      const res = await diffBotPrompt(bot.id, from, to);
      setDiff(res);
    } catch (err) {
      console.warn('[dsh-bots] prompt.diff unavailable', err);
      setDiff(null);
    } finally {
      setDiffLoading(false);
    }
  }, [bot.id]);

  const latest = data?.latest ?? data?.snapshots?.[0] ?? null;
  const snapshots = data?.snapshots ?? [];
  const rawTools = (latest?.tools?.length ? latest.tools : data?.tools) ?? [];
  const tools = rawTools.map(formatToolEntry);
  const linkedSkills = (latest?.linkedSkills?.length ? latest.linkedSkills : (latest?.skills ?? data?.linkedSkills)) ?? [];
  const promptText = latest?.systemPrompt ?? data?.systemPrompt ?? latest?.promptPreview ?? '';

  return (
    <div className="dsh-bots-psection" data-dsh-bots-subpage="inspector">
      <div className="dsh-bots-row">
        <span className="dsh-bots-section-title">
          <IconEye size={13} />
          <span>{zh ? '指令与可用工具概览' : 'Instructions & tools overview'}</span>
        </span>
        <Button
          variant="outline"
          size="sm"
          shape="pill"
          disabled={loading}
          onClick={() => void loadInspect()}
        >
          <IconRefresh size={11} />
          <span>{loading ? (zh ? '刷新中…' : 'Refreshing…') : (zh ? '刷新' : 'Refresh')}</span>
        </Button>
      </div>

      {!loading && !latest && !promptText && tools.length === 0 ? (
        <div className="dsh-bots-empty">
          {zh
            ? '暂无记录。发消息后将自动记录最近 10 次会话的指令与工具。'
            : 'No records yet. Send a message to capture instructions and tools from the last 10 sessions.'}
        </div>
      ) : (
        <>
          <div className="dsh-bots-pcard">
            <div className="dsh-bots-row">
              <span style={{ fontWeight: 600 }}>{zh ? '最近一次运行记录' : 'Latest run record'}</span>
              {(latest?.at || latest?.timestamp || data?.updatedAt) && (
                <span className="dsh-bots-muted">
                  {new Date(latest?.at ?? latest?.timestamp ?? data?.updatedAt ?? 0).toLocaleString(locale)}
                </span>
              )}
            </div>
            <div className="dsh-bots-decision-meta">
              {latest?.model && (
                <span className="dsh-bots-badge">
                  {[latest.provider, latest.model].filter(Boolean).join('/')}
                </span>
              )}
              {typeof latest?.tokenEstimate === 'number' && (
                <span className="dsh-bots-badge dsh-bots-badge-accent">
                  ~{latest.tokenEstimate} tokens
                </span>
              )}
              {typeof latest?.systemChars === 'number' && (
                <span className="dsh-bots-badge">
                  {zh ? `${latest.systemChars} 字` : `${latest.systemChars} chars`}
                </span>
              )}
              {latest?.hasCrewMd && (
                <span className="dsh-bots-badge dsh-bots-badge-success">{zh ? '含协作规则' : 'Crew guide'}</span>
              )}
              {latest?.hasPlanMd && (
                <span className="dsh-bots-badge dsh-bots-badge-success">{zh ? '含执行计划' : 'Action plan'}</span>
              )}
              <span className="dsh-bots-badge">
                {zh ? `技能 ${linkedSkills.length}` : `${linkedSkills.length} skills`}
              </span>
            </div>
            {linkedSkills.length > 0 && (
              <div className="dsh-bots-muted">
                {zh ? '已加载技能：' : 'Loaded skills:'}
                {linkedSkills.join('、')}
              </div>
            )}
          </div>

          <div className="dsh-bots-pcard">
            <button
              type="button"
              className="dsh-bots-item-group-btn"
              onClick={() => setToolsOpen((prev) => !prev)}
            >
              <BotChevron open={toolsOpen} size={12} />
              <IconWrench size={12} />
              <span>{zh ? '可用工具清单' : 'Available tools'}</span>
              <span className="dsh-bots-badge">{tools.length}</span>
            </button>
            <BotDisclosure open={toolsOpen}>
              {tools.length === 0 ? (
                <div className="dsh-bots-muted">{zh ? '未记录工具列表。' : 'No tools recorded.'}</div>
              ) : (
                <div className="dsh-bots-tool-pills">
                  {tools.map((tool) => (
                    <span key={tool.name} className="dsh-bots-tool-pill">
                      <span className="dsh-bots-tsv-mono">{tool.name}</span>
                      {tool.effect && <span className="dsh-bots-badge">{tool.effect}</span>}
                    </span>
                  ))}
                </div>
              )}
            </BotDisclosure>
          </div>

          <div className="dsh-bots-pcard">
            <button
              type="button"
              className="dsh-bots-item-group-btn"
              onClick={() => setPromptOpen((prev) => !prev)}
            >
              <BotChevron open={promptOpen} size={12} />
              <span>{zh ? '完整指令原文' : 'Full instructions text'}</span>
            </button>
            <BotDisclosure open={promptOpen}>
              <pre className="dsh-bots-code-pre dsh-bots-code-pre-tall">
                {promptText || (zh ? '（暂无正文内容）' : '(No content recorded)')}
              </pre>
            </BotDisclosure>
          </div>

          <div className="dsh-bots-pcard" data-dsh-bots-prompt-diff="">
            <button
              type="button"
              className="dsh-bots-item-group-btn"
              onClick={() => {
                const next = !diffOpen;
                setDiffOpen(next);
                if (next && snapshots.length >= 2 && !diff) {
                  void loadDiff(fromIdx, toIdx);
                }
              }}
            >
              <BotChevron open={diffOpen} size={12} />
              <span>{zh ? '历史指令版本对比' : 'Compare instruction history'}</span>
              <span className="dsh-bots-badge">{snapshots.length}</span>
            </button>
            <BotDisclosure open={diffOpen}>
              {snapshots.length < 2 ? (
                <div className="dsh-bots-muted">
                  {zh ? '至少需要 2 次运行记录才能对比变更。' : 'Need at least 2 records to compare.'}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }}>
                  <div className="dsh-bots-row">
                    <SettingsSelect
                      aria-label={zh ? '较早版本' : 'From record'}
                      variant="inline"
                      size="sm"
                      align="start"
                      fallbackClassName="dsh-bots-pselect"
                      value={String(fromIdx)}
                      options={snapshots.map((snap, idx) => ({
                        id: String(idx),
                        label: `#${idx + 1} ${snap.at || snap.timestamp ? new Date(snap.at ?? snap.timestamp ?? 0).toLocaleTimeString(locale) : ''}`,
                      }))}
                      onChange={(next) => setFromIdx(Number(next))}
                    />
                    <span className="dsh-bots-muted">→</span>
                    <SettingsSelect
                      aria-label={zh ? '较新版本' : 'To record'}
                      variant="inline"
                      size="sm"
                      align="start"
                      fallbackClassName="dsh-bots-pselect"
                      value={String(toIdx)}
                      options={snapshots.map((snap, idx) => ({
                        id: String(idx),
                        label: `#${idx + 1} ${snap.at || snap.timestamp ? new Date(snap.at ?? snap.timestamp ?? 0).toLocaleTimeString(locale) : ''}`,
                      }))}
                      onChange={(next) => setToIdx(Number(next))}
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      shape="pill"
                      disabled={diffLoading}
                      onClick={() => void loadDiff(fromIdx, toIdx)}
                    >
                      {diffLoading ? (zh ? '对比中…' : 'Comparing…') : (zh ? '对比' : 'Compare')}
                    </Button>
                  </div>

                  {diff && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {((diff.addedTools?.length ?? 0) > 0 || (diff.removedTools?.length ?? 0) > 0) && (
                        <div className="dsh-bots-decision-meta">
                          {(diff.addedTools ?? []).map((t) => (
                            <span key={`+t-${t}`} className="dsh-bots-badge dsh-bots-badge-success">+ {t}</span>
                          ))}
                          {(diff.removedTools ?? []).map((t) => (
                            <span key={`-t-${t}`} className="dsh-bots-badge dsh-bots-badge-danger">- {t}</span>
                          ))}
                        </div>
                      )}
                      {(diff.addedLines ?? []).map((line, i) => (
                        <div key={`a-${i}`} className="dsh-bots-diff-add">+ {line}</div>
                      ))}
                      {(diff.removedLines ?? []).map((line, i) => (
                        <div key={`r-${i}`} className="dsh-bots-diff-del">− {line}</div>
                      ))}
                      {diff.diffText && (diff.addedLines?.length ?? 0) === 0 && (diff.removedLines?.length ?? 0) === 0 && (
                        <pre className="dsh-bots-code-pre">{diff.diffText}</pre>
                      )}
                      {diff.changed === false && (
                        <div className="dsh-bots-muted">{zh ? '两次记录内容一致，无差异。' : 'No differences between the two records.'}</div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </BotDisclosure>
          </div>
        </>
      )}
    </div>
  );
}

export function BotBudgetSubpage({ bot }: SubpageProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [usage, setUsage] = useState<BotBudgetUsageSummary | null>(null);
  const [dailyLimitUsd, setDailyLimitUsd] = useState('');
  const [dailyLimitTokens, setDailyLimitTokens] = useState('');
  const [alertThresholdPct, setAlertThresholdPct] = useState(String(DEFAULT_BOT_BUDGET.alertThresholdPct));
  const [baseline, setBaseline] = useState({
    dailyLimitUsd: '',
    dailyLimitTokens: '',
    alertThresholdPct: String(DEFAULT_BOT_BUDGET.alertThresholdPct),
    pauseOnExceed: Boolean(DEFAULT_BOT_BUDGET.pauseOnExceed),
    offPeakOnly: Boolean(DEFAULT_BOT_BUDGET.offPeakOnly),
  });
  const [pauseOnExceed, setPauseOnExceed] = useState<boolean>(DEFAULT_BOT_BUDGET.pauseOnExceed);
  const [offPeakOnly, setOffPeakOnly] = useState<boolean>(DEFAULT_BOT_BUDGET.offPeakOnly);
  const [saving, setSaving] = useState(false);

  const applyBudgetToForm = (cfg: BotBudgetConfig | null | undefined) => {
    const nextUsd = typeof cfg?.dailyLimitUsd === 'number' ? String(cfg.dailyLimitUsd) : '';
    const nextTokens = typeof cfg?.dailyLimitTokens === 'number' ? String(cfg.dailyLimitTokens) : '';
    const nextAlert = String(typeof cfg?.alertThresholdPct === 'number' ? cfg.alertThresholdPct : DEFAULT_BOT_BUDGET.alertThresholdPct);
    const nextPauseOnExceed = cfg?.pauseOnExceed !== false;
    const nextOffPeakOnly = cfg?.offPeakOnly === true;
    setDailyLimitUsd(nextUsd);
    setDailyLimitTokens(nextTokens);
    setAlertThresholdPct(nextAlert);
    setPauseOnExceed(nextPauseOnExceed);
    setOffPeakOnly(nextOffPeakOnly);
    setBaseline({
      dailyLimitUsd: nextUsd,
      dailyLimitTokens: nextTokens,
      alertThresholdPct: nextAlert,
      pauseOnExceed: nextPauseOnExceed,
      offPeakOnly: nextOffPeakOnly,
    });
  };

  const load = useCallback(async () => {
    const [cfgRes, usageRes] = await Promise.allSettled([
      getBotBudget(bot.id),
      getBotBudgetUsage(bot.id),
    ]);
    const usageVal = usageRes.status === 'fulfilled' ? usageRes.value : null;
    setUsage(usageVal);
    const cfgVal = cfgRes.status === 'fulfilled' ? cfgRes.value : null;
    if (cfgVal || usageVal?.budget) {
      applyBudgetToForm(cfgVal ?? usageVal?.budget);
    }
  }, [bot.id]);

  const loadUsage = useCallback(async () => {
    const usageVal = await getBotBudgetUsage(bot.id).catch(() => null);
    setUsage(usageVal);
  }, [bot.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = (
    dailyLimitUsd !== baseline.dailyLimitUsd
    || dailyLimitTokens !== baseline.dailyLimitTokens
    || alertThresholdPct !== baseline.alertThresholdPct
    || pauseOnExceed !== baseline.pauseOnExceed
    || offPeakOnly !== baseline.offPeakOnly
  );

  const handleSave = async () => {
    setSaving(true);
    try {
      const parsedUsd = dailyLimitUsd.trim() === '' ? null : Number(dailyLimitUsd);
      const parsedTokens = dailyLimitTokens.trim() === '' ? null : Math.round(Number(dailyLimitTokens));
      const parsedAlert = Number(alertThresholdPct);
      const patch: Partial<BotBudgetConfig> = {
        dailyLimitUsd: parsedUsd !== null && Number.isFinite(parsedUsd) && parsedUsd >= 0 ? parsedUsd : null,
        dailyLimitTokens: parsedTokens !== null && Number.isFinite(parsedTokens) && parsedTokens >= 0 ? parsedTokens : null,
        alertThresholdPct: Number.isFinite(parsedAlert) ? Math.min(100, Math.max(10, Math.round(parsedAlert))) : 80,
        pauseOnExceed,
        offPeakOnly,
      };
      const saved = await setBotBudget(bot.id, patch);
      if (saved) applyBudgetToForm(saved);
      botsStore.pushToast({ message: zh ? '已保存预算与低峰策略' : 'Budget and off-peak policy saved', tone: 'success' });
      void loadUsage();
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const cacheHitPct = cachePercent(usage);
  const countdownText = formatCountdown(usage?.nextPeakSwitchMs, zh);

  return (
    <div className="dsh-bots-psection" data-dsh-bots-subpage="budget">
      {/* Today's cost, peak/off-peak & cache hit rate */}
      <div className="dsh-bots-pcard">
        <div className="dsh-bots-row">
          <span className="dsh-bots-section-title">
            <IconClock size={13} />
            <span>{zh ? '今日用量与费用（UTC）' : 'Today’s usage and cost (UTC)'}</span>
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {usage?.isOffPeak !== undefined && (
              <span className={`dsh-bots-badge ${usage.isOffPeak ? 'dsh-bots-badge-success' : 'dsh-bots-badge-warn'}`}>
                {usage.isOffPeak ? (zh ? '当前低峰时段' : 'Off-peak') : (zh ? '当前高峰时段' : 'Peak')}
              </span>
            )}
            <Button
              variant="ghost"
              size="sm"
              shape="pill"
              aria-label={zh ? '刷新用量' : 'Refresh usage'}
              title={zh ? '刷新用量' : 'Refresh usage'}
              onClick={() => void loadUsage()}
            >
              <IconRefresh size={11} />
            </Button>
          </div>
        </div>

        <div className="dsh-bots-budget-grid">
          <div className="dsh-bots-budget-metric">
            <span className="dsh-bots-muted">{zh ? '今日总计' : 'Total today'}</span>
            <strong className="dsh-bots-num">{budgetCost(usage, zh)}</strong>
          </div>
          <div className="dsh-bots-budget-metric">
            <span className="dsh-bots-muted">{zh ? '高峰时段费用' : 'Peak-hour cost'}</span>
            <strong className="dsh-bots-num">{budgetCost(usage, zh, 'peakCostUsd')}</strong>
          </div>
          <div className="dsh-bots-budget-metric">
            <span className="dsh-bots-muted">{zh ? '低峰时段费用' : 'Off-peak cost'}</span>
            <strong className="dsh-bots-num">{budgetCost(usage, zh, 'offPeakCostUsd')}</strong>
          </div>
          <div className="dsh-bots-budget-metric">
            <span className="dsh-bots-muted">{zh ? '缓存命中率' : 'Cache hit'}</span>
            <strong className="dsh-bots-num">{cacheHitPct === null ? '—' : cacheHitPct + '%'}</strong>
          </div>
        </div>

        {usage?.totalTokens !== undefined && (
          <div className="dsh-bots-muted">
            {usage.totalTokens.toLocaleString(locale)} tokens
            {usage.costKnown === false || (usage.unknownCostEvents ?? 0) > 0
              ? (zh ? ' · 部分请求没有价格，金额只包含已计价的用量。' : ' · Amounts exclude requests without a price.')
              : ''}
          </div>
        )}

        {countdownText && (
          <div className="dsh-bots-muted">{countdownText}</div>
        )}

        {usage?.exceeded && (
          <div className="dsh-bots-timeline-entry">
            <div className="dsh-bots-row-left">
              <IconAlertTriangle size={13} />
              <span style={{ fontWeight: 600, fontSize: 12 }}>
                {zh ? '已达到今日预算上限' : 'Daily budget limit reached'}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Budget limits & off-peak controls */}
      <div className="dsh-bots-pcard" style={{ gap: 10 }}>
        <div className="dsh-bots-section-title">
          <IconShield size={13} />
          <span>{zh ? '预算与低峰策略' : 'Budget & off-peak'}</span>
        </div>

        <label className="dsh-bots-field">
          <span className="dsh-bots-muted">{zh ? '每日费用上限（美元 $，留空不限）' : 'Daily cost limit (USD $, blank = unlimited)'}</span>
          <Input
            variant="form"
            type="number"
            min="0"
            step="0.1"
            fallbackClassName="dsh-bots-pinput"
            placeholder="5.00"
            value={dailyLimitUsd}
            onChange={(e) => setDailyLimitUsd(e.target.value)}
          />
        </label>

        <label className="dsh-bots-field">
          <span className="dsh-bots-muted">{zh ? '每日 Token 上限（留空不限）' : 'Daily token limit (blank = unlimited)'}</span>
          <Input
            variant="form"
            type="number"
            min="0"
            step="10000"
            fallbackClassName="dsh-bots-pinput"
            placeholder="2000000"
            value={dailyLimitTokens}
            onChange={(e) => setDailyLimitTokens(e.target.value)}
          />
        </label>

        <label className="dsh-bots-field">
          <span className="dsh-bots-muted">{zh ? '预警阈值（%）' : 'Alert threshold (%)'}</span>
          <Input
            variant="form"
            type="number"
            min="10"
            max="100"
            step="5"
            fallbackClassName="dsh-bots-pinput"
            value={alertThresholdPct}
            onChange={(e) => setAlertThresholdPct(e.target.value)}
          />
        </label>

        <SettingsGroup>
          <SettingsRow
            title={zh ? '超额自动暂停' : 'Pause on limit'}
            description={zh ? '超额后暂停自动执行并提醒确认。' : 'Pause background runs and notify on limit.'}
            control={(
              <Switch
                checked={pauseOnExceed}
                label={zh ? '超额后自动暂停' : 'Pause on limit'}
                disabled={saving}
                onChange={(next) => {
                  setPauseOnExceed(next);
                }}
              />
            )}
          />
          <SettingsRow
            title={zh ? '低峰运行后台任务' : 'Off-peak background runs only'}
            info={zh
              ? '开启后，工作日在高峰时段触发的定期巡视等后台任务会自动顺延到低峰时段再运行，帮助节省费用。\n• 不影响你手动发起的即时对话。\n• 关闭后，后台任务按原定计划立即运行，不受峰谷时段限制。'
              : 'When turned on, scheduled sweeps and other background tasks triggered during weekday peak hours are deferred to off-peak hours to help save costs.\n• Manual conversations you start are not affected.\n• When turned off, background tasks run on schedule regardless of peak hours.'}
            control={(
              <Switch
                checked={offPeakOnly}
                label={zh ? '仅在低峰时段执行后台任务' : 'Off-peak background runs only'}
                disabled={saving}
                onChange={(next) => {
                  setOffPeakOnly(next);
                }}
              />
            )}
          />
        </SettingsGroup>
      </div>

      <SettingsDirtyBar
        dirty={dirty}
        busy={saving}
        message={zh ? '预算阈值有未保存更改' : 'Unsaved budget changes'}
        discardLabel={zh ? '放弃' : 'Discard'}
        saveLabel={saving ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存预算策略' : 'Save budget')}
        onDiscard={() => {
          setDailyLimitUsd(baseline.dailyLimitUsd);
          setDailyLimitTokens(baseline.dailyLimitTokens);
          setAlertThresholdPct(baseline.alertThresholdPct);
          setPauseOnExceed(baseline.pauseOnExceed);
          setOffPeakOnly(baseline.offPeakOnly);
        }}
        onSave={() => void handleSave()}
      />
    </div>
  );
}
