import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IconChevronRight } from '../icons.jsx';
import { AccountField, dismissOnEscape, useFieldError, usePendingAction } from './FormControls.jsx';
import { useCloudV2State } from '../store.js';

function points(value) {
  return typeof value === 'number' ? value.toLocaleString('zh-CN', { maximumFractionDigits: 3 }) : '—';
}

function Redeem({ store }) {
  const [open, toggle] = useState(false);
  const [done, setDone] = useState(false);
  const trigger = useRef(null);
  const wasOpen = useRef(false);
  const { busy, run } = usePendingAction();
  const { field, formRef, report, feedback, clear } = useFieldError();
  useLayoutEffect(() => {
    if (open) formRef.current?.elements.namedItem('code')?.focus();
    else if (wasOpen.current) trigger.current?.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [open, formRef]);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(false), 2000);
    return () => clearTimeout(timer);
  }, [done]);

  function redeem(e) {
    e.preventDefault();
    if (busy) return;
    const code = new FormData(e.currentTarget).get('code').trim();
    if (!code) return report('code', '请输入点数兑换码');
    clear();
    void run(async () => {
      const result = await store.redeemCredits(code);
      if (!result.ok) return report('code', '兑换失败，请检查兑换码和账号');
      setDone(true);
      toggle(false);
    });
  }

  return open ? (
    <form ref={formRef} className="dshc-inline-form dshc-redeem" noValidate aria-busy={busy} onSubmit={redeem}
      onKeyDown={(e) => dismissOnEscape(e, () => { if (!busy) toggle(false); })}>
      <AccountField className="dshc-mono" {...field('code')} caption="点数兑换码" feedback={feedback}
        autoComplete="off" readOnly={busy} maxLength={256} required />
      <button type="submit" className="dshc-btn-sm primary" disabled={busy} data-dshc-action="confirm-redeem">兑换</button>
      <button type="button" className="dshc-btn-sm ghost" disabled={busy} onClick={() => toggle(false)}>取消</button>
    </form>
  ) : (
    <button ref={trigger} type="button" className="dshc-btn-sm neutral" data-dshc-action="toggle-redeem"
      aria-live="polite" onClick={() => { clear(); setDone(false); toggle(true); }}>
      {done ? '兑换成功' : '兑换点数'}
    </button>
  );
}

function Balance({ credits, children }) {
  const remaining = credits.cycleRemaining ?? (credits.prepaid == null ? credits.remaining : null);
  const quota = credits.quota;
  const track = quota > 0 && remaining != null;
  const footnote = [[credits.prepaid, '预付余额'], [credits.held, '已预留'], [credits.overrun, '待结算']]
    .filter(([value]) => value != null && value !== 0)
    .map(([value, label]) => `${label} ${points(value)} 点`)
    .join(' · ');
  return (
    <div className="dshc-tabular">
      <div className="dshc-settings-card-head">
        {credits.planLabel && <span className="dshc-mini-tag">{credits.planLabel}</span>}
        {children}
      </div>
      {credits.frozen ? <div className="dshc-credit-footnote">当前账号已暂停使用云端算力</div> : null}
      {track ? (
        <>
          <div className="dshc-credit-summary">
            <span>本周期剩余 {points(remaining)} / {points(quota)} 点</span>
            {credits.cycleResetAtMs ? (
              <span className="dshc-credit-reset">{new Date(credits.cycleResetAtMs).toLocaleDateString('zh-CN')} 重置</span>
            ) : null}
          </div>
          <div className="dshc-credit-track">
            <div className="dshc-credit-fill" style={{ width: Math.min(100, Math.max(0, remaining / quota * 100)) + '%' }} />
          </div>
        </>
      ) : null}
      {footnote ? <div className="dshc-credit-footnote">{footnote}</div> : null}
    </div>
  );
}

export function CreditDetails({ store }) {
  const { credits, ledgerEntries, ledgerExpanded, ledgerCursor, creditError, creditsLoading } = useCloudV2State(store);
  const [showAll, setShowAll] = useState(false);
  const previewSize = 4;
  const entries = showAll ? ledgerEntries : ledgerEntries.slice(0, previewSize);
  const actions = (
    <div className="dshc-actions dshc-credit-actions">
      <button className="dshc-btn-sm ghost" type="button" disabled={creditsLoading} onClick={() => void store.refreshCredits()}>
        {creditsLoading ? '正在更新…' : '刷新点数'}
      </button>
      <Redeem store={store} />
    </div>
  );
  return (
    <div className="dshc-credit-panel">
      <div className="dshc-settings-card-head">
        <div className="dshc-credit-label">可用点数</div>
        <strong className="dshc-credit-balance dshc-tabular">{credits.loaded ? points(credits.remaining) : '—'}</strong>
        <button className="dshc-btn-sm ghost dshc-ledger-toggle" type="button" aria-expanded={ledgerExpanded ? 'true' : 'false'}
          data-dshc-action="toggle-ledger" onClick={() => { setShowAll(false); store.toggleLedgerExpanded(); }}>
          <span className="dshc-disclosure-chevron" aria-hidden="true"><IconChevronRight size={12} /></span>
          <span>{ledgerExpanded ? '收起明细' : '查看明细'}</span>
        </button>
      </div>
      {creditError && <span className="dshc-form-error" role="alert">{creditError}</span>}
      {credits.frozen && !ledgerExpanded && <div className="dshc-credit-footnote">当前账号已暂停使用云端算力</div>}
      {ledgerExpanded && (
        <div className="dshc-ledger-wrap">
          {credits.loaded ? <Balance credits={credits}>{actions}</Balance> : actions}
          {entries.length > 0 ? (
            <div className="dshc-ledger-scroll">
              <table className="dshc-ledger-table dshc-tabular">
                <thead><tr><th>项目</th><th>时间</th><th>状态</th><th>点数变动</th></tr></thead>
                <tbody>
                  {entries.map((entry) => (
                    <tr key={entry.id}>
                      <td>{entry.desc}</td>
                      <td>{entry.time}</td>
                      <td>{entry.status}</td>
                      <td>{entry.delta}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!showAll && ledgerEntries.length > previewSize ? (
                <button type="button" className="dshc-btn-sm ghost dshc-ledger-more"
                  onClick={() => setShowAll(true)}>查看更多明细</button>
              ) : ledgerCursor ? (
                <button type="button" className="dshc-btn-sm ghost dshc-ledger-more" disabled={creditsLoading} data-dshc-action="ledger-next"
                  onClick={() => { setShowAll(true); void store.refreshCredits(ledgerCursor); }}>加载更多</button>
              ) : null}
            </div>
          ) : null}
          {!creditError && credits.loaded && !ledgerEntries.length
            ? <div className="dshc-credit-footnote">暂无点数变动记录</div> : null}
        </div>
      )}
    </div>
  );
}
