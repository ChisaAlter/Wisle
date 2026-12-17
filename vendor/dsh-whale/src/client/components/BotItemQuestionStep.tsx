// Single-screen vertical Ask question panel for Bot Work Items:
// expands all unanswered decisions on one screen, 1..n shortcut badges, Recommended pinned first,
// full wrapped option details, auto-growing "Other..." input (up to ~6 lines),
// single bottom "Submit answers (X/Y)" button, Alt/Shift+Click to fill comment composer, and key-repeat guard.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { botItemQuestionLine } from '../../shared/bot-items.js';
import { useBotsLocale } from '../store/bots-store';
import { IconCheck, IconSend } from './Icons';
import { isMacPlatform } from './bot-ui-helpers';

export interface AskReplyOption {
  label: string;
  detail?: string;
  recommended?: boolean;
}

export interface AskDecisionItem {
  question: string;
  multi: boolean;
  replies: AskReplyOption[];
}

export interface AskQuestionShape {
  body: string;
  decisions: AskDecisionItem[];
}

export interface AskSubmitPayload {
  text: string;
  decisions: Array<{ picks: number[]; otherText?: string }>;
}

export interface BotItemQuestionStepProps {
  /** Unique key per item + question event so form state resets on new questions. */
  questionKey: string;
  shape: AskQuestionShape;
  submitting?: boolean;
  submitted?: boolean;
  compact?: boolean;
  /** Called when user submits answers from the unified bottom submit button. */
  onSubmit: (payload: AskSubmitPayload) => void | Promise<void>;
  /** Called on Alt+Click or Shift+Click of an option to populate comment box for editing. */
  onFillComment?: (text: string) => void;
}

const OTHER_TEXTAREA_MAX_PX = 126;

function sortDecisionOptions(replies: AskReplyOption[]): Array<{ opt: AskReplyOption; origIdx: number }> {
  const indexed = replies.map((opt, origIdx) => ({ opt, origIdx }));
  indexed.sort((a, b) => Number(Boolean(b.opt.recommended)) - Number(Boolean(a.opt.recommended)));
  return indexed;
}

function buildOptionSummary(decision: AskDecisionItem, picks: number[], otherText?: string): string {
  const labels = picks
    .map((idx) => decision.replies[idx]?.label)
    .filter((label): label is string => Boolean(label));
  const extra = typeof otherText === 'string' ? otherText.trim() : '';
  if (extra) {
    labels.push(extra);
  }
  return labels.join('、');
}

