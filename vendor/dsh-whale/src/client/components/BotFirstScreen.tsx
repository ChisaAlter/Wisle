// First-run kickoff progress card (3 steps, scan progress, structured error details,
// model switch & retry, edit & resend) AND compact collapsible Fleet Status Card when
// `kickoff.status === 'ready'` (with one-click conversational teammate builder entry).

import { useContext, useEffect, useRef, useState } from 'react';
import {
  botsStore,
  resolveBotAvatarDotState,
  resolveLiveBotNeedsYou,
  useBotsLocale,
  useBotsState,
} from '../store/bots-store';
import { SettingsSelect } from './Primitives';
import { RPC_METHODS, callBotRpc, modelRoute, type BotRecord } from '../store/rpc';
import { BotAvatar } from './BotAvatar';
import { BotFirstScreenSurfaceContext } from './BotConversationChrome';
import { BotChevron, BotDisclosure } from './BotDisclosure';
import { humanizeBotErrorMessage, isImeComposing } from './bot-ui-helpers';
import {
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconEdit,
  IconPlus,
  IconRefresh,
  IconSparkles,
  IconSpinner,
  IconUsers,
  IconX,
} from './Icons';

export interface BotFirstScreenProps {
  bot: BotRecord;
  className?: string;
  onDismiss?: () => void;
}

interface KickoffRetryResponse {
  ok?: boolean;
  error?: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  deduplicated?: boolean;
}

const PREFILL_CHAT_DRAFT_EVENT = 'dsh-bots:prefill-chat-draft';
const STEP_ORDER = ['create', 'start', 'first-message', 'done'] as const;

function stepStateOf(
  currentStep: string,
  targetStep: string,
  status: string,
): 'done' | 'active' | 'error' | 'pending' {
  const curIdx = STEP_ORDER.indexOf(currentStep as (typeof STEP_ORDER)[number]);
  const tgtIdx = STEP_ORDER.indexOf(targetStep as (typeof STEP_ORDER)[number]);
  if (curIdx < 0 || tgtIdx < 0) {
    return 'pending';
  }
  if (curIdx > tgtIdx || status === 'ready') {
    return 'done';
  }
  if (curIdx === tgtIdx) {
    return status === 'failed' ? 'error' : 'active';
  }
  return 'pending';
}

function formatRetryAfterLabel(
  ms: number | null | undefined,
  zh: boolean,
  tr: (key: string, fallback: string, vars?: Record<string, string | number>) => string,
): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
    return null;
  }
  if (ms < 60_000) {
    return tr('bots.firstScreen.retryAfterSoon', 'Resets shortly');
  }
  let duration: string;
  if (ms < 3_600_000) {
    const mins = Math.max(1, Math.round(ms / 60_000));
    duration = zh ? `${mins} 分钟` : `${mins}m`;
  } else if (ms < 86_400_000) {
    const hours = Math.max(1, Math.round(ms / 3_600_000));
    duration = zh ? `${hours} 小时` : `${hours}h`;
  } else {
    const days = Math.max(1, Math.round(ms / 86_400_000));
    duration = zh ? `${days} 天` : `${days}d`;
  }
  return tr('bots.firstScreen.retryAfter', 'Resets in {{duration}}', { duration });
}

function focusMainChatComposer(): void {
  if (typeof document === 'undefined') {
    return;
  }
  const el = document.querySelector<HTMLElement>(
    '[data-dsh-composer] [data-lexical-editor="true"], [data-dsh-composer] textarea, [data-dsh-composer] [contenteditable="true"]',
  );
  el?.focus?.();
}

export function BotFirstScreen({ bot, className, onDismiss }: BotFirstScreenProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const bots = useBotsState((state) => state.bots);
  const needsYouMap = useBotsState((state) => state.needsYou);
  const models = useBotsState((state) => state.models);
  const surface = useContext(BotFirstScreenSurfaceContext);

  const [localCollapsed, setLocalCollapsed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [selectedModel, setSelectedModel] = useState('');
  const [settingsVisited, setSettingsVisited] = useState(false);
  const [retryError, setRetryError] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copiedDetail, setCopiedDetail] = useState(false);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [offerPrompt, setOfferPrompt] = useState('');
  const [creatingOffer, setCreatingOffer] = useState(false);

  const retryingRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  const kickoff = bot.kickoff;
  const attemptKey = `${bot.id}:${kickoff?.attemptId ?? kickoff?.updatedAt ?? ''}`;

  useEffect(() => {
    setRetryError('');
    setSelectedModel('');
    setDetailsOpen(false);
    setCopiedDetail(false);
    setShowModelPicker(false);
    setLocalCollapsed(false);
    retryingRef.current = false;
    setRetrying(false);
  }, [attemptKey]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  if (!kickoff) {
    return null;
  }

  const collapsed = surface ? surface.collapsed : localCollapsed;
  const setCollapsed = surface ? surface.setCollapsed : setLocalCollapsed;

  // Ready state -> compact collapsible Fleet Status Card with one-click conversational teammate builder
  if (kickoff.status === 'ready') {
    const fleetBots = bots.length > 0 ? bots : [bot];
    const activeCount = fleetBots.filter((b) => !b.paused).length;
    const totalNeedsYou = fleetBots.reduce((sum, b) => sum + (needsYouMap[b.id] ?? b.needsYouCount ?? 0), 0);

    const handleQuickCreateTeammate = async () => {
      const purpose = offerPrompt.trim();
      if (!purpose) {
        botsStore.openModal({ kind: 'new-bot' });
        return;
      }
      setCreatingOffer(true);
      try {
        await botsStore.submitCreateOffer({ purpose, fromBotId: bot.id });
        setOfferPrompt('');
        botsStore.pushToast({
          message: tr('bots.firstScreen.proposalCreated', 'Teammate proposal created'),
          tone: 'success',
        });
      } catch {
        botsStore.openModal({ kind: 'new-bot', draft: { initialPurpose: purpose } });
      } finally {
        setCreatingOffer(false);
      }
    };

    return (
      <div
        className={`dsh-bots-first-card dsh-bots-fleet-card ${className ?? ''}`.trim()}
        data-dsh-bots-fleet-card="ready"
      >
        <div className="dsh-bots-row">
          <div className="dsh-bots-row-left dsh-bots-first-header-left">
            <BotAvatar
              botId={bot.id}
              avatar={bot.avatar}
              avatarColor={bot.avatarColor}
              name={bot.name}
              size={32}
              radius={9}
              status={resolveBotAvatarDotState(bot, resolveLiveBotNeedsYou(bot, needsYouMap)) ?? 'idle'}
              paused={bot.paused}
            />
            <div className="dsh-bots-first-meta">
              <div className="dsh-bots-first-ready-title">
                <span className="dsh-bots-first-title">{bot.name}</span>
                <span className="dsh-bots-badge dsh-bots-badge-success">
                  {tr('bots.firstScreen.teamReady', 'Team ready')}
                </span>
              </div>
              <div className="dsh-bots-muted">
                {zh
                  ? `${activeCount}/${fleetBots.length} 位队友在线${totalNeedsYou > 0 ? ` · ${totalNeedsYou} 项待确认` : ''}`
                  : `${activeCount}/${fleetBots.length} teammates online${totalNeedsYou > 0 ? ` · ${totalNeedsYou} need your input` : ''}`}
              </div>
            </div>
          </div>

          <div className="dsh-bots-first-header-actions">
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs"
              onClick={() => botsStore.openTaskDeck(bot.id, { open: true, view: 'overview' })}
            >
              {tr('bots.firstScreen.overview', 'Overview')}
            </button>
            <button
              type="button"
              className="dsh-bots-icon-btn"
              aria-label={collapsed
                ? tr('bots.firstScreen.expandTeam', 'Expand team status')
                : tr('bots.firstScreen.collapseTeam', 'Collapse team status')}
              onClick={() => setCollapsed((prev) => !prev)}
            >
              <BotChevron open={!collapsed} size={14} />
            </button>
            {onDismiss && (
              <button
                type="button"
                className="dsh-bots-icon-btn"
                aria-label={tr('bots.firstScreen.close', 'Close')}
                onClick={onDismiss}
              >
                <IconX size={14} />
              </button>
            )}
          </div>
        </div>

        <BotDisclosure open={!collapsed}>
          <div className="dsh-bots-fleet-body">
            <div className="dsh-bots-fleet-roster">
              {fleetBots.slice(0, 6).map((member) => {
                const count = needsYouMap[member.id] ?? member.needsYouCount ?? 0;
                return (
                  <button
                    key={member.id}
                    type="button"
                    className="dsh-bots-chip"
                    data-active={member.id === bot.id ? 'true' : 'false'}
                    onClick={() => void botsStore.openBotHome(member.id)}
                  >
                    <BotAvatar
                      botId={member.id}
                      avatar={member.avatar}
                      avatarColor={member.avatarColor}
                      name={member.name}
                      size={14}
                      radius={4}
                      paused={member.paused}
                    />
                    <span>{member.name}</span>
                    {count > 0 && <span className="dsh-bots-badge dsh-bots-badge-warn">{count}</span>}
                  </button>
                );
              })}
            </div>

            <div className="dsh-bots-row dsh-bots-first-quick-row">
              <input
                type="text"
                className="dsh-bots-pinput"
                placeholder={tr('bots.firstScreen.quickPlaceholder', 'Describe a role to create a teammate…')}
                value={offerPrompt}
                onChange={(e) => setOfferPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isImeComposing(e)) {
                    e.preventDefault();
                    void handleQuickCreateTeammate();
                  }
                }}
              />
              <button
                type="button"
                className="dsh-bots-pbtn dsh-bots-pbtn-primary"
                data-dsh-bots-quick-teammate=""
                disabled={creatingOffer}
                onClick={() => void handleQuickCreateTeammate()}
              >
                <IconSparkles size={12} />
                <span>
                  {creatingOffer
                    ? tr('bots.firstScreen.creating', 'Creating…')
                    : tr('bots.firstScreen.buildTeammate', 'Build teammate')}
                </span>
              </button>
              <button
                type="button"
                className="dsh-bots-pbtn dsh-bots-pbtn-icon"
                title={tr('bots.firstScreen.newGroup', 'New bot group')}
                aria-label={tr('bots.firstScreen.newGroup', 'New bot group')}
                onClick={() => botsStore.openModal({ kind: 'group' })}
              >
                <IconUsers size={13} />
              </button>
              <button
                type="button"
                className="dsh-bots-pbtn dsh-bots-pbtn-icon"
                title={tr('bots.firstScreen.newFromTemplate', 'New bot from template')}
                aria-label={tr('bots.firstScreen.newFromTemplate', 'New bot from template')}
                onClick={() => botsStore.openModal({ kind: 'templates' })}
              >
                <IconPlus size={13} />
              </button>
            </div>
          </div>
        </BotDisclosure>
      </div>
    );
  }

  const status = kickoff.status ?? 'running';
  const currentStep = kickoff.step ?? 'start';
  const failure = kickoff.failure ?? null;
  const failed = status === 'failed';
  const isBusy = retrying || status === 'running';
  const needsModel = failure === 'model';
  const isQuota = failure === 'quota';
  const isBusyFailure = failure === 'busy';
  const isServiceFailure = failure === 'service';
  const isInterrupted = failure === 'interrupted';

  const rawAgent = bot.agent || bot.model || '';
  const agentName = !rawAgent || rawAgent === 'deepseek-harness'
    ? tr('bots.runtime.local', zh ? 'Wisle 内核' : 'Wisle Core')
    : rawAgent;
  const subtitle = bot.purpose || bot.description || '';

  const errorCode = typeof kickoff.errorCode === 'string' && kickoff.errorCode.trim()
    ? kickoff.errorCode.trim()
    : null;
  const rawErrorMessage = typeof kickoff.errorMessage === 'string' && kickoff.errorMessage.trim()
    ? kickoff.errorMessage.trim()
    : null;
  const errorMessage = rawErrorMessage ? humanizeBotErrorMessage(rawErrorMessage, zh) : null;
  const errorDetail = typeof kickoff.errorDetail === 'string' && kickoff.errorDetail.trim()
    ? kickoff.errorDetail.trim()
    : null;
  const retryAfterLabel = formatRetryAfterLabel(kickoff.retryAfterMs, zh, tr);
  const kickoffPrompt = typeof kickoff.prompt === 'string' && kickoff.prompt.trim()
    ? kickoff.prompt.trim()
    : null;

  const hasDetailSection = Boolean(
    failed && ((errorDetail && errorDetail !== errorMessage) || (errorCode && !errorMessage)),
  );
  const detailPayload = errorDetail
    || [errorCode, errorMessage].filter(Boolean).join(': ');

  const explicitSelected = selectedModel
    ? models.find((m) => m.id === selectedModel)
    : undefined;
  const defaultModel = models.find((m) => m.default);
  const modelForRetry = explicitSelected ?? (needsModel ? defaultModel : undefined);
  const selectValue = needsModel
    ? (explicitSelected?.id ?? defaultModel?.id ?? '')
    : (explicitSelected?.id ?? '');
  const switchingModel = Boolean(explicitSelected);
  const shouldRenderModelSelect = Boolean(
    failed && !isBusyFailure && models.length > 0 && (needsModel || isQuota || showModelPicker),
  );
  const canRevealModelSwitch = Boolean(
    failed && !isBusyFailure && !needsModel && !isQuota && !showModelPicker && models.length > 1,
  );

  const title = !failed
    ? tr('bots.firstScreen.gettingSetUp', 'Setting up')
    : needsModel
      ? tr('bots.firstScreen.titleModel', 'Connect a model to continue')
      : isQuota
        ? tr('bots.firstScreen.titleQuota', 'Model quota reached')
        : tr('bots.firstScreen.titleFailed', 'First message incomplete');

  const hint = needsModel
    ? tr('bots.firstScreen.hintModel', 'Your teammate is saved. Sign in, add a connection, or switch models to continue.')
    : isQuota
      ? tr('bots.firstScreen.hintQuota', 'Your teammate and request are saved. Switch to another model or wait for the quota to reset.')
      : isBusyFailure
        ? tr('bots.firstScreen.hintBusy', 'This conversation has newer activity. Close this notice to check the latest messages.')
        : isServiceFailure
          ? tr('bots.firstScreen.hintService', 'Your teammate is saved. The session service is not ready yet; retry once connected.')
          : isInterrupted
            ? tr('bots.firstScreen.hintInterrupted', 'The first request was interrupted. Retry or continue in this conversation.')
            : tr('bots.firstScreen.hintRequest', 'Your teammate and request are saved. Retry here or switch to another model.');

  const steps = [
    { id: 'create', label: tr('bots.firstScreen.stepCreate', 'Create teammate') },
    { id: 'start', label: tr('bots.firstScreen.stepStart', 'Start {{agent}}', { agent: agentName }) },
    { id: 'first-message', label: tr('bots.firstScreen.stepFirstMessage', 'First message') },
  ];

  const surfaceMode = surface?.mode ?? (failed ? 'dock' : 'overlay');
  const retryButtonLabel = isBusy
    ? tr('bots.firstScreen.retrying', 'Retrying…')
    : switchingModel
      ? tr('bots.firstScreen.switchAndRetry', 'Switch model & retry')
      : needsModel
        ? tr('bots.firstScreen.continueRequest', 'Continue request')
        : tr('bots.firstScreen.retry', 'Retry');

  const handleRetry = async () => {
    if (retryingRef.current || status === 'running') {
      return;
    }
    retryingRef.current = true;
    setRetrying(true);
    setRetryError('');
    try {
      const result = await callBotRpc<KickoffRetryResponse>(RPC_METHODS.KICKOFF_RETRY, {
        botId: bot.id,
        sessionId: bot.chatSessionId ?? bot.homeSessionId,
        attemptId: kickoff.attemptId,
        ...(modelForRetry && (modelForRetry.provider || modelForRetry.id.includes('/'))
          ? { model: modelRoute(modelForRetry) }
          : {}),
      });
      if (result && result.ok === false) {
        if (result.error === 'kickoff_changed') {
          setRetryError(
            tr('bots.firstScreen.errorChanged', 'The home conversation changed. Return to the current one.'),
          );
        } else {
          const fallbackMsg = tr(
            'bots.firstScreen.errorUnreachable',
            'Unable to reach this teammate. Please try again.',
          );
          const msg = (typeof result.errorMessage === 'string' && result.errorMessage.trim())
            || (typeof result.error === 'string' && result.error.trim() && result.error !== 'request'
              ? result.error.trim()
              : '')
            || fallbackMsg;
          setRetryError(humanizeBotErrorMessage(msg, zh));
        }
      }
      await botsStore.refresh();
    } catch (err) {
      const msg = err instanceof Error && err.message.trim()
        ? err.message.trim()
        : tr('bots.firstScreen.errorUnreachable', 'Unable to reach this teammate. Please try again.');
      setRetryError(humanizeBotErrorMessage(msg, zh));
    } finally {
      retryingRef.current = false;
      setRetrying(false);
    }
  };

  const handleEditAndResend = () => {
    if (!kickoffPrompt) {
      return;
    }
    if (typeof window !== 'undefined') {
      try {
        window.sessionStorage?.setItem(`dsh-bots.prefillDraft:${bot.id}`, kickoffPrompt);
      } catch {
        // Ignore sessionStorage errors in restricted environments.
      }
      window.dispatchEvent(new CustomEvent(PREFILL_CHAT_DRAFT_EVENT, {
        detail: {
          botId: bot.id,
          sessionId: bot.chatSessionId ?? bot.homeSessionId ?? null,
          text: kickoffPrompt,
        },
      }));
      window.setTimeout(focusMainChatComposer, 0);
    }
    if (onDismiss) {
      onDismiss();
    } else {
      setCollapsed(true);
    }
  };

  const handleCopyDetail = () => {
    if (!detailPayload) {
      return;
    }
    void botsStore.copyToClipboard(detailPayload).then((ok) => {
      if (!ok) {
        botsStore.pushToast({
          message: zh ? '复制失败，请手动复制。' : 'Couldn’t copy. Copy it manually.',
          tone: 'error',
        });
        return;
      }
      setCopiedDetail(true);
      if (typeof window !== 'undefined') {
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedDetail(false);
        }, 2000);
      }
    });
  };

  const headerSubtitle = collapsed
    ? (errorMessage || retryAfterLabel || subtitle)
    : subtitle;

  const isPrimaryConfigure = (needsModel && !settingsVisited && !switchingModel)
    || (isQuota && !switchingModel && !settingsVisited);
  const retryVariant = isPrimaryConfigure ? undefined : 'primary';
  const configureVariant = isPrimaryConfigure ? 'primary' : undefined;

  return (
    <div
      className={`dsh-bots-first-card ${className ?? ''}`.trim()}
      data-dsh-bots-first={status}
      data-dsh-bots-first-failure={failure ?? undefined}
      data-surface={surfaceMode}
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      <div className="dsh-bots-first-header">
        <BotAvatar
          botId={bot.id}
          avatar={bot.avatar}
          avatarColor={bot.avatarColor}
          name={bot.name}
          size={collapsed ? 24 : 32}
          radius={collapsed ? 7 : 9}
        />
        <div className="dsh-bots-first-meta">
          <div className="dsh-bots-first-title-row">
            {failed && (
              <IconAlertTriangle
                size={14}
                className="dsh-bots-first-title-icon"
                aria-hidden="true"
              />
            )}
            <span className="dsh-bots-first-title">{title}</span>
            {failed && errorCode && collapsed && (
              <span className="dsh-bots-first-code-pill">{errorCode}</span>
            )}
          </div>
          {headerSubtitle && (
            <div className="dsh-bots-first-subtitle" title={headerSubtitle}>
              {headerSubtitle}
            </div>
          )}
        </div>
        <div className="dsh-bots-first-header-actions">
          {collapsed && failed && !isBusyFailure && (
            <button
              type="button"
              className="dsh-bots-btn"
              data-size="sm"
              data-variant="primary"
              data-dsh-bots-first-quick-retry=""
              disabled={isBusy}
              aria-busy={isBusy || undefined}
              onClick={() => void handleRetry()}
            >
              <IconRefresh size={12} className={isBusy ? 'dsh-bots-spin' : undefined} />
              <span>{retryButtonLabel}</span>
            </button>
          )}
          {collapsed && failed && isBusyFailure && onDismiss && (
            <button
              type="button"
              className="dsh-bots-btn"
              data-size="sm"
              data-variant="primary"
              onClick={onDismiss}
            >
              {tr('bots.firstScreen.viewLatest', 'View latest messages')}
            </button>
          )}
          {collapsed && !failed && (
            <IconSpinner size={13} className="dsh-bots-first-step-active-icon" aria-hidden="true" />
          )}
          <button
            type="button"
            className="dsh-bots-icon-btn"
            aria-expanded={!collapsed}
            aria-label={collapsed
              ? tr('bots.firstScreen.expand', 'Expand')
              : tr('bots.firstScreen.collapse', 'Collapse')}
            title={collapsed
              ? tr('bots.firstScreen.expand', 'Expand')
              : tr('bots.firstScreen.collapse', 'Collapse')}
            onClick={() => setCollapsed((prev) => !prev)}
          >
            <BotChevron open={!collapsed} size={15} />
          </button>
          {onDismiss && (
            <button
              type="button"
              className="dsh-bots-icon-btn"
              aria-label={tr('bots.firstScreen.close', 'Close')}
              title={tr('bots.firstScreen.close', 'Close')}
              onClick={onDismiss}
            >
              <IconX size={14} />
            </button>
          )}
        </div>
      </div>

      <BotDisclosure open={!collapsed}>
        <div className="dsh-bots-first-body">
          <div className="dsh-bots-first-steps" data-layout={surfaceMode === 'dock' ? 'inline' : 'stack'}>
            {steps.map((step) => {
              const state = stepStateOf(currentStep, step.id, status);
              return (
                <div key={step.id} className="dsh-bots-first-step" data-state={state}>
                  <span className="dsh-bots-first-step-icon" aria-hidden="true">
                    {state === 'done' ? (
                      <IconCheck size={14} className="dsh-bots-first-step-done-icon" />
                    ) : state === 'error' ? (
                      <IconAlertTriangle size={14} className="dsh-bots-first-step-error-icon" />
                    ) : state === 'active' ? (
                      <IconSpinner size={13} className="dsh-bots-first-step-active-icon" />
                    ) : (
                      <span className="dsh-bots-first-step-dot" />
                    )}
                  </span>
                  <span className="dsh-bots-first-step-label">{step.label}</span>
                </div>
              );
            })}
          </div>

          {(kickoff.scanItems?.length ?? 0) > 0 && (
            <div className="dsh-bots-first-scan-list">
              {kickoff.scanItems?.map((item, idx) => (
                <div key={item.id ?? idx} className="dsh-bots-first-scan-item">
                  {item.done
                    ? <IconCheck size={12} className="dsh-bots-first-step-done-icon" />
                    : <IconSpinner size={11} />}
                  <span>{item.label}</span>
                  {item.detail && <span className="dsh-bots-first-scan-detail">· {item.detail}</span>}
                </div>
              ))}
            </div>
          )}

          {failed && (
            <div className="dsh-bots-first-failure">
              {(errorMessage || errorCode || retryAfterLabel) ? (
                <div className="dsh-bots-first-error-box" role="alert">
                  <div className="dsh-bots-first-error-main">
                    <span className="dsh-bots-first-error-summary">
                      {errorMessage || hint}
                    </span>
                    {(errorCode || retryAfterLabel) && (
                      <div className="dsh-bots-first-error-meta">
                        {errorCode && (
                          <span className="dsh-bots-first-code-pill" data-dsh-bots-first-error-code="">
                            {errorCode}
                          </span>
                        )}
                        {retryAfterLabel && (
                          <span className="dsh-bots-first-reset-pill" data-dsh-bots-first-retry-after="">
                            {retryAfterLabel}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {hasDetailSection && (
                    <div className="dsh-bots-first-detail-wrap">
                      <div className="dsh-bots-first-detail-bar">
                        <button
                          type="button"
                          className="dsh-bots-first-detail-toggle"
                          aria-expanded={detailsOpen}
                          data-dsh-bots-first-details-toggle=""
                          onClick={() => setDetailsOpen((prev) => !prev)}
                        >
                          <BotChevron open={detailsOpen} size={12} />
                          <span>
                            {detailsOpen
                              ? tr('bots.firstScreen.detailsHide', 'Hide details')
                              : tr('bots.firstScreen.detailsShow', 'Technical details')}
                          </span>
                        </button>
                        {detailsOpen && (
                          <button
                            type="button"
                            className="dsh-bots-first-detail-copy"
                            data-dsh-bots-first-copy-detail=""
                            onClick={handleCopyDetail}
                          >
                            {copiedDetail ? <IconCheck size={11} /> : <IconCopy size={11} />}
                            <span>
                              {copiedDetail
                                ? tr('bots.firstScreen.copiedDetails', 'Copied')
                                : tr('bots.firstScreen.copyDetails', 'Copy')}
                            </span>
                          </button>
                        )}
                      </div>
                      <BotDisclosure open={detailsOpen}>
                        <pre className="dsh-bots-first-detail-pre" data-dsh-bots-first-detail-pre="">
                          {detailPayload}
                        </pre>
                      </BotDisclosure>
                    </div>
                  )}
                </div>
              ) : (
                <div className="dsh-bots-first-hint" role="alert">{hint}</div>
              )}

              {errorMessage && (
                <div className="dsh-bots-first-hint">{hint}</div>
              )}

              {shouldRenderModelSelect && (
                <SettingsSelect
                  aria-label={tr('bots.firstScreen.modelSelectLabel', 'Model for this conversation')}
                  variant="block"
                  size="md"
                  align="start"
                  fallbackClassName="dsh-bots-select"
                  value={selectValue}
                  options={[
                    { id: '', label: tr('bots.firstScreen.keepModel', 'Keep current model') },
                    ...models.map((m) => ({ id: m.id, label: m.label })),
                  ]}
                  onChange={setSelectedModel}
                />
              )}

              {retryError && (
                <div className="dsh-bots-error-text" role="alert" data-dsh-bots-first-retry-error="">
                  {retryError}
                </div>
              )}

              <div className="dsh-bots-first-actions">
                {isBusyFailure ? (
                  <>
                    {onDismiss && (
                      <button
                        type="button"
                        className="dsh-bots-btn"
                        data-size="sm"
                        data-variant="primary"
                        data-dsh-bots-first-view-latest=""
                        onClick={onDismiss}
                      >
                        {tr('bots.firstScreen.viewLatest', 'View latest messages')}
                      </button>
                    )}
                    {kickoffPrompt && (
                      <button
                        type="button"
                        className="dsh-bots-btn"
                        data-size="sm"
                        data-dsh-bots-first-edit=""
                        onClick={handleEditAndResend}
                      >
                        <IconEdit size={12} />
                        <span>{tr('bots.firstScreen.editAndResend', 'Edit & resend')}</span>
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    {(needsModel || isQuota) && (
                      <button
                        type="button"
                        className="dsh-bots-btn"
                        data-size="sm"
                        data-variant={configureVariant}
                        data-dsh-bots-first-configure=""
                        disabled={isBusy}
                        onClick={() => {
                          setSelectedModel('');
                          setSettingsVisited(true);
                          botsStore.getHost().openModelSettings?.();
                        }}
                      >
                        {tr('bots.firstScreen.configureModels', 'Configure models')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="dsh-bots-btn"
                      data-size="sm"
                      data-variant={retryVariant}
                      data-dsh-bots-first-retry=""
                      disabled={isBusy}
                      aria-busy={isBusy || undefined}
                      onClick={() => void handleRetry()}
                    >
                      <IconRefresh size={12} className={isBusy ? 'dsh-bots-spin' : undefined} />
                      <span>{retryButtonLabel}</span>
                    </button>
                    {canRevealModelSwitch && (
                      <button
                        type="button"
                        className="dsh-bots-btn"
                        data-size="sm"
                        data-dsh-bots-first-switch-model=""
                        disabled={isBusy}
                        onClick={() => setShowModelPicker(true)}
                      >
                        {tr('bots.firstScreen.switchModelToggle', 'Switch model')}
                      </button>
                    )}
                    {kickoffPrompt && (
                      <button
                        type="button"
                        className="dsh-bots-btn"
                        data-size="sm"
                        data-dsh-bots-first-edit=""
                        disabled={isBusy}
                        onClick={handleEditAndResend}
                      >
                        <IconEdit size={12} />
                        <span>{tr('bots.firstScreen.editAndResend', 'Edit & resend')}</span>
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </BotDisclosure>
    </div>
  );
}