function buildCombinedPayload(
  shape: AskQuestionShape,
  picksByIdx: Record<number, number[]>,
  otherTexts: Record<number, string>,
): AskSubmitPayload {
  const lines: string[] = [];
  const decisions: Array<{ picks: number[]; otherText?: string }> = shape.decisions.map((dec, idx) => {
    const picks = picksByIdx[idx] ?? [];
    const otherText = (otherTexts[idx] ?? '').trim();
    const summary = buildOptionSummary(dec, picks, otherText);
    if (summary) {
      lines.push(
        shape.decisions.length > 1
          ? `${botItemQuestionLine(dec.question)} → ${summary}`
          : summary,
      );
    }
    return otherText ? { picks, otherText } : { picks };
  });
  return {
    text: lines.join('\n').trim(),
    decisions,
  };
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function autoResizeTextarea(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  el.style.height = 'auto';
  const next = Math.min(OTHER_TEXTAREA_MAX_PX, Math.max(30, el.scrollHeight));
  el.style.height = `${next}px`;
}

export function BotItemQuestionStep({
  questionKey,
  shape,
  submitting = false,
  submitted = false,
  compact = false,
  onSubmit,
  onFillComment,
}: BotItemQuestionStepProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const total = shape.decisions.length;
  const locked = submitting || submitted;

  const [picksByIdx, setPicksByIdx] = useState<Record<number, number[]>>({});
  const [otherTexts, setOtherTexts] = useState<Record<number, string>>({});
  const otherRefs = useRef<Record<number, HTMLTextAreaElement | null>>({});

  useEffect(() => {
    setPicksByIdx({});
    setOtherTexts({});
  }, [questionKey]);

  const sortedByQuestion = useMemo(
    () => shape.decisions.map((dec) => sortDecisionOptions(dec.replies)),
    [shape.decisions],
  );

  const answeredCount = useMemo(() => {
    let count = 0;
    for (let i = 0; i < total; i += 1) {
      const hasPick = (picksByIdx[i]?.length ?? 0) > 0;
      const hasOther = (otherTexts[i] ?? '').trim().length > 0;
      if (hasPick || hasOther) {
        count += 1;
      }
    }
    return count;
  }, [otherTexts, picksByIdx, total]);

  const guardKeyRepeat = (e: KeyboardEvent<HTMLElement>) => {
    if (e.repeat) {
      e.preventDefault();
    }
  };

  const toggleOption = (qIdx: number, origIdx: number, multi: boolean) => {
    if (locked) return;
    if (multi) {
      setPicksByIdx((prev) => {
        const cur = prev[qIdx] ?? [];
        const next = cur.includes(origIdx)
          ? cur.filter((x) => x !== origIdx)
          : [...cur, origIdx].sort((a, b) => a - b);
        return { ...prev, [qIdx]: next };
      });
      return;
    }
    setPicksByIdx((prev) => ({
      ...prev,
      [qIdx]: prev[qIdx]?.[0] === origIdx ? [] : [origIdx],
    }));
    setOtherTexts((prev) => (prev[qIdx] ? { ...prev, [qIdx]: '' } : prev));
    if (otherRefs.current[qIdx]) {
      otherRefs.current[qIdx]!.style.height = 'auto';
    }
  };

  const handleOptionClick = (
    event: MouseEvent<HTMLButtonElement>,
    qIdx: number,
    origIdx: number,
  ) => {
    const decision = shape.decisions[qIdx];
    if (!decision || locked) {
      return;
    }
    const opt = decision.replies[origIdx];
    if (!opt) {
      return;
    }
    if ((event.altKey || event.shiftKey) && onFillComment) {
      event.preventDefault();
      const fillText = total > 1
        ? `${botItemQuestionLine(decision.question)} → ${opt.label}`
        : opt.label;
      onFillComment(fillText);
      return;
    }
    toggleOption(qIdx, origIdx, decision.multi);
  };

  const handleSubmitAll = () => {
    if (locked || answeredCount === 0) {
      return;
    }
    const payload = buildCombinedPayload(shape, picksByIdx, otherTexts);
    if (!payload.text) {
      return;
    }
    void onSubmit(payload);
  };

  const handleContainerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.repeat || locked) return;
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      if (answeredCount > 0) {
        event.preventDefault();
        handleSubmitAll();
      }
      return;
    }
    if (total === 1 && !event.metaKey && !event.ctrlKey && !event.altKey && !isEditableTarget(event.target)) {
      if (/^[1-9]$/.test(event.key)) {
        const displayIdx = Number(event.key) - 1;
        const row = sortedByQuestion[0]?.[displayIdx];
        if (row) {
          event.preventDefault();
          toggleOption(0, row.origIdx, Boolean(shape.decisions[0]?.multi));
        }
      }
    }
  };

  if (total === 0) {
    return null;
  }

  return (
    <div
      className={`dsh-bots-qstep ${compact ? 'dsh-bots-qstep-compact' : ''}`.trim()}
      data-submitting={submitting ? 'true' : 'false'}
      data-submitted={submitted ? 'true' : 'false'}
      onKeyDown={handleContainerKeyDown}
    >
      {shape.body && (
        <div className="dsh-bots-qstep-body">{shape.body}</div>
      )}

      {total > 1 && (
        <div className="dsh-bots-qstep-summary-bar">
          <span className="dsh-bots-badge">
            {tr('bots.items.allQuestionsCount', `${total} questions`, { count: total })}
          </span>
          <span className="dsh-bots-qstep-hint">
            {zh ? `已答 ${answeredCount} / ${total}` : `${answeredCount} / ${total} answered`}
          </span>
        </div>
      )}

      <div className="dsh-bots-qstep-list">
        {shape.decisions.map((decision, qIdx) => {
          const orderedOptions = sortedByQuestion[qIdx] ?? [];
          const qPicks = picksByIdx[qIdx] ?? [];
          const otherVal = otherTexts[qIdx] ?? '';
          return (
            <div key={`q-${qIdx}-${decision.question}`} className="dsh-bots-qstep-block" data-q-index={qIdx}>
              <div className="dsh-bots-qstep-head">
                <div className="dsh-bots-qstep-question">
                  {total > 1 && <span className="dsh-bots-qstep-qnum">{qIdx + 1}.</span>}
                  <span>{decision.question}</span>
                  {decision.multi && (
                    <span className="dsh-bots-badge" style={{ marginLeft: 6 }}>
                      {zh ? '可多选' : 'Multi-select'}
                    </span>
                  )}
                </div>
              </div>

              {orderedOptions.length > 0 && (
                <div className="dsh-bots-qstep-options" role="group" aria-label={decision.question}>
                  {orderedOptions.map(({ opt, origIdx }, displayIdx) => {
                    const selected = qPicks.includes(origIdx);
                    return (
                      <button
                        key={`${qIdx}-${origIdx}-${opt.label}`}
                        type="button"
                        className="dsh-bots-ask-option dsh-bots-qstep-option"
                        data-selected={selected ? 'true' : 'false'}
                        data-recommended={opt.recommended ? 'true' : 'false'}
                        disabled={locked}
                        title={onFillComment
                          ? (zh ? '点击选择；按住 Alt 或 Shift 点击可填入评论框继续编辑' : 'Click to select; Alt/Shift+Click to fill comment box')
                          : undefined}
                        onKeyDown={guardKeyRepeat}
                        onClick={(e) => handleOptionClick(e, qIdx, origIdx)}
                      >
                        <span className="dsh-bots-qstep-key" aria-hidden="true">{displayIdx + 1}</span>
                        <span
                          className="dsh-bots-qstep-marker"
                          data-multi={decision.multi ? 'true' : 'false'}
                          data-selected={selected ? 'true' : 'false'}
                        >
                          {selected && <IconCheck size={10} />}
                        </span>
                        <span className="dsh-bots-qstep-opt-content">
                          <span className="dsh-bots-qstep-opt-label">
                            <span>{opt.label}</span>
                            {opt.recommended && (
                              <span className="dsh-bots-badge dsh-bots-badge-accent dsh-bots-qstep-rec">
                                {tr('bots.items.recommended', 'Recommended')}
                              </span>
                            )}
                          </span>
                          {opt.detail && (
                            <span className="dsh-bots-qstep-opt-detail">{opt.detail}</span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="dsh-bots-qstep-other-wrap">
                <textarea
                  ref={(el) => {
                    otherRefs.current[qIdx] = el;
                  }}
                  rows={1}
                  disabled={locked}
                  className="dsh-bots-ptextarea dsh-bots-qstep-other-input"
                  aria-label={zh ? `${decision.question}：其他回答` : `${decision.question}: Other answer`}
                  placeholder={zh ? '其他补充…' : 'Other…'}
                  value={otherVal}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    autoResizeTextarea(e.currentTarget);
                    setOtherTexts((prev) => ({ ...prev, [qIdx]: nextVal }));
                    if (!decision.multi && nextVal.trim().length > 0) {
                      setPicksByIdx((prev) => ((prev[qIdx]?.length ?? 0) > 0 ? { ...prev, [qIdx]: [] } : prev));
                    }
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>

      <div className="dsh-bots-qstep-footer">
        <button
          type="button"
          className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-primary dsh-bots-qstep-submit"
          disabled={answeredCount === 0 || locked}
          onKeyDown={guardKeyRepeat}
          onClick={handleSubmitAll}
        >
          <IconSend size={11} />
          <span>
            {total === 1
              ? (zh ? '提交回答' : tr('bots.items.submitAnswer', 'Submit answer'))
              : zh
                ? `提交全部回答（已答 ${answeredCount}/${total}）`
                : `${tr('bots.items.submitAnswers', 'Submit answers')} (${answeredCount}/${total})`}
          </span>
        </button>

        {submitted && (
          <span className="dsh-bots-badge dsh-bots-badge-accent" role="status">
            <IconCheck size={10} />
            <span>{zh ? '已回复，等待继续推进' : 'Replied'}</span>
          </span>
        )}

        {!submitted && submitting && (
          <span className="dsh-bots-qstep-hint" role="status">
            {zh ? '正在发送回复…' : 'Sending reply…'}
          </span>
        )}

        {!locked && (
          <span className="dsh-bots-qstep-hint">
            {zh
              ? `${isMacPlatform() ? '⌘↩' : 'Ctrl+Enter'} ${total === 1 ? '提交' : '提交全部'}`
              : `${isMacPlatform() ? '⌘↩' : 'Ctrl+Enter'} ${total === 1 ? 'to send' : 'to send all'}`}
          </span>
        )}
      </div>
    </div>
  );
}
